/**
 * backtest-agent - 回测验证 Agent
 * 职责：
 * 1. 读取 quant-agent 的信号输出
 * 2. 按日期重放已完成的历史日线，只使用同方向、同版本的完整交易
 * 3. 输出回测结果写入 backtest_runs 表 (PostgreSQL)
 * 4. 把结果传给 evaluator-agent
 */

const fs = require('fs');
const path = require('path');
const { insert, close } = require('../../harness/utils/pg');
const { loadKlines, completedBars, recentEnough } = require('../data-agent/run');
const { generateSignal } = require('../quant-agent/run');
const { subject } = require('../../harness/gates/candidate');
const { digest } = require('../../harness/gates/policy');

const INPUT_FILE = path.join(process.cwd(), 'agents/fin-chain/quant-agent/output.json');
const OUTPUT_FILE = path.join(process.cwd(), 'agents/fin-chain/backtest-agent/output.json');

// Replay the existing generator with only the prefix visible at each close.
// Use the next open for entry and the historical signal's own exit rules.
// A single position is marked to each close. Idle sessions have zero return.
function runBacktest(symbol, klines, signal) {
  const bound = subject.safeParse(signal);
  if (!bound.success || signal.symbol !== symbol) return null;
  const at = Date.parse(signal.timestamp);
  if (!(at >= Date.parse(signal.issued_at) && at <= Date.now() && at < Date.parse(signal.expires_at))) return null;
  const bars = completedBars(klines, signal.market, signal.timestamp);
  if (bars.length < 100 || signal.data_digest !== digest(bars)) return null;
  const current = generateSignal(symbol, signal.market, bars);
  if (!current || !recentEnough(bars, signal.market, signal.timestamp, current.exit_rule.max_hold_days)) return null;
  for (const key of ['direction', 'strategy_version', 'confidence', 'entry_rule', 'exit_rule']) {
    if (signal[key] == null || digest(current[key]) !== digest(signal[key])) return null;
  }

  let equity = 1;
  let peak = 1;
  let maxDrawdown = 0;
  const returns = [];
  const trades = [];
  const side = signal.direction === 'long' ? 1 : -1;
  let i = 30;
  while (i < bars.length) {
    const prior = generateSignal(symbol, signal.market, bars.slice(0, i));
    if (!prior || prior.direction !== signal.direction || prior.strategy_version !== signal.strategy_version) {
      returns.push(0);
      i++;
      continue;
    }
    const { stop_loss_pct, profit_target_pct, max_hold_days } = prior.exit_rule;
    // Require a complete potential holding window, including when a favorable
    // early exit can already be seen. Do not select samples by their outcome.
    if (i + max_hold_days > bars.length) break;
    const entry = i;
    const initial = equity;
    let pnl;
    do {
      pnl = side * (bars[i].close / bars[entry].open - 1);
      const value = initial * (1 + pnl);
      if (!(value > 0) || !Number.isFinite(value)) return null;
      returns.push(value / equity - 1);
      equity = value;
      peak = Math.max(peak, equity);
      maxDrawdown = Math.max(maxDrawdown, 1 - equity / peak);
      i++;
    } while (pnl >= -stop_loss_pct && pnl <= profit_target_pct && i - entry < max_hold_days);
    trades.push({
      signal_date: bars[entry - 1].date, entry_date: bars[entry].date,
      exit_date: bars[i - 1].date, direction: prior.direction, pnl,
    });
  }
  if (trades.length < 2) return null;
  const mean = returns.reduce((sum, r) => sum + r, 0) / returns.length;
  const variance = returns.reduce((sum, r) => sum + (r - mean) ** 2, 0) / (returns.length - 1);
  if (!(variance > 0)) return null;
  const annual_return = equity ** (252 / returns.length) - 1;
  const sharpe = (mean - 0.02 / 252) * Math.sqrt(252 / variance);
  if (![annual_return, sharpe].every(Number.isFinite)) return null;
  return {
    id: 'bt_' + signal.candidate_id, ...bound.data,
    annual_return, sharpe, strategy_params: JSON.stringify({ version: signal.strategy_version }),
    symbols_tested: [signal.symbol], win_rate: trades.filter(t => t.pnl > 0).length / trades.length,
    sharpe_ratio: sharpe, max_drawdown: maxDrawdown, trade_count: trades.length, trades,
    test_period: bars[30].date + ' - ' + bars[i - 1].date, created_at: new Date(),
  };
}

async function main() {
  if (!fs.existsSync(INPUT_FILE)) {
    console.error('[backtest-agent] 错误: 未找到 quant-agent 输出文件');
    process.exit(1);
  }
  
  const input = JSON.parse(fs.readFileSync(INPUT_FILE, 'utf-8'));
  const signals = input.signals;
  
  console.log(`[backtest-agent] 正在对 ${signals.length} 个信号进行回测...`);
  
  const backtestResults = [];
  
  for (const signal of signals) {
    const klines = loadKlines(signal.symbol, signal.market, signal.timestamp);
    if (klines.length < 100) {
      console.log(`[backtest-agent] 跳过 ${signal.symbol}: 数据不足`);
      continue;
    }
    
    const result = runBacktest(signal.symbol, klines, signal);
    
    if (result) {
      backtestResults.push(result);
      console.log(`[backtest-agent] 回测 ${signal.symbol}: win=${(result.win_rate*100).toFixed(0)}% sharpe=${result.sharpe_ratio.toFixed(2)}`);
    }
  }
  
  console.log(`[backtest-agent] 完成: ${backtestResults.length} 个回测结果`);
  
  // 写入 PostgreSQL
  for (const result of backtestResults) {
    try {
      // The legacy PostgreSQL table has no dispatch metadata columns.
      const { id, strategy_params, symbols_tested, win_rate, sharpe_ratio, max_drawdown,
        trade_count, test_period, created_at } = result;
      await insert('backtest_runs', { id, strategy_params, symbols_tested, win_rate, sharpe_ratio,
        max_drawdown, trade_count, test_period, created_at });
      console.log(`[backtest-agent] 已写入 PostgreSQL: ${result.id}`);
    } catch (err) {
      console.error(`[backtest-agent] 写入失败: ${err.message}`);
    }
  }
  
  fs.writeFileSync(OUTPUT_FILE, JSON.stringify({
    summary: {
      signals_tested: signals.length,
      backtests_completed: backtestResults.length
    },
    results: backtestResults,
    timestamp: new Date().toISOString()
  }, null, 2));
  
  console.log(`[backtest-agent] 结果已写入 ${OUTPUT_FILE}`);
  console.log('\n---OUTPUT---');
  console.log(JSON.stringify({
    type: 'backtest_result',
    count: backtestResults.length,
    results: backtestResults.map(r => ({
      symbol: r.symbols_tested?.[0], win_rate: r.win_rate, sharpe: r.sharpe_ratio
    })),
    timestamp: new Date().toISOString()
  }, null, 2));
}

module.exports = { runBacktest };
if (require.main === module) main().finally(close).catch(err => {
  console.error('[backtest-agent] 错误:', err.message);
  process.exit(1);
});
