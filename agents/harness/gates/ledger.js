const { randomUUID } = require('node:crypto');
const { transaction, memoryStore } = require('../utils/sqlite');

const schema = [
  { sql: 'CREATE TABLE IF NOT EXISTS gate_decisions (id TEXT PRIMARY KEY, action_key TEXT NOT NULL, kind TEXT NOT NULL, evidence TEXT NOT NULL, decided_at TEXT NOT NULL)' },
  { sql: "CREATE TABLE IF NOT EXISTS gate_actions (action_key TEXT PRIMARY KEY, decision_id TEXT NOT NULL REFERENCES gate_decisions(id), status TEXT NOT NULL CHECK (status IN ('needs_review','completed')), receipt TEXT, updated_at TEXT NOT NULL)" },
];

// An attempt is recorded even on rejection. The claim and the evidence are
// committed together BEFORE the effect. A crash or lost receipt stays held.
async function consume(decision, effect, { store = memoryStore(), paused = () => false } = {}) {
  const id = randomUUID();
  const now = new Date().toISOString();
  const { kind, key, deadline } = decision;
  const reason = paused() ? 'paused' : decision.reason;
  const statements = [
    ...schema,
    { sql: 'INSERT INTO gate_decisions VALUES (?, ?, ?, ?, ?)',
      params: [id, key, kind, JSON.stringify({ ...decision, reason }), now], require_change: true },
  ];
  if (!reason) {
    statements.push({
      sql: "INSERT INTO gate_actions (action_key,decision_id,status,updated_at) SELECT ?,?,'needs_review',? " +
        "WHERE ? > strftime('%s','now') * 1000 + CAST(substr(strftime('%f','now'),4) AS INTEGER) " +
        'ON CONFLICT(action_key) DO NOTHING',
      params: [key, id, now, deadline],
    });
  }
  const result = transaction(store, statements);
  if (reason) return { status: 'blocked', reason, key };
  if (result.at(-1).changes !== 1) {
    return { status: 'blocked', reason: deadline <= Date.now() ? 'expired' : 'already_claimed', key };
  }
  if (paused() || Date.now() >= deadline) return { status: 'needs_review', key };

  let receipt;
  try {
    receipt = await effect(key);
    if (typeof receipt !== 'string' || !receipt.trim()) return { status: 'needs_review', key };
    finish(store, key, id, receipt);
  } catch {
    // The receiver may have applied the effect. Never release or retry here.
    return { status: 'needs_review', key };
  }
  return { status: 'completed', key, receipt };
}

function finish(store, key, id, receipt) {
  transaction(store, [{
    sql: "UPDATE gate_actions SET status='completed', receipt=?, updated_at=? " +
      "WHERE action_key=? AND decision_id=? AND status='needs_review'",
    params: [receipt, new Date().toISOString(), key, id], require_change: true,
  }]);
}

// Host-only recovery. Query the original receiver, never invoke its effect
// again or accept a receipt from the request. No verifiable match stays held.
async function reconcileAction(key, { store = memoryStore(), lookup } = {}) {
  const results = transaction(store, [
    ...schema,
    { sql: 'SELECT decision_id, status, receipt FROM gate_actions WHERE action_key=?', params: [key] },
  ]);
  const action = results.at(-1).rows[0];
  if (!action) return { status: 'unknown', key };
  if (action.status === 'completed') return { status: action.status, key, receipt: action.receipt };
  if (typeof lookup === 'function') {
    const proof = await lookup(key);
    if (proof?.key === key && typeof proof.receipt === 'string' && proof.receipt.trim()) {
      finish(store, key, action.decision_id, proof.receipt);
      return { status: 'completed', key, receipt: proof.receipt };
    }
  }
  return { status: 'needs_review', key };
}

module.exports = { consume, reconcileAction };
