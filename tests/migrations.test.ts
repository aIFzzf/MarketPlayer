import fs from 'fs';
import path from 'path';
import { getPool } from '../src/db/postgres';
import { runMigrations } from '../src/db/migrations/runner';

jest.mock('../src/db/postgres', () => ({ getPool: jest.fn() }));
jest.mock('../src/utils/logger', () => ({ logger: { info: jest.fn(), error: jest.fn() } }));

const files = ['001_initial_schema.sql', '002_signals_orders.sql', '003_orders_logs.sql',
  '004_widen_external_id.sql', '005_add_feishu_support.sql', '006_add_email_support.sql', '007_orders_sl_tp_and_oco.sql', '008_omnichannel_notifications.sql', '009_trading_rules_and_watchlist.sql', '010_email_login.sql', '011_user_watchlist.sql', '012_paper_trading.sql', '013_quant_training.sql', '014_daily_equity.sql', '015_news_events.sql', '016_order_intent.sql', '017_equity_flow.sql', '018_order_recovery.sql', '019_signal_tracking.sql', '020_signal_metrics.sql', '021_trade_journal.sql',
    '022_research_committee.sql',
    '023_decision_history.sql'];
const client = { query: jest.fn(), release: jest.fn() };
let read: jest.SpyInstance;
beforeEach(() => {
  jest.clearAllMocks();
  read = jest.spyOn(fs, 'readFileSync').mockReturnValue('migration SQL');
  jest.mocked(getPool).mockReturnValue({ connect: jest.fn(async () => client) } as unknown as ReturnType<typeof getPool>);
  client.query.mockResolvedValue({ rows: [] });
});
afterEach(() => read.mockRestore());

it('applies every migration 001 through 023 in order and releases each client', async () => {
  await runMigrations();
  expect(read.mock.calls.map(([file]) => path.basename(String(file)))).toEqual(files);
  expect(client.query).toHaveBeenCalledTimes(files.length);
  expect(client.release).toHaveBeenCalledTimes(files.length);
});

it.each(['42P07', '42701'])('continues past duplicate SQLSTATE %s', async code => {
  client.query.mockRejectedValueOnce(Object.assign(new Error('already exists'), { code }));
  await runMigrations();
  expect(client.query).toHaveBeenCalledTimes(files.length);
  expect(client.release).toHaveBeenCalledTimes(files.length);
});

it('propagates other SQL failures and still releases the client', async () => {
  const failure = Object.assign(new Error('invalid SQL'), { code: '42601' });
  client.query.mockRejectedValueOnce(failure);
  await expect(runMigrations()).rejects.toBe(failure);
  expect(client.query).toHaveBeenCalledTimes(1);
  expect(client.release).toHaveBeenCalledTimes(1);
});
