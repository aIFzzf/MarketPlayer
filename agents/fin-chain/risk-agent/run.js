/**
 * risk-agent - 风控审核 Agent (Blocking Gate)
 * 职责：
 * 1. 读取 evaluator-agent 的评分结果
 * 2. 按规则判断是否放行
 * 3. 输出 risk_result
 * 4. 触发 Level 3 告警 if fail
 */

const fs = require('fs');
const path = require('path');

const INPUT_FILE = path.join(process.cwd(), 'agents/fin-chain/evaluator-agent/output.json');
const OUTPUT_FILE = path.join(process.cwd(), 'agents/fin-chain/risk-agent/output.json');

// 风控规则
const RULES = {
  min_sharpe: 0.5,
  max_drawdown: 0.20,
  min_win_rate: 0.40
};

const { normalizeBacktest } = require('../../harness/gates/candidate');
const { isCurrent } = require('../../harness/gates/policy');
const { evaluateSignal } = require('../evaluator-agent/run');

function evaluateRisk(row) {
  const base = {
    type: 'risk_result', run_id: row?.run_id, candidate_id: row?.candidate_id, eval_id: row?.eval_id,
    scope: row?.scope, symbol: row?.symbol, market: row?.market, strategy_version: row?.strategy_version,
    input_digest: row?.input_digest, timestamp: row?.timestamp,
  };
  const deny = (reason, eligible = false) => ({
    ...base, result: 'fail', reason, risk_level: 'high', override_required: eligible,
    position_hint: null, stop_loss_rule: null,
  });
  if (row?.level !== 'signal') return deny('not_signal');
  if (row.verdict === 'rejected' || row.verdict === 'discard') return deny(row.verdict);
  if (row.verdict === 'keep') return deny('research_only');
  const evidence = normalizeBacktest(row);
  if (!evidence) return deny('invalid_evidence');
  if (!isCurrent(row.issued_at, row.expires_at)) return deny('expired_or_future');
  if (row.verdict !== 'candidate_' + row.scope) return deny('invalid_verdict_or_scope');
  const expected = evaluateSignal(evidence);
  if (expected.eval_id !== row.eval_id || expected.verdict !== row.verdict ||
      expected.score !== row.score || expected.timestamp !== row.timestamp) return deny('evaluation_mismatch');
  if (row.sharpe < RULES.min_sharpe) return deny('low_sharpe', true);
  if (row.max_drawdown > RULES.max_drawdown) return deny('excessive_drawdown', true);
  if (row.win_rate < RULES.min_win_rate) return deny('low_win_rate', true);

  const low = row.sharpe >= 1 || row.max_drawdown <= 0.15;
  return {
    ...base, result: 'pass', reason: 'risk_pass', risk_level: low ? 'low' : 'mid',
    position_hint: low ? 0.3 : 0.15, override_required: false,
    stop_loss_rule: { stop_loss_pct: 0.05, profit_target_pct: 0.12, trailing_stop: true },
  };
}

// 主函数
async function main() {
  if (!fs.existsSync(INPUT_FILE)) {
    console.error('[risk-agent] 错误: 未找到 evaluator-agent 输出文件');
    process.exit(1);
  }
  
  const input = JSON.parse(fs.readFileSync(INPUT_FILE, 'utf-8'));
  const evaluations = input.evaluations;
  if (!Array.isArray(evaluations)) throw new Error('Invalid evaluation input');
  
  console.log(`[risk-agent] 正在审核 ${evaluations.length} 个候选信号...`);
  
  const riskResults = [];
  let passCount = 0;
  let failCount = 0;
  
  for (const evalResult of evaluations) {
    const risk = evaluateRisk(evalResult);
    riskResults.push(risk);
    if (risk.result === 'pass') {
      passCount++;
      console.log(`[risk-agent] ${risk.symbol}: PASS (${risk.risk_level}) - ${risk.reason}`);
    } else {
      failCount++;
      console.log(`[risk-agent] ${risk.symbol}: FAIL (${risk.risk_level}) - ${risk.reason}`);
    }
  }
  
  console.log(`[risk-agent] 完成: ${passCount} 通过, ${failCount} 拒绝`);
  
  // 输出到文件
  fs.writeFileSync(OUTPUT_FILE, JSON.stringify({
    summary: {
      total: evaluations.length,
      passed: passCount,
      failed: failCount
    },
    results: riskResults,
    timestamp: new Date().toISOString()
  }, null, 2));
  
  console.log(`[risk-agent] 结果已写入 ${OUTPUT_FILE}`);
  
  // 触发 Level 3 告警 if fail
  if (failCount > 0) {
    console.log('\n⚠️ [risk-agent] 检测到失败信号，触发 Level 3 告警...');
    // TODO: 飞书/微信告警
  }
  
  // 输出 JSON 到 stdout
  console.log('\n---OUTPUT---');
  console.log(JSON.stringify({
    type: 'risk_result',
    passed: passCount,
    failed: failCount,
    results: riskResults.map(r => ({
      symbol: r.symbol,
      result: r.result,
      risk_level: r.risk_level,
      reason: r.reason
    })),
    timestamp: new Date().toISOString()
  }, null, 2));
}

module.exports = { evaluateRisk };
if (require.main === module) main().catch(err => {
  console.error('[risk-agent] 错误:', err.message);
  process.exit(1);
});
