import { randomUUID } from 'crypto';
import { once } from 'events';
import express from 'express';
import { readFileSync } from 'fs';
import { Server } from 'http';
import jwt from 'jsonwebtoken';
import { AddressInfo } from 'net';
import path from 'path';
import { createClient } from 'redis';
import { PoolClient } from 'pg';
import { config } from '../src/config';
import tradeRouter from '../src/api/routes/trade';
import * as db from '../src/db/postgres';
import { getAllUsers, getUserById, updateNotificationSettings } from '../src/db/queries';
import { validatePreMarket } from '../src/db/migrations/validate-pre-market';
import {
  buildPreMarketReport, getPreMarketSettings, listPreMarketReports, pushPreMarketReport,
  resolveEffectiveStrategyPrompt, upsertPreMarketSettings, type PreMarketSettings,
} from '../src/services/market-data/pre-market-report';
import { getBenchmarks } from '../src/services/market-data';
import { publishTradingEvent } from '../src/services/notification/events';
import { pushNotification } from '../src/services/notification/pusher';
import { runPreMarketReports } from '../src/services/scheduler/pre-market-scheduler';

jest.mock('../src/config', () => ({ config: {
  DATABASE_URL: '', PORT: 3010, JWT_SECRET: 'pre-market-db-integration-fixture-only',
} }));
jest.mock('../src/services/broker', () => ({ getBrokerAdapter: jest.fn() }));
jest.mock('../src/services/market-data/analysis', () => ({ getMarketAnalysis: jest.fn() }));
jest.mock('../src/services/trading', () => jest.requireActual('../src/services/trading/errors'));
jest.mock('../src/utils/logger', () => ({ logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn() } }));
jest.mock('../src/db/queries', () => ({ ...jest.requireActual('../src/db/queries'), getRecentNews: jest.fn(async () => []) }));
jest.mock('../src/services/notification/pusher', () => ({ pushNotification: jest.fn() }));
jest.mock('../src/services/notification/events', () => ({ publishTradingEvent: jest.fn() }));
jest.mock('../src/services/ai/base', () => ({ AIProviderFactory: { create: jest.fn() } }));
jest.mock('../src/services/market-data', () => ({ getBenchmarks: jest.fn(async () => []) }));
jest.mock('../src/services/market-data/macro-lei', () => ({ getMacroLeiOverview: jest.fn(async () => null) }));
jest.mock('../src/db/redis', () => ({
  redisClient: {
    set: (key: string, value: string, opts: { NX: true; EX: number }) => mockSet(key, value, opts),
    eval: (lua: string, opts: { keys: string[]; arguments: string[] }) => mockClients[0].eval(lua, opts),
  },
}));

const integration = process.env.MP_TEST_POSTGRES_URL && process.env.MP_TEST_REDIS_SOCKET ? describe : describe.skip;
const mockClients: ReturnType<typeof createClient>[] = [];
const keys = new Set<string>();
let nextConnection = 0;
const mockSet = jest.fn(async (key: string, value: string, opts: { NX: true; EX: number }) => {
  keys.add(key);
  return mockClients[nextConnection++ % 2].set(key, value, opts);
});

