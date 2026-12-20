const { transaction, memoryStore } = require('../utils/sqlite');

// The legacy research hook can inspect a candidate. A reload request must
// enter deploy-hook with its own matching test evidence.
function latestCandidate() {
  const [result] = transaction(memoryStore(), [{
    sql: "SELECT version_id FROM strategy_versions WHERE status='candidate' ORDER BY created_at DESC LIMIT 1",
  }]);
  return { researchOnly: true, version: result.rows[0]?.version_id ?? null };
}

if (require.main === module) console.log('[strategy-reload-hook]', latestCandidate());
module.exports = { latestCandidate };
