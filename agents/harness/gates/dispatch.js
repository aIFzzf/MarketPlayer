const { evaluateSignal } = require('../../fin-chain/evaluator-agent/run');
const { evaluateRisk } = require('../../fin-chain/risk-agent/run');
const { matchesSignal } = require('./candidate');
const { consume } = require('./ledger');
const { transaction, memoryStore } = require('../utils/sqlite');
const { POLICY, digest, allowsException, readTrust } = require('./policy');
const permissions = require('../permissions.json');

const runSchema = {
  sql: 'CREATE TABLE IF NOT EXISTS candidate_runs (run_id TEXT PRIMARY KEY, run TEXT NOT NULL, evidence TEXT NOT NULL)',
};

// The producer commits one immutable batch before a receiver can claim it.
// There is deliberately no upsert or "latest file" lookup here.
function saveRun(run, reports, store = memoryStore()) {
  transaction(store, [
    runSchema,
    { sql: 'INSERT INTO candidate_runs VALUES (?, ?, ?)',
      params: [run.run_id, JSON.stringify(run), JSON.stringify(reports)], require_change: true },
  ]);
}

function loadCandidate(runId, candidateId, store = memoryStore()) {
  const [, result] = transaction(store, [
    runSchema, { sql: 'SELECT run, evidence FROM candidate_runs WHERE run_id = ?', params: [runId] },
  ]);
  if (!result.rows.length) return null;
  const row = result.rows[0];
  const matches = JSON.parse(row.evidence).filter(r => r.signal.candidate_id === candidateId);
  return matches.length === 1 ? { run: JSON.parse(row.run), ...matches[0] } : null;
}

function reviewCandidate({ run, signal, backtest, evaluation, exception }, trust = {}) {
  const key = digest(['dispatch', run?.run_id, signal?.candidate_id, run?.scope]);
  const decision = {
    kind: 'dispatch', key, policyVersion: POLICY, actor: 'risk-agent',
    run, candidate: signal?.candidate_id, inputDigest: signal?.input_digest,
  };
  if (!matchesSignal(run, signal, backtest)) return { ...decision, reason: 'invalid_or_mismatched_input' };
  const fresh = evaluateSignal(backtest);
  if (!evaluation || digest(evaluation) !== digest(fresh)) return { ...decision, reason: 'evaluation_mismatch' };
  const risk = evaluateRisk(fresh);
  const original = { evaluation: fresh, risk };
  const evidenceDigest = digest(original);
  const deadline = Date.parse(run.expires_at);
  const review = { ...decision, original, evidenceDigest, deadline };
  if (!permissions['risk-agent'].approve.includes('risk_' + risk.result) ||
      !permissions['fin-commander'].approve.includes('team_level_dispatch')) {
    return { ...review, reason: 'missing_permission' };
  }
  if (run.market_status !== 'risk_on') return { ...review, reason: 'market_not_allowed' };
  if (signal.confidence < 0.4) return { ...review, reason: 'low_confidence' };
  if (risk.result === 'pass') return review;
  if (!risk.override_required ||
      !allowsException(exception, 'commander', 'dispatch', key, evidenceDigest, [risk.reason], trust) ||
      Date.parse(exception.payload.issuedAt) < Date.parse(run.issued_at)) {
    return { ...review, reason: risk.reason };
  }
  return { ...review, exception, deadline: Math.min(deadline, Date.parse(exception.payload.expiresAt)) };
}

// fin-commander can receive a reviewed candidate, never an order instruction.
// The receiver must return a durable receipt. Missing receipts hold the claim.
async function dispatchCandidate(request, {
  receiver, store = memoryStore(), trust = readTrust(), paused = () => process.env.MP_PAUSE_DISPATCH === '1',
} = {}) {
  const { run, signal, evaluation, backtest } = request;
  const saved = loadCandidate(run?.run_id, signal?.candidate_id, store);
  const decision = reviewCandidate(request, trust);
  if (!saved || digest(saved) !== digest({ run, signal, evaluation, backtest })) {
    decision.reason = 'unbound_candidate';
  }
  if (typeof receiver !== 'function') decision.reason = 'missing_receiver';
  return consume(decision, key => receiver({ key, signal: saved.signal, review: decision.original }), { store, paused });
}

module.exports = { dispatchCandidate, reviewCandidate, saveRun, loadCandidate };
