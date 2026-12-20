// The existing runtime includes Python 3. Its standard library supports SQLite
// on Node 20 without installing two different native Node bindings.
const { execFileSync } = require('node:child_process');
const path = require('node:path');

function transaction(filename, statements, { readOnly = false } = {}) {
  if (!filename || !path.isAbsolute(filename)) throw new Error('An absolute SQLite path is required');
  const args = ['-I', '-B', path.join(__dirname, 'sqlite.py'), filename];
  if (readOnly) args.push('readonly');
  return JSON.parse(execFileSync('python3', args, {
    input: JSON.stringify(statements), encoding: 'utf8', timeout: 10000,
    stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 8 * 1024 * 1024,
  }));
}

function memoryStore() {
  // A request can never choose a different ledger for the same action.
  return process.env.MP_MEMORY_STORE_PATH || path.resolve(__dirname, '../../../memory-store.db');
}

function historyStore() {
  return process.env.MP_AGENT_HISTORY_PATH || path.resolve(__dirname, '../../../memory-store/marketplayer.db');
}

module.exports = { transaction, memoryStore, historyStore };