integration('pre-market reports with real PostgreSQL and two Redis clients', () => {
  const schema = 'premarket_' + randomUUID().replace(/-/g, '');
  const migration = readFileSync(path.join(__dirname, '../src/db/migrations/024_pre_market_reports.sql'), 'utf8');
  const alice = randomUUID();
  const bob = randomUUID();
  const date = new Date('2026-12-18T01:00:00.000Z');
  const mockPush = jest.mocked(pushNotification);
  let server: Server;
  async function api<T = unknown>(path: string, method = 'GET', data?: object, userId: string = alice) {
    const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api/trade/' + path;
    const response = await fetch(url, {
      method, headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + jwt.sign({ userId }, config.JWT_SECRET, { expiresIn: '1m' }),
      }, body: data ? JSON.stringify(data) : undefined,
    });
    return { status: response.status, body: await response.json() as T };
  }

  async function migrate(client: PoolClient) {
    await client.query(migration);
    await validatePreMarket(client);
  }
  async function cleanupKeys() {
    if (keys.size && mockClients[0]?.isOpen) await mockClients[0].del([...keys]);
    keys.clear();
  }
  beforeAll(async () => {
    const url = new URL(process.env.MP_TEST_POSTGRES_URL!);
    url.searchParams.set('options', '-csearch_path=' + schema);
    config.DATABASE_URL = url.toString();
    await db.initPostgres();
    const pool = db.getPool();
    await pool.query(`CREATE SCHEMA ${schema}`);
    await pool.query(`CREATE TABLE users (
      id uuid PRIMARY KEY, is_active boolean NOT NULL DEFAULT true, updated_at timestamptz NOT NULL DEFAULT NOW(),
      notification_channels jsonb NOT NULL, notification_preferences jsonb NOT NULL DEFAULT '{}'
    )`);
    await db.transaction(migrate);
    for (let i = 0; i < 2; i++) {
      const client = createClient({ socket: { path: process.env.MP_TEST_REDIS_SOCKET!, reconnectStrategy: false } });
      mockClients.push(client);
      await client.connect();
    }
    const app = express();
    app.use(express.json());
    app.use('/api', tradeRouter);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
  });
  beforeEach(async () => {
    jest.clearAllMocks();
    await cleanupKeys();
    await db.query('DELETE FROM users');
    await db.query(`INSERT INTO users (id, notification_channels) VALUES ($1, '["email"]')`, [alice]);
    mockPush.mockResolvedValue({ email: { status: 'sent', messageId: 'message-1' } });
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
    await cleanupKeys();
    await Promise.all(mockClients.filter(client => client.isOpen).map(client => client.quit()));
    await db.getPool().query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await db.closePostgres();
  });

  it('P01 replays the migration and upgrades legacy tables without losing settings or history', async () => {
    await db.transaction(async client => {
      // These columns were absent in the untracked local version of the tables.
      await client.query('ALTER TABLE pre_market_reports DROP COLUMN source, DROP COLUMN request_key');
      await client.query(`INSERT INTO pre_market_reports
        (user_id, market, report_date, title, summary_text, payload)
        VALUES ($1, 'hk', '2026-12-17', 'legacy', 'summary', '{"market":"hk","title":"legacy"}')`, [alice]);
      await client.query(`INSERT INTO pre_market_settings (user_id, enabled_markets) VALUES ($1, '{}')`, [alice]);
      await migrate(client);
      await migrate(client);
    });
    expect((await getPreMarketSettings(alice)).enabledMarkets).toEqual([]);
    expect(await listPreMarketReports(alice)).toEqual([
      expect.objectContaining({ source: 'legacy', title: 'legacy', results: {} }),
    ]);
  });

  it.each([
    ['ALTER TABLE pre_market_settings DROP COLUMN hk_prompt', 'pre_market_settings.hk_prompt'],
    ['ALTER TABLE pre_market_settings ALTER COLUMN strategy_prompt TYPE varchar(20)', 'pre_market_settings.strategy_prompt'],
    ['ALTER TABLE pre_market_reports DROP CONSTRAINT pre_market_reports_market_check', 'market'],
    ['ALTER TABLE pre_market_reports DROP CONSTRAINT pre_market_reports_source_check', 'source'],
    ["ALTER TABLE pre_market_reports ALTER COLUMN source SET DEFAULT 'manual'", 'source expected default'],
    ['ALTER TABLE pre_market_deliveries DROP CONSTRAINT pre_market_deliveries_status_check', 'status'],
    ["ALTER TABLE pre_market_deliveries ALTER COLUMN status SET DEFAULT 'sent'", 'status expected default'],
    ["ALTER TABLE pre_market_settings ALTER COLUMN enabled_markets SET DEFAULT '{}'", 'enabled_markets expected default'],
    ['DROP INDEX idx_pre_market_reports_request', 'unique request index'],
    [`DROP INDEX idx_pre_market_reports_request;
      CREATE UNIQUE INDEX idx_pre_market_reports_request ON pre_market_reports (user_id, request_key) WHERE source = 'manual'`,
    'unique request index'],
  ])('P02 fails validation on schema drift and preserves original rows on rollback (%s)', async (sql, reason) => {
    const saved = await upsertPreMarketSettings(alice, { hkPrompt: 'test' });
    await expect(db.transaction(async client => {
      await client.query(sql);
      await validatePreMarket(client);
    })).rejects.toThrow(reason);
    expect(await getPreMarketSettings(alice)).toEqual(saved);
  });

  it('P03 preserves market selection, prompts and dates across the production query mapping', async () => {
    expect((await api<PreMarketSettings>('pre-market/settings')).body.enabledMarkets).toEqual(['hk', 'us']);
    for (const enabledMarkets of [['us'], ['hk'], []] as Array<Array<'hk' | 'us'>>) {
      const { status, body: saved } = await api<PreMarketSettings>('pre-market/settings', 'PUT',
        { enabledMarkets, strategyPrompt: 'common', usPrompt: 'special' });
      expect(status).toBe(200);
      expect(saved).toMatchObject({ enabledMarkets, strategyPrompt: 'common', hkPrompt: '', usPrompt: 'special' });
      expect(Number.isFinite(Date.parse(saved.updatedAt!))).toBe(true);
      expect(await api('pre-market/settings')).toEqual({ status: 200, body: saved });
      const raw = await db.getPool().query('SELECT enabled_markets, strategy_prompt FROM pre_market_settings WHERE user_id = $1', [alice]);
      expect(raw.rows).toEqual([{ enabled_markets: enabledMarkets, strategy_prompt: 'common' }]);
      expect(resolveEffectiveStrategyPrompt(saved, 'us')).toBe('common\n[美股专项] special');
    }
  });

  it('P04 keeps concurrent partial updates, explicit clear and separate users independent', async () => {
    await db.query(`INSERT INTO users (id, notification_channels) VALUES ($1, '["email"]')`, [bob]);
    await upsertPreMarketSettings(alice, { hkPrompt: 'original' });
    await Promise.all([
      upsertPreMarketSettings(alice, { enabledMarkets: ['us'], usPrompt: 'A' }),
      upsertPreMarketSettings(alice, { strategyPrompt: 'B' }),
    ]);
    expect(await upsertPreMarketSettings(alice, { hkPrompt: '' })).toMatchObject({
      enabledMarkets: ['us'], strategyPrompt: 'B', usPrompt: 'A', hkPrompt: '',
    });
    expect(await getPreMarketSettings(bob)).toMatchObject({ enabledMarkets: ['hk', 'us'], usPrompt: '', hkPrompt: '' });
  });

  it('P05 returns a storage error and never sends on malformed rows', async () => {
    await db.query(`INSERT INTO pre_market_settings (user_id, enabled_markets) VALUES ($1, ARRAY['bad'])`, [alice]);
    await expect(getPreMarketSettings(alice)).rejects.toMatchObject({ status: 503 });
    expect((await api('pre-market/settings')).status).toBe(503);
    expect((await api('pre-market/settings', 'PUT', { usPrompt: 'draft' })).status).toBe(503);
    expect((await db.query('SELECT us_prompt FROM pre_market_settings WHERE user_id = $1', [alice]))[0].usPrompt).toBe('');
    await runPreMarketReports('hk', date);
    expect(mockSet).not.toHaveBeenCalled();
    expect(mockPush).not.toHaveBeenCalled();
  });

  it('P05 returns 503 with a missing settings table and recovers without sending or changing settings', async () => {
    const saved = await upsertPreMarketSettings(alice, { enabledMarkets: [], strategyPrompt: 'keep' });
    await db.query('ALTER TABLE pre_market_settings RENAME TO pre_market_settings_unavailable');
    try {
      expect((await api('pre-market/settings')).status).toBe(503);
      expect((await api('pre-market/settings', 'PUT', { strategyPrompt: 'draft' })).status).toBe(503);
      expect((await api('pre-market/push', 'POST', { market: 'us' })).status).toBe(503);
      await runPreMarketReports('us', date);
      expect(mockSet).not.toHaveBeenCalled();
      expect(mockPush).not.toHaveBeenCalled();
    } finally {
      await db.query('ALTER TABLE pre_market_settings_unavailable RENAME TO pre_market_settings');
    }
    expect(await api('pre-market/settings')).toEqual({ status: 200, body: saved });
  });

  it('P05 keeps the session on a failed user lookup, while inactive or missing users remain unauthorized', async () => {
    expect((await api('pre-market/settings', 'GET', undefined, bob)).status).toBe(401);
    expect((await api('pre-market/settings', 'GET', undefined, 'invalid-user')).status).toBe(401);
    const failure = jest.spyOn(db, 'queryOne').mockRejectedValueOnce(new Error('database unavailable'));
    expect((await api('pre-market/settings')).status).toBe(503);
    failure.mockRestore();
    expect((await api('pre-market/settings')).status).toBe(200);
    await db.query('UPDATE users SET is_active = false WHERE id = $1', [alice]);
    expect((await api('pre-market/settings')).status).toBe(401);
  });

  it('P06 respects both spellings and conflicting opt-outs before Redis, events and channels', async () => {
    const saved = await api('notifications/settings', 'PUT', { notificationPreferences: { events: { pre_market: false } } });
    expect(saved).toMatchObject({ status: 200, body: { notificationPreferences: { events: { pre_market: false } } } });
    expect((await api('pre-market/push', 'POST', { market: 'hk', requestId: randomUUID() })).status).toBe(409);
    for (const events of [{ pre_market: false }, { preMarket: false }, { preMarket: false, pre_market: true }]) {
      await db.query('UPDATE users SET notification_preferences = $1 WHERE id = $2',
        [JSON.stringify({ events: { ...events, news: true } }), alice]);
      const user = (await getUserById(alice))!;
      expect(user.notificationPreferences?.events).toEqual({ pre_market: false, news: true });
      expect((await getAllUsers())[0].notificationPreferences?.events?.pre_market).toBe(false);
      await runPreMarketReports('us', date);
      const build = jest.fn();
      await expect(pushPreMarketReport(user, { source: 'manual', market: 'hk', build, strategyPrompt: '' }))
        .rejects.toMatchObject({ status: 409 });
      expect(build).not.toHaveBeenCalled();
    }
    expect(mockSet).not.toHaveBeenCalled();
    expect(mockPush).not.toHaveBeenCalled();
    expect(publishTradingEvent).not.toHaveBeenCalled();
  });

  it.each(['event', 'market'])('P06 rechecks the %s opt-out if it changes during generation', async setting => {
    jest.mocked(getBenchmarks).mockImplementationOnce(async () => {
      if (setting === 'event') {
        await updateNotificationSettings(alice, { notificationPreferences: { events: { pre_market: false } } });
      } else {
        await upsertPreMarketSettings(alice, { enabledMarkets: [] });
      }
      return [];
    });
    await runPreMarketReports('hk', date);
    expect(getBenchmarks).toHaveBeenCalledTimes(1);
    expect(mockPush).not.toHaveBeenCalled();
    expect(publishTradingEvent).not.toHaveBeenCalled();
  });

  it('P07 treats market switches as automatic-only and never pushes a preview', async () => {
    await db.query(`INSERT INTO users (id, notification_channels) VALUES ($1, '["email"]')`, [bob]);
    await upsertPreMarketSettings(alice, { enabledMarkets: ['us'] });
    await upsertPreMarketSettings(bob, { enabledMarkets: [] });
    await runPreMarketReports('hk', date);
    await runPreMarketReports('us', date);
    expect(mockPush).toHaveBeenCalledTimes(1);
    expect(mockPush.mock.calls[0][0].id).toBe(alice);
    expect((await api('pre-market/report?market=hk', 'GET', undefined, bob)).status).toBe(200);
    expect(mockPush).toHaveBeenCalledTimes(1);
    const request = { market: 'hk', requestId: randomUUID() };
    const sent = await api('pre-market/push', 'POST', request, bob);
    expect(sent).toMatchObject({ status: 200, body: { requestId: request.requestId, results: { email: { status: 'sent' } } } });
    expect(await api('pre-market/push', 'POST', request, bob)).toEqual(sent);
    expect(mockPush).toHaveBeenCalledTimes(2);
    expect(mockPush.mock.calls[1][0].id).toBe(bob);
    expect((await getPreMarketSettings(bob)).enabledMarkets).toEqual([]);
  });

  it('P08 allows one dispatch per local market date, including concurrent claims and a Redis failure', async () => {
    await Promise.all([runPreMarketReports('hk', date), runPreMarketReports('hk', date)]);
    expect(mockPush).toHaveBeenCalledTimes(1);
    const key = `pre_market:report:${alice}:hk:2026-12-18`;
    expect(await mockClients[1].ttl(key)).toBeGreaterThan(100000);
    await runPreMarketReports('us', date);
    expect(keys.has(`pre_market:report:${alice}:us:2026-12-17`)).toBe(true);
    const tomorrow = new Date('2026-12-19T01:00:00Z');
    mockSet.mockRejectedValueOnce(new Error('Redis unavailable'));
    await runPreMarketReports('hk', tomorrow);
    expect(mockPush).toHaveBeenCalledTimes(2);
    await runPreMarketReports('hk', tomorrow);
    expect(mockPush).toHaveBeenCalledTimes(3);
    // Even an expired Redis key cannot replay an already claimed channel.
    await mockClients[0].del(key);
    await runPreMarketReports('hk', date);
    expect(mockPush).toHaveBeenCalledTimes(3);
    expect(await listPreMarketReports(alice, { market: 'hk' })).toHaveLength(2);
  });

  it.each(['before', 'after'])('P09 retries a known-unsent request when storage failed %s history commit', async failure => {
    const query = db.query;
    const spy = jest.spyOn(db, 'query').mockImplementation(async (sql, args, conn) => {
      if (sql.includes('INSERT INTO pre_market_reports')) {
        if (failure === 'after') await query(sql, args, conn);
        throw new Error('simulated database failure');
      }
      return query(sql, args, conn);
    });
    await runPreMarketReports('hk', date);
    spy.mockRestore();
    expect(mockPush).not.toHaveBeenCalled();
    expect(await listPreMarketReports(alice)).toHaveLength(failure === 'after' ? 1 : 0);
    await runPreMarketReports('hk', date);
    expect(mockPush).toHaveBeenCalledTimes(1);
    expect(getBenchmarks).toHaveBeenCalledTimes(failure === 'after' ? 1 : 2);
    expect(await listPreMarketReports(alice)).toEqual([expect.objectContaining({
      source: 'scheduled', results: { email: { status: 'sent', messageId: 'message-1' } },
    })]);
  });

  it('P09 never releases a lease taken over by another worker', async () => {
    const key = `pre_market:report:${alice}:hk:2026-12-18`;
    const query = db.query;
    jest.spyOn(db, 'query').mockImplementation(async (sql, args, conn) => {
      if (sql.includes('INSERT INTO pre_market_reports')) {
        await mockClients[1].set(key, 'next-owner', { EX: 300 });
        throw new Error('failed before commit');
      }
      return query(sql, args, conn);
    });
    await runPreMarketReports('hk', date);
    expect(await mockClients[1].get(key)).toBe('next-owner');
    expect(mockPush).not.toHaveBeenCalled();
  });

  it('P09 leaves a dispatched channel unrepeatable on receipt write failure', async () => {
    const query = db.query;
    const spy = jest.spyOn(db, 'query').mockImplementation(async (sql, args, conn) => {
      if (sql.includes('UPDATE pre_market_deliveries SET status = $3')) throw new Error('lost acknowledgment');
      return query(sql, args, conn);
    });
    await runPreMarketReports('us', date);
    spy.mockRestore();
    await runPreMarketReports('us', date);
    expect(mockPush).toHaveBeenCalledTimes(1);
    expect(await listPreMarketReports(alice)).toEqual([expect.objectContaining({
      results: { email: { status: 'unknown' } },
    })]);
  });

  it('P10 keeps manual retries isolated and never repeats a sent, failed or ambiguous channel', async () => {
    await db.query(`INSERT INTO users (id, notification_channels) VALUES ($1, '["email"]')`, [bob]);
    await updateNotificationSettings(alice, { notificationChannels: ['email', 'bark', 'feishu'] });
    const user = (await getUserById(alice))!;
    mockPush.mockImplementation(async (_user, _payload, options) => {
      const channel = options?.channels?.[0];
      if (channel === 'feishu') throw new Error('lost receipt');
      if (channel === 'bark') return { bark: { status: 'failed' } };
      return { email: { status: 'sent' } };
    });
    const build = jest.fn(() => buildPreMarketReport({ market: 'hk', now: date, skipAI: true }));
    const request = {
      source: 'manual' as const, market: 'hk' as const, requestId: randomUUID(), strategyPrompt: '', build,
    };
    const [a, b] = await Promise.all([pushPreMarketReport(user, request), pushPreMarketReport(user, request)]);
    expect(a.report.id).toBe(b.report.id);
    const repeated = await pushPreMarketReport(user, request);
    expect(repeated.results).toMatchObject({
      email: { status: 'sent' }, bark: { status: 'failed' }, feishu: { status: 'unknown' },
    });
    expect(mockPush).toHaveBeenCalledTimes(3);
    expect(publishTradingEvent).toHaveBeenCalledTimes(1);
    await expect(pushPreMarketReport(user, { ...request, market: 'us' })).rejects.toMatchObject({ status: 409 });
    expect(await listPreMarketReports(bob)).toEqual([]);
    const other = await pushPreMarketReport((await getUserById(bob))!, request);
    expect(other.report.id).not.toBe(a.report.id);
    await runPreMarketReports('hk', date);
    const history = await listPreMarketReports(alice);
    expect(history).toHaveLength(2);
    expect(history).toEqual(expect.arrayContaining([expect.objectContaining({
      source: 'manual', id: a.report.id, requestId: request.requestId,
    }), expect.objectContaining({ source: 'scheduled' })]));
    expect(await listPreMarketReports(alice, { market: 'us' })).toEqual([]);
    expect(await listPreMarketReports(alice, { limit: 1 })).toHaveLength(1);
  });
});
