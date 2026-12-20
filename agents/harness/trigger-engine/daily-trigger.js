/**
 * trigger-engine - daily-trigger.js
 * 多市场定时触发器，支持开盘前/收盘后通知
 * 读取 config/system.config.js 获取参数
 */

const fs = require('node:fs');
const { execSync } = require('node:child_process');
const { loadKlines, STOCK_POOL, completedBars } = require('../../fin-chain/data-agent/run');
const { generateSignal, checkMarketEnvironment } = require('../../fin-chain/quant-agent/run');
const { runBacktest } = require('../../fin-chain/backtest-agent/run');
const { evaluateSignal } = require('../../fin-chain/evaluator-agent/run');
const { startRun, bindSignal } = require('../gates/candidate');
const { dispatchCandidate, saveRun, loadCandidate } = require('../gates/dispatch');
const { digest } = require('../gates/policy');
const { route } = require('../routing-policy/routing-policy');
const { transaction, historyStore, memoryStore } = require('../utils/sqlite');

const markets = { cn: 'A股', cn_a: 'A股', cn_hk: '港股', us: '美股' };

// 发送飞书通知
async function sendFeishuNotification(template, data) {
    const recipient = process.env.MP_AGENT_FEISHU_USER;
    if (!recipient) throw new Error('No recipient configured');

    const { sendMessageToUser } = require('../../../dist/services/feishu/bot');
    let message = '';
    if (template === 'open') {
        message = `📊 ${data.market} 开盘前分析 ${data.date}

🌍 大盘状态：${data.market_status}
 ${data.spy_price ? `SPY: ${data.spy_price} | MA50: ${data.spy_ma50}` : 'N/A'}
 20日涨跌：${data.spy_20d_return || 'N/A'}%
 → 今日模式：${data.status_text}

📋 今日信号：
${data.signals.length > 0 ? data.signals.map(s =>
` ${s.symbol} ${s.direction} | RSI=${s.rsi} | 置信度=${s.confidence} | ${s.verdict}`
).join('\n') + '\n 仅供研究，不是交易指令' : ` ⚠️ 当前${data.status_text}模式，今日暂无信号`}`;
    } else if (template === 'close') {
        message = `📈 ${data.market} 收盘日报 ${data.date}

💼 模拟盘持仓：
${data.positions.length > 0 ? data.positions.map(p =>
` ${p.symbol} ${p.qty}股 | 成本${p.cost} | 现价${p.price} | ${p.pnl}`
).join('\n') : ' 无持仓'}

⚙️ 今日系统运行：
 回测执行：${data.backtest_count}次
 信号评估：${data.eval_count}个
 学习更新：${data.learning_count}条

📊 策略状态：
 版本：${data.strategy_version}
 胜率：${data.win_rate}% | Sharpe：${data.sharpe}`;
    } else if (template === 'signal') {
        message = `🔔 已审核的${data.scope === 'paper' ? '模拟' : '实盘'}研究候选
 ${data.symbol} ${data.direction}
 置信度=${data.confidence} | 参考价=${data.price}
 审核动作 ${data.key}
 → 仅供研究，交易仍需独立的账户风控和确认`;

    }
    const sent = await sendMessageToUser(recipient, { text: message });
    return sent?.messageId;
}

async function boundedStep(task, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    let timer;
    try {
        const result = await Promise.race([
            Promise.resolve().then(task),
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error('Agent step timed out')), timeoutMs);
            }),
        ]);
        if (Date.now() >= deadline) throw new Error('Agent step timed out');
        return result;
    } finally {
        clearTimeout(timer);
    }
}

function sendCandidate(request, { notify = sendFeishuNotification, ...runtime }) {
    return dispatchCandidate(request, {
        ...runtime,
        receiver: ({ signal, key }) => notify('signal', {
            key, scope: signal.scope, symbol: signal.symbol, direction: signal.direction,
            confidence: signal.confidence.toFixed(2), price: signal.entry_rule?.ma_fast || 'N/A',
        }),
    });
}

// An exception can arrive after the initial denial. Only the exact saved
// evidence is eligible for re-review. Never accept replacement metrics.
async function dispatchStoredCandidate({ runId, candidateId, exception }, runtime = {}) {
    const saved = loadCandidate(runId, candidateId, runtime.store);
    if (!saved) return { status: 'blocked', reason: 'unbound_candidate' };
    return sendCandidate({ ...saved, exception }, runtime);
}

