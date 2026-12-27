import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';

export const DEFAULT_MEMORY_DB = path.join(process.cwd(), 'memory-store.db');

export function resolveMemoryDbPath(explicitPath) {
  return explicitPath || process.env.DUAL_LOOP_MEMORY_DB || DEFAULT_MEMORY_DB;
}

function ensureSchema(db) {
  db.exec(`
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS audit_log (
      log_id TEXT PRIMARY KEY,
      event_type TEXT,
      agent_id TEXT,
      input_summary TEXT,
      output_summary TEXT,
      version TEXT,
      operator TEXT,
      timestamp TEXT
    );
    CREATE TABLE IF NOT EXISTS agent_logs (
      log_id TEXT PRIMARY KEY,
      run_id TEXT,
      agent_id TEXT NOT NULL,
      input_summary TEXT,
      output_summary TEXT,
      status TEXT NOT NULL,
      error_message TEXT,
      timestamp TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS state_transitions (
      id TEXT PRIMARY KEY,
      object_type TEXT,
      object_id TEXT,
      from_status TEXT,
      to_status TEXT,
      triggered_by TEXT,
      reason TEXT,
      timestamp TEXT
    );
  `);
}

export function writeAuditBatch({ dbPath, auditLogs = [], agentLogs = [], stateTransitions = [] }) {
  const target = resolveMemoryDbPath(dbPath);
  if (!auditLogs.length && !agentLogs.length && !stateTransitions.length) {
    return { ok: true, skipped: true, dbPath: target };
  }
  let db;
  try {
    db = new DatabaseSync(target);
    ensureSchema(db);
    const insertAudit = db.prepare(
      `INSERT OR REPLACE INTO audit_log
       (log_id, event_type, agent_id, input_summary, output_summary, version, operator, timestamp)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertAgent = db.prepare(
      `INSERT OR REPLACE INTO agent_logs
       (log_id, run_id, agent_id, input_summary, output_summary, status, error_message, timestamp)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertState = db.prepare(
      `INSERT OR REPLACE INTO state_transitions
       (id, object_type, object_id, from_status, to_status, triggered_by, reason, timestamp)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    db.exec('BEGIN IMMEDIATE');
    try {
      for (const row of auditLogs) {
        insertAudit.run(
          row.log_id,
          row.event_type,
          row.agent_id,
          row.input_summary ?? '',
          row.output_summary ?? '',
          row.version ?? 'dual-loop-v1',
          row.operator ?? 'dual-loop-runner',
          row.timestamp,
        );
      }
      for (const row of agentLogs) {
        insertAgent.run(
          row.log_id,
          row.run_id ?? null,
          row.agent_id,
          row.input_summary ?? '',
          row.output_summary ?? '',
          row.status ?? 'success',
          row.error_message ?? null,
          row.timestamp,
        );
      }
      for (const row of stateTransitions) {
        insertState.run(
          row.id,
          row.object_type,
          row.object_id,
          row.from_status ?? '',
          row.to_status,
          row.triggered_by ?? 'dual-loop-runner',
          row.reason ?? '',
          row.timestamp,
        );
      }
      db.exec('COMMIT');
    } catch (innerErr) {
      db.exec('ROLLBACK');
      throw innerErr;
    }

    return {
      ok: true,
      dbPath: target,
      counts: {
        auditLogs: auditLogs.length,
        agentLogs: agentLogs.length,
        stateTransitions: stateTransitions.length,
      },
    };
  } catch (err) {
    return { ok: false, dbPath: target, error: err?.message || String(err) };
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

export function readAuditCounts(dbPath) {
  const target = resolveMemoryDbPath(dbPath);
  const db = new DatabaseSync(target, { readOnly: true });
  try {
    const count = (table) => Number(db.prepare(`SELECT count(*) AS c FROM ${table}`).get().c);
    return {
      audit_log: count('audit_log'),
      agent_logs: count('agent_logs'),
      state_transitions: count('state_transitions'),
    };
  } finally {
    db.close();
  }
}
