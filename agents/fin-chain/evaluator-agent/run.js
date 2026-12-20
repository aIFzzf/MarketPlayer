/**
 * evaluator-agent - 策略评估 Agent (双层评估)
 * 读取 config/system.config.js 获取参数
 */
const fs = require('fs');
const path = require('path');
const config = require('../../../config/system.config');
const { digest } = require('../../harness/gates/policy');
const { normalizeBacktest } = require('../../harness/gates/candidate');
const { transaction, historyStore } = require('../../harness/utils/sqlite');

const SIGNAL_BT_OUTPUT = path.join(process.cwd(), 'agents/fin-chain/backtest-agent/output.json');
const STRATEGY_BT_OUTPUT = path.join(process.cwd(), 'agents/strategy-backtester/output.json');
const OUTPUT_FILE = path.join(process.cwd(), 'agents/fin-chain/evaluator-agent/output.json');

// 行业黑名单配置（从配置文件读取）
const INDUSTRY_BLACKLIST = {
  '美股': config.blacklist.symbols,
  '港股': [],
  'A股': []
};

// Score only validated single-symbol evidence. Never infer missing metrics.
function evaluateSignal(btResult) {
  const s = normalizeBacktest(btResult);
  const market = btResult?.market;
  const symbol = btResult?.symbol ?? btResult?.symbols_tested?.[0];
  const id = 'sig_' + digest(s ?? btResult ?? null);
  const base = { ...s, level: 'signal', eval_id: id, timestamp: s?.issued_at };
  if (INDUSTRY_BLACKLIST[market]?.includes(symbol)) {
    return { ...base, market, symbol, score: 0, verdict: 'rejected', reasons: ['行业黑名单'] };
  }
  if (!s) return { ...base, market, symbol, verdict: 'invalid', reasons: ['invalid_evidence'] };

  let score = 0;
  const reasons = [];
  
  // Sharpe 评分
  if (s.sharpe >= 1.5) { score += 30; reasons.push('Sharpe优秀'); }
  else if (s.sharpe >= 1.0) { score += 20; reasons.push('Sharpe良好'); }
  else if (s.sharpe >= 0.5) { score += 10; reasons.push('Sharpe达标'); }
  else if (s.sharpe >= 0) { score += 5; reasons.push('Sharpe为正'); }
  else { reasons.push('Sharpe为负'); }
  
  // 胜率评分
  if (s.win_rate >= 0.5) { score += 25; reasons.push('胜率高'); }
  else if (s.win_rate >= 0.4) { score += 15; reasons.push('胜率良好'); }
  else if (s.win_rate >= 0.35) { score += 5; reasons.push('胜率达标'); }
  else { reasons.push('胜率不足'); }
  
  // 回撤评分
  if (s.max_drawdown <= 0.10) { score += 25; reasons.push('回撤小'); }
  else if (s.max_drawdown <= 0.15) { score += 15; reasons.push('回撤可控'); }
  else if (s.max_drawdown <= 0.20) { score += 5; reasons.push('回撤在阈值内'); }
  else { reasons.push('回撤过大'); }
  
  // 年化收益
  if (s.annual_return >= 0.20) { score += 20; reasons.push('收益优秀'); }
  else if (s.annual_return >= 0.10) { score += 15; reasons.push('收益良好'); }
  else if (s.annual_return >= 0) { score += 5; reasons.push('正收益'); }
  else { reasons.push('负收益'); }
  
  // verdict
  let verdict = 'discard';
  if (score >= 80 && s.sharpe >= 1.0 && s.max_drawdown <= 0.15) verdict = 'candidate_live';
  else if (score >= 60 && s.sharpe >= 0.5 && s.max_drawdown <= 0.20) verdict = 'candidate_paper';
  else if (score >= 40 && s.sharpe >= 0) verdict = 'keep';
  
  return { ...base, score, verdict, reasons };
}

// ========== 层2：策略级评估 ==========
function evaluateStrategy(strategyResult) {
  const s = strategyResult;
  
  let score = 0;
  const reasons = [];
  
  // Sharpe 评分（策略级更重要）
  if (s.sharpe_ratio >= 2.0) { score += 35; reasons.push('Sharpe卓越(>2.0)'); }
  else if (s.sharpe_ratio >= 1.5) { score += 25; reasons.push('Sharpe优秀(>1.5)'); }
  else if (s.sharpe_ratio >= 1.0) { score += 20; reasons.push('Sharpe良好(>1.0)'); }
  else if (s.sharpe_ratio >= 0.5) { score += 10; reasons.push('Sharpe达标(>0.5)'); }
  else if (s.sharpe_ratio >= 0) { score += 5; reasons.push('Sharpe为正'); }
  else { reasons.push('Sharpe为负'); }
  
  // 胜率评分（策略级的核心指标）
  if (s.win_rate >= 0.60) { score += 30; reasons.push('胜率优秀(>60%)'); }
  else if (s.win_rate >= 0.50) { score += 20; reasons.push('胜率高(>50%)'); }
  else if (s.win_rate >= 0.43) { score += 15; reasons.push('胜率良好(>43%)'); }
  else if (s.win_rate >= 0.35) { score += 5; reasons.push('胜率达标'); }
  else { reasons.push('胜率不足'); }
  
  // 回撤评分
  if (s.max_drawdown <= 0.10) { score += 25; reasons.push('回撤极小(<10%)'); }
  else if (s.max_drawdown <= 0.15) { score += 20; reasons.push('回撤小(<15%)'); }
  else if (s.max_drawdown <= 0.20) { score += 10; reasons.push('回撤可控(<20%)'); }
  else { reasons.push('回撤过大'); }
  
  // 交易次数（数据量足够）
  if (s.total_trades >= 50) { score += 10; reasons.push('数据量充足(>50笔)'); }
  else if (s.total_trades >= 20) { score += 5; reasons.push('数据量中等(>20笔)'); }
  else { reasons.push('数据量不足'); }
  
  // verdict
  let verdict = 'discard';
  if (score >= 85 && s.sharpe_ratio >= 1.5 && s.max_drawdown <= 0.15 && s.win_rate >= 0.50) {
    verdict = 'candidate_live';
  } else if (score >= 65 && s.sharpe_ratio >= 0.8 && s.max_drawdown <= 0.20 && s.win_rate >= 0.40) {
    verdict = 'candidate_paper';
  } else if (score >= 45 && s.sharpe_ratio >= 0.3 && s.win_rate >= 0.35) {
    verdict = 'keep';
  }
  
  return {
    level: 'strategy',
    eval_id: `strat_${Date.now()}`,
    strategy_params: s.strategy_params,
    test_period: s.test_period,
    total_trades: s.total_trades,
    symbols_tested: s.symbols_tested,
    sharpe: s.sharpe_ratio,
    win_rate: s.win_rate,
    max_drawdown: s.max_drawdown,
    score,
    verdict,
    reasons,
    timestamp: new Date().toISOString()
  };
}

