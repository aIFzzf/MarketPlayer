const { transaction, memoryStore } = require('../utils/sqlite');

function inspectSchema() {
  const store = memoryStore();
  const tables = ['signal_candidates', 'backtest_runs', 'strategy_versions'];
  const [{ rows }] = transaction(store, [{ sql: "SELECT name FROM sqlite_master WHERE type='table'" }]);
  const names = new Set(rows.map(r => r.name));
  const status = {};
  for (const table of tables) {
    status[table] = names.has(table)
      ? { exists: true, count: transaction(store, [{ sql: 'SELECT COUNT(*) AS n FROM ' + table }])[0].rows[0].n }
      : { exists: false };
  }
  transaction(store, [{
    sql: 'INSERT INTO audit_log (log_id,event_type,agent_id,input_summary,output_summary,version,operator,timestamp) VALUES (?,?,?,?,?,?,?,?)',
    params: ['schema_' + Date.now(), 'deploy', 'ops-agent', 'schema version check', JSON.stringify(status),
      'v1', 'schema-change-hook', new Date().toISOString()],
  }]);
  return status;
}

if (require.main === module) console.log('[schema-change-hook]', inspectSchema());
module.exports = { inspectSchema };
