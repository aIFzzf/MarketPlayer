import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import path from 'path';
import type { PoolClient } from 'pg';
import { closePostgres, getPool, initPostgres } from '../postgres';
import { validatePreMarket } from './validate-pre-market';
import { validateOrderSafetySchema } from './validate-order-safety';
import { validateControlPlaneSchema } from './validate-control-plane';
import { validateIterationGoalsSchema } from './validate-iteration-goals';
import { logger } from '../../utils/logger';

export const migrationFiles = [
  '001_initial_schema.sql',
  '002_signals_orders.sql',
  '003_orders_logs.sql',
  '004_widen_external_id.sql',
  '005_add_feishu_support.sql',
  '006_add_email_support.sql',
  '007_orders_sl_tp_and_oco.sql',
  '008_omnichannel_notifications.sql',
  '009_trading_rules_and_watchlist.sql',
  '010_email_login.sql',
  '011_user_watchlist.sql',
  '012_paper_trading.sql',
  '013_quant_training.sql',
  '014_daily_equity.sql',
  '015_news_events.sql',
  '016_order_intent.sql',
  '017_equity_flow.sql',
  '018_order_recovery.sql',
  '019_signal_tracking.sql',
  '020_signal_metrics.sql',
  '021_trade_journal.sql',
  '022_research_committee.sql',
  '023_decision_history.sql',
  '024_pre_market_reports.sql',
  '025_order_safety.sql',
  '026_automation_control_plane.sql',
  '027_iteration_goals.sql',
] as const;

type Migration = typeof migrationFiles[number];
const validators: Partial<Record<Migration, (client: PoolClient) => Promise<void>>> = {
  '024_pre_market_reports.sql': validatePreMarket,
  '025_order_safety.sql': validateOrderSafetySchema,
  '026_automation_control_plane.sql': validateControlPlaneSchema,
  '027_iteration_goals.sql': validateIterationGoalsSchema,
};

// Starting with 024, record the version and SQL digest in the same transaction
// as the migration. A restart revalidates the schema without repeating backfills.
async function applyChecked(client: PoolClient, file: Migration, sql: string): Promise<void> {
  const version = Number.parseInt(file, 10);
  const digest = createHash('sha256').update(sql).digest('hex');
  await client.query('BEGIN');
  try {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('marketplayer:migrations', 0))");
    await client.query(`CREATE TABLE IF NOT EXISTS marketplayer_migrations (
      version INTEGER PRIMARY KEY, filename TEXT NOT NULL UNIQUE, sha256 TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
    const { rows: [prior] } = await client.query<{ filename: string; sha256: string }>(
      'SELECT filename, sha256 FROM marketplayer_migrations WHERE version = $1', [version]);
    if (prior && (prior.filename !== file || prior.sha256 !== digest)) {
      throw new Error(`Migration ${file} differs from the applied version ${version}`);
    }
    if (!prior) await client.query(sql);
    await validators[file]?.(client);
    if (!prior) {
      await client.query('INSERT INTO marketplayer_migrations (version, filename, sha256) VALUES ($1, $2, $3)',
        [version, file, digest]);
    }
    await client.query('COMMIT');
    logger.info(`Migration ${file} ${prior ? 'revalidated' : 'applied successfully'}`);
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

export async function runMigrations(): Promise<void> {
  logger.info('Starting database migrations...');

  for (const file of migrationFiles) {
    const client = await getPool().connect();
    const strict = Number.parseInt(file, 10) >= 24;
    try {
      const sql = readFileSync(path.join(__dirname, file), 'utf8');
      if (!sql.trim()) throw new Error(`Empty migration: ${file}`);
      if (strict) await applyChecked(client, file, sql);
      else {
        await client.query(sql);
        logger.info(`Migration ${file} applied successfully`);
      }
    } catch (err: unknown) {
      const code = (err as { code?: string } | null)?.code;
      if (!strict && (code === '42P07' || code === '42701')) {
        // Existing tables/columns are safe when replaying legacy migrations.
        logger.info(`Migration ${file} already applied, skipping`);
      } else {
        logger.error(`Migration ${file} failed:`, err);
        throw err;
      }
    } finally {
      client.release();
    }
  }

  logger.info('All migrations completed');
}

if (require.main === module) {
  initPostgres().then(runMigrations).finally(closePostgres).catch(error => {
    logger.error('Migration command failed', error);
    process.exitCode = 1;
  });
}
