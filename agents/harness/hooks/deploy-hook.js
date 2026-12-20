const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { reviewBuild } = require('../gates/test-agent');
const { POLICY, readTrust } = require('../gates/policy');
const { consume } = require('../gates/ledger');
const { transaction, memoryStore } = require('../utils/sqlite');
const permissions = require('../permissions.json');

const targets = ['quant-agent', 'backtest-agent', 'risk-agent', 'fin-commander'];

function releaseTarget() {
  // Do not take the expected artifact, environment or commit from the permit.
  const filename = process.env.MP_DEPLOY_ARTIFACT;
  let artifactDigest;
  try {
    if (filename) artifactDigest = createHash('sha256').update(fs.readFileSync(filename)).digest('hex');
  } catch {
    // An unreadable artifact is an invalid target. Record the denial.
  }
  return {
    commit: process.env.GITHUB_SHA,
    buildId: process.env.MP_BUILD_ID || process.env.GITHUB_RUN_ID,
    artifactDigest,
    environment: process.env.MP_DEPLOY_ENVIRONMENT,
    policyVersion: POLICY,
  };
}

// This legacy hook only records reload requests. The four local targets and
// their unique IDs are written all-or-nothing, never as a deployment result.
function recordReload(store, key, target) {
  const now = new Date().toISOString();
  transaction(store, [
    { sql: 'CREATE TABLE IF NOT EXISTS audit_log (log_id TEXT PRIMARY KEY, event_type TEXT, agent_id TEXT, input_summary TEXT, output_summary TEXT, version TEXT, operator TEXT, timestamp TEXT)' },
    ...targets.map(name => ({
      sql: 'INSERT INTO audit_log (log_id,event_type,agent_id,input_summary,output_summary,version,operator,timestamp) VALUES (?,?,?,?,?,?,?,?)',
      params: [key + ':' + name, 'deploy', 'ops-agent', name + ' reload', JSON.stringify(target),
        target.commit, 'deploy-hook', now], require_change: true,
    })),
  ]);
  return 'reload:' + key;
}

// Both CLI and dev_sync use this same check. Only the host can supply runtime
// dependencies. Never spread request data into the options argument.
async function requestReload(request, {
  target = releaseTarget(), trust = readTrust(), store = memoryStore(),
  paused = () => process.env.MP_PAUSE_RELOAD === '1', receiver = recordReload,
} = {}) {
  const decision = reviewBuild(request, target, trust);
  if (!permissions['ops-agent'].execute.includes('reload')) decision.reason = 'ops_not_allowed';
  return consume(decision, key => receiver(store, key, decision.target), { store, paused });
}

if (require.main === module) {
  const request = process.argv[2] ? JSON.parse(fs.readFileSync(process.argv[2], 'utf8')) : {};
  requestReload(request).then(result => {
    console.log(JSON.stringify(result));
    if (result.status !== 'completed') process.exitCode = 1;
  }).catch(err => { console.error(err.message); process.exitCode = 1; });
}

module.exports = { requestReload };