// Keep the entire run in memory. CLI output.json files are research snapshots,
// never dispatch inputs. A failed or timed-out step cannot reuse older data.
async function runOpen(market, {
    store = memoryStore(), scope = 'paper', notify = sendFeishuNotification,
    environment = checkMarketEnvironment, load = loadKlines, quantify = generateSignal,
    backtest = runBacktest, symbols = STOCK_POOL[market], timeoutMs = 30000, ...runtime
} = {}) {
    const status = environment(market);
    const run = startRun(market, scope, status.market_status);
    const reports = [];
    if (status.signal_allowed) {
        for (const symbol of symbols) {
            const bars = completedBars(load(symbol, market, run.issued_at), market, run.issued_at);
            if (!Array.isArray(bars) || bars.length < 30) continue;
            const output = await boundedStep(() => quantify(symbol, market, bars), timeoutMs);
            if (!output) continue;
            if (output.symbol !== symbol) throw new Error('Quant output symbol mismatch');
            const signal = bindSignal(run, { ...output, data_digest: digest(bars) });
            const result = await boundedStep(() => backtest(symbol, bars, signal), timeoutMs);
            const evaluation = evaluateSignal(result);
            reports.push({ signal, backtest: result, evaluation });
        }
    }
    saveRun(run, reports, store);
    const outcomes = [];
    for (const report of reports) {
        const outcome = await sendCandidate({ run, ...report }, { ...runtime, store, notify });
        outcomes.push(outcome);
    }
    await notify('open', {
        market, date: run.issued_at.slice(0, 10), market_status: status.market_status,
        status_text: '研究', spy_price: status.spy_price, spy_ma50: status.spy_ma50,
        spy_20d_return: status.spy_20d_return == null ? undefined : (status.spy_20d_return * 100).toFixed(1),
        signals: reports.map(({ signal }) => ({
            symbol: signal.symbol, direction: signal.direction, rsi: signal.entry_rule?.rsi || 'N/A',
            confidence: signal.confidence?.toFixed(2), verdict: '仅供研究',
        })),
    });
    return { run, outcomes };
}

async function main(args = process.argv.slice(2)) {
    const arg = name => args.find(v => v.startsWith('--' + name + '='))?.split('=')[1];
    const market = markets[arg('market') || 'cn'];
    const type = arg('type') || 'open';
    if (!market || !['open', 'close'].includes(type)) throw new Error('Invalid market or type');
    if (!process.env.MP_AGENT_FEISHU_USER) throw new Error('No recipient configured');
    if (arg('review')) {
        const decision = JSON.parse(fs.readFileSync(arg('review'), 'utf8'));
        return dispatchStoredCandidate(decision);
    }
    if (type === 'open') {
        const plan = route({ workflow: 'short_line', market });
        if (plan.decision !== 'pending_gate') return plan;
        return runOpen(market, { scope: process.env.MP_CANDIDATE_SCOPE || 'paper' });
    }
    // 读取持仓
    let positions = [];
    try {
        const futuPositions = execSync('curl -s http://localhost:3000/api/futu/positions', { encoding: 'utf-8' });
        const posData = JSON.parse(futuPositions);
        positions = (posData.data || []).map(p => ({
            symbol: p.code.split('.')[1],
            qty: p.qty,
            cost: p.cost_price?.toFixed(2),
            price: (p.market_val / p.qty)?.toFixed(2),
            pnl: p.pl_ratio > 0 ? `+${p.pl_ratio.toFixed(1)}%` : `${p.pl_ratio.toFixed(1)}%`
        }));
    } catch (e) {
        console.log('[trigger] 读取持仓失败:', e.message);
    }

    // 读取统计
    let backtestCount = 0, evalCount = 0, learningCount = 0;
    let winRate = 'N/A', sharpe = 'N/A', strategyVersion = 'v1.0.1';

    try {
        const [backtests, evaluations, learning, latest] = transaction(historyStore(), [
            { sql: 'SELECT COUNT(*) AS cnt FROM backtest_runs' },
            { sql: 'SELECT COUNT(*) AS cnt FROM evaluation_results' },
            { sql: 'SELECT COUNT(*) AS cnt FROM learning_actions' },
            { sql: 'SELECT win_rate, sharpe FROM backtest_runs ORDER BY created_at DESC LIMIT 1' },
        ]);
        backtestCount = backtests.rows[0].cnt;
        evalCount = evaluations.rows[0].cnt;
        learningCount = learning.rows[0].cnt;
        const result = latest.rows[0];
        if (result) {
            winRate = (result.win_rate * 100).toFixed(1);
            sharpe = result.sharpe?.toFixed(2);
        }
    } catch (e) {
        console.log('[trigger] 读取统计失败:', e.message);
    }

    // 发送飞书通知
    await sendFeishuNotification('close', {
        market,
        date: new Date().toISOString().slice(0, 10),
        positions,
        backtest_count: backtestCount,
        eval_count: evalCount,
        learning_count: learningCount,
        strategy_version: strategyVersion,
        win_rate: winRate,
        sharpe: sharpe
    });
}

if (require.main === module) main().then(result => {
    if (result) console.log(JSON.stringify(result));
    if (result?.status && result.status !== 'completed') process.exitCode = 1;
}).catch(err => { console.error('[trigger]', err.message); process.exitCode = 1; });

module.exports = { runOpen, dispatchStoredCandidate, main };
