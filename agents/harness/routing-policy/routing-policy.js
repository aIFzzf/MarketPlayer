const fs = require('node:fs');
const path = require('node:path');
const { transaction, memoryStore } = require('../utils/sqlite');
const { requestReload } = require('../hooks/deploy-hook');

// The registry describes prerequisites, never an authorization to execute.
const workflows = Object.freeze({
  short_line: { chain: ['data-agent', 'quant-agent', 'backtest-agent', 'evaluator-agent', 'risk-agent'], gate: 'risk-agent' },
  long_value: { chain: ['data-agent', 'value-agent', 'evaluator-agent'], research: true },
  learning: { chain: ['evaluator-agent', 'strategy-learning-agent', 'backtest-agent', 'evaluator-agent'], async: true },
  dev_sync: { chain: ['test-agent', 'ops-agent'], gate: 'test-agent' },
  scan_events: { chain: ['data-agent', 'quant-agent', 'market-agent'], research: true },
  scan_portfolio: { disabled: 'portfolio_chain_not_registered' },
  weekly_value: { disabled: 'weekly_value_chain_not_registered' },
});

function route(trigger, { daily = false, store = memoryStore(), now = new Date() } = {}) {
  const workflow = trigger?.workflow === 'dev' ? 'dev_sync' : trigger?.workflow;
  if (typeof workflow !== 'string' || !Object.hasOwn(workflows, workflow)) {
    return { decision: 'reject', reason: 'unknown_workflow' };
  }
  const rule = workflows[workflow];
  if (rule.disabled) return { decision: 'disabled', reason: rule.disabled };
  const market = trigger.market ?? (daily ? '全局' : '美股');
  if (!['美股', '港股', 'A股', '全局'].includes(market)) return { decision: 'reject', reason: 'unknown_market' };
  const plan = {
    decision: rule.gate ? 'pending_gate' : 'scheduled', workflow, market, chain: [...rule.chain],
    blocking: !!rule.gate, gate: rule.gate, researchOnly: !!rule.research,
    execution: rule.async ? 'async' : 'sync',
  };

  // Only a matching test permit can claim a build. A rejected request must
  // never consume the slot of the next valid build.
  if (workflow === 'dev_sync') return plan;
  const window = daily ? now.toISOString().slice(0, 10) :
    [now.getFullYear(), now.getMonth() + 1, now.getDate(), now.getHours()].join('-');
  const key = [workflow, market, window].join('_');
  const stateFile = path.join(daily ? path.resolve(__dirname, '../../fin-chain/routing-policy') : __dirname, 'state.json');
  const old = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : {};
  const fuse = old.fusebreaks?.[workflow + '_' + market];
  if (fuse?.failures >= 3 && now.getTime() - fuse.last_failure < 86400000) {
    return { decision: 'fusebreak', reason: 'fusebreak_active' };
  }
  const skip = { decision: 'skip', reason: 'duplicate_trigger', key };
  if (old.triggers?.[key]) return skip;
  const [, claim] = transaction(store, [
    { sql: 'CREATE TABLE IF NOT EXISTS workflow_claims (id TEXT PRIMARY KEY, claimed_at TEXT NOT NULL)' },
    { sql: 'INSERT INTO workflow_claims VALUES (?, ?) ON CONFLICT(id) DO NOTHING',
      params: [(daily ? 'daily:' : 'hourly:') + key, now.toISOString()] },
  ]);
  return claim.changes ? { ...plan, key, triggerKey: key } : skip;
}

async function handle(trigger, options) {
  const plan = route(trigger, options);
  if (plan.workflow !== 'dev_sync') return plan;
  return requestReload(trigger, options);
}

async function main(daily = false) {
  const result = await handle(JSON.parse(process.argv[2] || '{}'), { daily });
  console.log('---OUTPUT---\n' + JSON.stringify(result, null, 2));
  if (result.decision === 'reject' || (result.status && result.status !== 'completed')) process.exitCode = 1;
}

if (require.main === module) main().catch(err => { console.error(err.message); process.exitCode = 1; });

module.exports = { workflows, route, handle, main };
