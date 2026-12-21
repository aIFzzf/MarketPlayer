import { readFileSync } from 'fs';
import path from 'path';
import { getPool } from '../postgres';
import { logger } from '../../utils/logger';

export async function runMigrations(): Promise<void> {
  const migrationFiles = [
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
  ];

  logger.info('Starting database migrations...');

  for (const file of migrationFiles) {
    const client = await getPool().connect();
    try {
      const sql = readFileSync(
        path.join(__dirname, file),
        'utf8'
      );

      await client.query(sql);
      logger.info(`Migration ${file} applied successfully`);
    } catch (err: unknown) {
      const code = (err as { code?: string } | null)?.code;
      if (code === '42P07' || code === '42701') {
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