// 主函数
async function main() {
  const evaluations = [];
  const strategyEvaluations = [];
  
  // ===== 层1：信号级评估 =====
  if (fs.existsSync(SIGNAL_BT_OUTPUT)) {
    const input = JSON.parse(fs.readFileSync(SIGNAL_BT_OUTPUT, 'utf-8'));
    const results = input.results || [];
    
    console.log(`[evaluator] 层1: 信号级评估 ${results.length} 个结果...`);
    
    for (const result of results) {
      const evalResult = evaluateSignal(result);
      evaluations.push(evalResult);
      console.log(`[evaluator] 信号 ${result.symbol}: score=${evalResult.score} verdict=${evalResult.verdict}`);
    }
  }
  
  // ===== 层2：策略级评估 =====
  if (fs.existsSync(STRATEGY_BT_OUTPUT)) {
    const strategyResult = JSON.parse(fs.readFileSync(STRATEGY_BT_OUTPUT, 'utf-8'));
    
    console.log(`\n[evaluator] 层2: 策略级评估 ${strategyResult.total_trades} 笔交易...`);
    
    const evalResult = evaluateStrategy(strategyResult);
    strategyEvaluations.push(evalResult);
    
    console.log(`[evaluator] 策略整体: win_rate=${evalResult.win_rate.toFixed(2)} sharpe=${evalResult.sharpe.toFixed(2)} score=${evalResult.score} verdict=${evalResult.verdict}`);
  } else {
    console.log('[evaluator] 无策略级回测结果，跳过层2评估');
  }
  
  console.log(`\n[evaluator] 完成: ${evaluations.length} 个评估结果`);
  
  // 输出到文件
  fs.writeFileSync(OUTPUT_FILE, JSON.stringify({
    summary: {
      signal_evaluations: evaluations.filter(e => e.level === 'signal').length,
      strategy_evaluations: strategyEvaluations.length,
      candidates_live: evaluations.filter(e => e.verdict === 'candidate_live').length,
      candidates_paper: evaluations.filter(e => e.verdict === 'candidate_paper').length,
      keep: evaluations.filter(e => e.verdict === 'keep').length,
      discard: evaluations.filter(e => e.verdict === 'discard').length
    },
    evaluations,
    strategy_evaluations: strategyEvaluations,
    timestamp: new Date().toISOString()
  }, null, 2));
  
  console.log(`[evaluator] 结果已写入 ${OUTPUT_FILE}`);
  
  recordEvaluations(evaluations, strategyEvaluations);
  console.log('---OUTPUT---');
  console.log(JSON.stringify({ evaluations, strategy_evaluations: strategyEvaluations }));
}

function recordEvaluations(evaluations, strategyEvaluations = [], store = historyStore()) {
  const statements = [];
  for (const evalResult of [...evaluations, ...strategyEvaluations]) {
    if (evalResult.verdict === 'invalid' || !evalResult.timestamp) continue;
    const sql = evalResult.level === 'strategy'
      ? `INSERT OR REPLACE INTO strategy_evaluations (eval_id, strategy_params, test_period, total_trades, symbols_tested, sharpe, win_rate, max_drawdown, score, verdict, reasons, timestamp) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      : `INSERT OR REPLACE INTO evaluation_results (eval_id, strategy_version_id, run_id, symbol, market, sharpe, win_rate, max_drawdown, annual_return, score, verdict, reasons, timestamp) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
    
    const params = evalResult.level === 'strategy'
      ? [evalResult.eval_id, JSON.stringify(evalResult.strategy_params), evalResult.test_period, evalResult.total_trades, Array.isArray(evalResult.symbols_tested) ? evalResult.symbols_tested.length : evalResult.symbols_tested, evalResult.sharpe, evalResult.win_rate, evalResult.max_drawdown, evalResult.score, evalResult.verdict, JSON.stringify(evalResult.reasons), evalResult.timestamp]
      : [evalResult.eval_id, evalResult.strategy_version, evalResult.run_id, evalResult.symbol, evalResult.market, evalResult.sharpe, evalResult.win_rate, evalResult.max_drawdown, evalResult.annual_return, evalResult.score, evalResult.verdict, JSON.stringify(evalResult.reasons), evalResult.timestamp];
    
    statements.push({ sql, params });
  }
  if (statements.length) transaction(store, statements);
}

if (require.main === module) main().catch(err => { console.error(err.message); process.exitCode = 1; });
module.exports = { evaluateSignal, evaluateStrategy, recordEvaluations };
