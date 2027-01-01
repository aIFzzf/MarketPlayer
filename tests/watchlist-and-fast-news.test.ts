jest.mock('../src/services/news/translator', () => ({
  translateNewsItem: async (item: unknown) => item,
  translateNewsItemsToChinese: async (items: unknown[]) => items,
}));
import express, { NextFunction, Request, Response } from 'express';
import axios from 'axios';
import jwt from 'jsonwebtoken';
import { AddressInfo } from 'net';
import { Server } from 'http';
import { readFileSync } from 'fs';
import path from 'path';
import cron from 'node-cron';
import tradeRouter from '../src/api/routes/trade';
import * as db from '../src/db/queries';
import { getPool, query, queryOne } from '../src/db/postgres';
import { migrationFiles, runMigrations } from '../src/db/migrations/runner';
import { getQuote } from '../src/services/market-data';
import { getMarketAnalysis } from '../src/services/market-data/analysis';
import { clearNameCacheForTests, parseTencentNames, resolveChineseNames, toTencentCode } from '../src/services/market-data/names';
import { toYahooSymbol } from '../src/services/market-data/public-fallback';
import { newsService } from '../src/services/news/adapters/service';
import { preFilter } from '../src/services/news/filter';
import { enqueueNewsItem } from '../src/queues/news-queue';
import { startAllFetchers, triggerImmediateNewsRefresh } from '../src/services/scheduler/news-fetcher';
import { config } from '../src/config';
import { WatchlistItem } from '../src/models/user';
import { NewsItem } from '../src/models/signal';

jest.mock('../src/config', () => ({ config: {
  JWT_SECRET: 'watchlist-secret-at-least-32-characters', NEWS_SYMBOLS_US: ['AAPL'], NEWS_SYMBOLS_HK: ['700.HK'],
  NEWS_POLL_CRON: '*/1 * * * *', MACRO_POLL_CRON: '*/5 * * * *', VIP_SOCIAL_CRON: '*/3 * * * *',
  ENABLE_AI_SIGNAL: true, NEWS_MAX_AGE_HOURS: 48,
} }));
jest.mock('../src/db/postgres', () => ({ query: jest.fn(), queryOne: jest.fn(), getPool: jest.fn() }));
jest.mock('../src/db/migrations/validate-pre-market', () => ({ validatePreMarket: jest.fn() }));
jest.mock('../src/db/migrations/validate-order-safety', () => ({ validateOrderSafetySchema: jest.fn() }));
jest.mock('../src/db/migrations/validate-control-plane', () => ({ validateControlPlaneSchema: jest.fn() }));
jest.mock('../src/db/migrations/validate-iteration-goals', () => ({ validateIterationGoalsSchema: jest.fn() }));
jest.mock('axios');
jest.mock('../src/services/market-data', () => ({
  normalizeSymbol: jest.requireActual('../src/services/market-data/symbol').normalizeSymbol,
  getQuote: jest.fn(),
}));
jest.mock('../src/services/market-data/analysis', () => ({ getMarketAnalysis: jest.fn() }));
jest.mock('../src/services/broker', () => ({ getBrokerAdapter: jest.fn() }));
jest.mock('../src/services/trading', () => ({ TradeError: class extends Error {
  constructor(public status: number, message: string) { super(message); }
} }));
jest.mock('../src/services/news/adapters/service', () => ({ newsService: { fetchNews: jest.fn() } }));
jest.mock('../src/services/news/sources/vip-social', () => ({ fetchVipSocialNews: jest.fn(async () => []) }));
jest.mock('../src/services/notification/pusher', () => ({ pushVipBreakingNewsToSubscribers: jest.fn(async () => {}) }));
jest.mock('../src/services/news/filter', () => ({ preFilter: jest.fn(), markAsProcessed: jest.fn() }));
jest.mock('../src/queues/news-queue', () => ({ enqueueNewsItem: jest.fn() }));
jest.mock('../src/utils/logger', () => ({ logger: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock('node-cron', () => ({ schedule: jest.fn() }));

const owner = '00000000-0000-4000-8000-000000000001';
const other = '00000000-0000-4000-8000-000000000002';
const itemId = '00000000-0000-4000-8000-000000000003';
const token = jwt.sign({ userId: owner }, config.JWT_SECRET);
let server: Server;
let base: string;
let clock = Date.parse('2026-12-06T00:00:00Z');
let now: jest.SpyInstance;
const watchlist: WatchlistItem[] = [];
const news: NewsItem[] = [];

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api', tradeRouter);
  app.use((_err: unknown, _req: Request, res: Response, _next: NextFunction) => { res.status(500).json({ error: 'Refresh failed' }); });
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
});
afterAll(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });

beforeEach(() => {
  jest.resetAllMocks();
  clearNameCacheForTests();
  watchlist.length = 0;
  news.length = 0;
  clock += 60_000;
  now = jest.spyOn(Date, 'now').mockImplementation(() => clock);
  jest.mocked(preFilter).mockResolvedValue({ pass: true });
  jest.mocked(newsService.fetchNews).mockImplementation(async ({ market }) => ({
    items: [{ source: 'wire', externalId: market, title: `${market} breaking news`, market, symbols: [] }],
    source: 'wire', fetchedAt: new Date(),
  }));
  jest.mocked(queryOne).mockImplementation(async (sql, args = []) => {
    if (sql.includes('FROM users')) return { id: args[0], isActive: true };
    if (sql.includes('INSERT INTO user_watchlist')) {
      const [userId, symbol, market, alias, updateAlias] = args;
      let item = watchlist.find(row => row.userId === userId && row.symbol === symbol && row.market === market);
      if (!item) {
        item = { id: itemId, userId, symbol, market, alias, createdAt: new Date() };
        watchlist.push(item!);
      } else if (updateAlias) item.alias = alias;
      return item;
    }
    if (sql.includes('DELETE FROM user_watchlist')) {
      const index = watchlist.findIndex(row => row.id === args[0] && row.userId === args[1]);
      return index < 0 ? null : watchlist.splice(index, 1)[0];
    }
    if (sql.includes('INSERT INTO news_items')) {
      if (news.some(row => row.source === args[0] && row.externalId === args[1])) return null;
      const item = { id: String(news.length + 1), source: args[0], externalId: args[1], title: args[2], market: args[5] } as NewsItem;
      news.push(item);
      return item;
    }
    return null;
  });
  jest.mocked(query).mockImplementation(async (sql, args = []) => {
    if (sql.includes('FROM user_watchlist')) return watchlist.filter(row => row.userId === args[0]);
    if (sql.includes('FROM news_items')) return news.slice().reverse().slice(0, args[0]);
    return [];
  });
});
afterEach(() => now?.mockRestore());

async function api(route: string, method = 'GET', body?: unknown, auth: string | null = token) {
  const res = await fetch(`${base}${route}`, { method,
    headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${auth}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: res.status === 204 ? null : (await res.json() as any), headers: res.headers };
}

it('registers migration 009 for replay and declares tables, defaults, uniqueness and risk columns', async () => {
  const sql = readFileSync(path.join(__dirname, '../src/db/migrations/009_trading_rules_and_watchlist.sql'), 'utf8');
  expect(sql).toContain('CREATE TABLE IF NOT EXISTS watchlist');
  expect(sql).toContain('CREATE TABLE IF NOT EXISTS trading_rules');
  expect(sql).toContain('UNIQUE(user_id, symbol, market)');
  expect(sql.match(/REFERENCES users\(id\)/g)).toHaveLength(2);
  for (const column of ['max_daily_loss_pct', 'default_stop_loss_pct', 'default_take_profit_pct', 'max_open_positions']) {
    expect(sql).toContain(`ADD COLUMN IF NOT EXISTS ${column}`);
  }
  expect(sql).toContain("condition_params JSONB NOT NULL DEFAULT '{}'::jsonb");
  expect(sql).toContain("action_type VARCHAR(20) NOT NULL DEFAULT 'signal_only'");
  expect(sql).toContain('dry_run BOOLEAN NOT NULL DEFAULT true');
  const client = { query: jest.fn().mockResolvedValue({ rows: [] }), release: jest.fn() };
  jest.mocked(getPool).mockReturnValue({ connect: async () => client } as unknown as ReturnType<typeof getPool>);
  await runMigrations();
  await runMigrations();
  expect(client.query.mock.calls.filter(([text]) => text === sql)).toHaveLength(2);
  expect(client.release).toHaveBeenCalledTimes(2 * migrationFiles.length);
});

it('searches Yahoo by company name with bounded requests and returns only supported, canonical listings', async () => {
  jest.mocked(axios.get).mockResolvedValue({ data: { quotes: [
    { symbol: 'AAPL', longname: 'Apple Inc.', shortname: 'Apple', exchange: 'NMS', exchDisp: 'NASDAQ', quoteType: 'EQUITY' },
    { symbol: 'AAPL', exchange: 'NMS', quoteType: 'EQUITY', longname: 'Apple Inc.' },
    { symbol: '0700.HK', shortname: 'Tencent', exchange: 'HKG', quoteType: 'EQUITY' },
    { symbol: '600519.SS', shortname: 'Moutai', exchange: 'SHH', quoteType: 'EQUITY' },
    { symbol: '000001.SZ', exchange: 'SHZ', quoteType: 'EQUITY' },
    { symbol: 'BRK-B', shortname: 'Berkshire', exchange: 'NYQ', quoteType: 'EQUITY' },
    { symbol: 'SPY', exchange: 'PCX', quoteType: 'ETF' },
    { symbol: '^GSPC', exchange: 'SNP', quoteType: 'INDEX' },
    { symbol: 'BTC-USD', exchange: 'CCC', quoteType: 'CRYPTOCURRENCY' },
    { symbol: 'GC=F', exchange: 'CMX', quoteType: 'FUTURE' },
    { symbol: 'VOD.L', exchange: 'LSE', quoteType: 'EQUITY' },
    { symbol: 'ETH-USD', exchange: 'CCC', quoteType: 'CRYPTOCURRENCY' },
    { symbol: '^FTSE', exchange: 'FGI', quoteType: 'INDEX' },
    { symbol: 'AAPL260101C00100000', exchange: 'OPR', quoteType: 'OPTION' },
    { symbol: 'A'.repeat(33), exchange: 'NMS', quoteType: 'EQUITY' }, null, {},
  ] } });
  const result = await api('/market/search?q=%20Apple%20Inc.%20');
  expect(result.status).toBe(200);
  expect(result.headers.get('cache-control')).toBe('no-store');
  expect(result.body.fallback).toBe(false);
  expect(result.body.results.map((row: any) => [row.symbol, row.market])).toEqual([
    ['AAPL.US', 'us'], ['700.HK', 'hk'], ['600519.SH', 'a'], ['000001.SZ', 'a'], ['BRK.B.US', 'us'],
    ['SPY.US', 'us'], ['^GSPC', 'index'], ['BTC-USD', 'btc'], ['GC=F', 'commodity'], ['^FTSE', 'index'],
  ]);
  expect(result.body.results[0]).toEqual({ symbol: 'AAPL.US', name: 'Apple Inc.', nameCn: '苹果', market: 'us', exchange: 'NASDAQ', type: 'EQUITY' });
  expect(result.body.results[3].name).toBe('000001.SZ');
  expect(axios.get).toHaveBeenCalledWith('https://query1.finance.yahoo.com/v1/finance/search', expect.objectContaining({
    params: { q: 'Apple Inc.', quotesCount: 10, newsCount: 0 }, timeout: 5000,
  }));
});

it('limits search results and preserves an empty successful search', async () => {
  let yahooCalls = 0;
  jest.mocked(axios.get).mockImplementation(async url => {
    if (String(url).includes('finance.yahoo.com/v1/finance/search')) {
      yahooCalls += 1;
      return {
        data: {
          quotes: yahooCalls === 1
            ? Array.from({ length: 15 }, (_, i) => ({ symbol: `STOCK${i}`, exchange: 'NMS', quoteType: 'EQUITY' }))
            : [],
        },
      };
    }
    return { data: new ArrayBuffer(0) };
  });
  expect((await api('/market/search?q=stock')).body.results).toHaveLength(10);
  expect((await api('/market/search?q=AAPL')).body).toEqual({ results: [], fallback: false });
});

it.each(['', '?q=', '?q=%20%20', '?q=' + 'a'.repeat(101), '?q=AAPL&q=MSFT', '?q[symbol]=AAPL'])(
  'validates search query %s before contacting Yahoo', async query => {
    expect((await api('/market/search' + query)).status).toBe(400);
    expect(axios.get).not.toHaveBeenCalled();
  });

it.each([
  [new Error('offline'), 'Apple', 'AAPL.US'],
  [Object.assign(new Error('rate limited'), { response: { status: 429 } }), '腾讯', '700.HK'],
  [new Error('timeout'), '0700.HK', '700.HK'],
])('falls back to matching known listings when Yahoo fails: %s', async (error, term, symbol) => {
  jest.mocked(axios.get).mockRejectedValue(error);
  const result = await api('/market/search?' + new URLSearchParams({ q: term }));
  expect(result.status).toBe(200);
  expect(result.body).toMatchObject({ fallback: true, results: [{ symbol }] });
});

it('handles malformed provider responses without inventing unknown stocks', async () => {
  jest.mocked(axios.get).mockResolvedValue({ data: { quotes: null } });
  expect((await api('/market/search?q=unknown-company-xyz')).body).toEqual({ fallback: true, results: [] });
});

it.each<[string, [string, string][]]>([
  ['腾讯', [['700.HK', 'hk']]],
  ['茅台', [['600519.SH', 'a']]],
  ['阿里巴巴', [['BABA.US', 'us'], ['9988.HK', 'hk']]],
  ['阿里', [['BABA.US', 'us'], ['9988.HK', 'hk']]],
  ['苹果', [['AAPL.US', 'us']]],
  ['英伟达', [['NVDA.US', 'us']]],
  ['特斯拉', [['TSLA.US', 'us']]],
  ['微软', [['MSFT.US', 'us']]],
  ['谷歌', [['GOOGL.US', 'us']]],
  ['比亚迪', [['002594.SZ', 'a']]],
  ['宁德时代', [['300750.SZ', 'a']]],
  ['比特币', [['BTC-USD', 'btc']]],
  ['以太坊', [['ETH-USD', 'crypto']]],
  ['丰田', [['7203.T', 'jp']]],
  ['三星', [['005930.KS', 'kr']]],
])('finds Chinese query %s offline and adds each listing idempotently for chart loading', async (term, expected) => {
  jest.mocked(axios.get).mockRejectedValue(new Error('offline'));
  const result = await api('/market/search?' + new URLSearchParams({ q: term }));
  expect(result.status).toBe(200);
  expect(result.body.fallback).toBe(true);
  expect(result.body.results.map((stock: any) => [stock.symbol, stock.market])).toEqual(expected);
  jest.mocked(getMarketAnalysis).mockResolvedValue({ candlesticks: [] } as any);
  for (const stock of result.body.results) {
    expect(stock).not.toHaveProperty('aliases');
    const body = { symbol: stock.symbol, market: stock.market, alias: stock.name };
    expect((await api('/market/watchlist', 'POST', body)).body).toMatchObject({ ...body, userId: owner });
    await api('/market/watchlist', 'POST', body);
    expect((await api('/market/candlesticks?' + new URLSearchParams({ symbol: stock.symbol, market: stock.market }))).status).toBe(200);
    expect(getMarketAnalysis).toHaveBeenLastCalledWith(stock.symbol, stock.market, '1d');
  }
  expect((await api('/market/watchlist')).body.map((stock: any) => [stock.symbol, stock.market])).toEqual(expected);
});

it.each([
  ['aapl', 'AAPL.US'], ['NVDA.US', 'NVDA.US'], ['TSLA', 'TSLA.US'], ['MSFT', 'MSFT.US'],
  ['GOOGL', 'GOOGL.US'], ['BABA', 'BABA.US'], ['9988.HK', '9988.HK'], ['HK.00700', '700.HK'],
  ['600519.SS', '600519.SH'], ['002594', '002594.SZ'], ['300750.SZ', '300750.SZ'],
  ['BTC', 'BTC-USD'], ['ETH-USD', 'ETH-USD'], ['7203.T', '7203.T'], ['005930.KS', '005930.KS'],
])('finds global ticker %s in the offline catalog', async (term, symbol) => {
  jest.mocked(axios.get).mockRejectedValue(new Error('offline'));
  const { body } = await api('/market/search?' + new URLSearchParams({ q: term }));
  expect(body.fallback).toBe(true);
  expect(body.results.map((stock: any) => stock.symbol)).toContain(symbol);
});

it.each([
  ['AAPL', 'NMS', 'us', 'AAPL.US', 'AAPL'], ['0700.HK', 'HKG', 'hk', '700.HK', '0700.HK'],
  ['600519.SS', 'SHH', 'a', '600519.SH', '600519.SS'], ['BRK-B', 'NYQ', 'us', 'BRK.B.US', 'BRK-B'],
])('adds search result %s idempotently and uses it directly for chart loading', async (symbol, exchange, market, canonical, yahoo) => {
  jest.mocked(axios.get).mockResolvedValue({ data: { quotes: [{ symbol, exchange, quoteType: 'EQUITY', longname: 'Company' }] } });
  const { body: { results: [stock] } } = await api('/market/search?q=' + encodeURIComponent(symbol));
  const body = { symbol: stock.symbol, market: stock.market, alias: stock.name };
  expect((await api('/market/watchlist', 'POST', body)).body).toMatchObject({ symbol: canonical, market, alias: 'Company', userId: owner });
  await api('/market/watchlist', 'POST', body);
  expect((await api('/market/watchlist')).body).toHaveLength(1);
  jest.mocked(getMarketAnalysis).mockResolvedValue({ candlesticks: [] } as any);
  expect((await api('/market/candlesticks?' + new URLSearchParams({ symbol: stock.symbol, market: stock.market }))).status).toBe(200);
  expect(getMarketAnalysis).toHaveBeenCalledWith(canonical, market, '1d');
  expect(toYahooSymbol(stock.symbol, stock.market)).toBe(yahoo);
});

it('upserts canonical symbols per user, preserves omitted aliases and permits clearing an alias', async () => {
  expect((await api('/market/watchlist', 'POST', { symbol: ' us.aapl ', market: 'us', alias: ' Apple ' })).body)
    .toMatchObject({ id: itemId, userId: owner, symbol: 'AAPL.US', alias: 'Apple' });
  await api('/market/watchlist', 'POST', { symbol: 'AAPL', market: 'us' });
  expect(watchlist).toHaveLength(1);
  expect(watchlist[0].alias).toBe('Apple');
  expect((await api('/market/watchlist', 'POST', { symbol: 'AAPL.US', market: 'us', alias: null })).body.alias).toBeNull();
  expect(queryOne).toHaveBeenCalledWith(expect.stringContaining('ON CONFLICT (user_id, symbol, market)'),
    [owner, 'AAPL.US', 'us', null, true]);
});

it.each([
  ['0700.HK', 'hk', '700.HK'], ['600519', 'a', '600519.SH'], ['btc', 'btc', 'BTC-USD'],
  ['^gspc', 'index', '^GSPC'], ['gc=f', 'commodity', 'GC=F'],
  ['7203.t', 'jp', '7203.T'], ['sap.de', 'eu', 'SAP.DE'], ['005930.ks', 'kr', '005930.KS'],
  ['247540.kq', 'kr', '247540.KQ'], ['eth', 'crypto', 'ETH-USD'], ['sol-usd', 'crypto', 'SOL-USD'],
])('normalizes %s in %s', async (symbol, market, expected) => {
  expect((await api('/market/watchlist', 'POST', { symbol, market })).body.symbol).toBe(expected);
});

it.each([
  { symbol: 'ETH', market: 'btc' }, { symbol: 'AAPL', market: 'hk' },
  { symbol: '700.HK', market: 'us' }, { symbol: 'AAPL', market: 'macro' },
  { symbol: ' ', market: 'us' }, { symbol: 'A'.repeat(32), market: 'us' },
  { symbol: 'AAPL', market: 'us', alias: 'a'.repeat(65) },
  { symbol: 'AAPL', market: 'us', userId: other },
])('rejects invalid watchlist input %j without writing', async body => {
  expect((await api('/market/watchlist', 'POST', body)).status).toBe(400);
  expect(watchlist).toHaveLength(0);
});

it('enriches owned items with live quotes and isolates missing, zero-close and failed quotes', async () => {
  for (const [index, symbol] of ['AAPL.US', 'MSFT.US', 'NVDA.US', 'META.US'].entries()) {
    watchlist.push({ id: String(index), userId: owner, symbol, market: 'us', alias: null, createdAt: new Date() });
  }
  watchlist.push({ ...watchlist[0], id: 'private', userId: other, symbol: 'TSLA.US' });
  const quote = { symbol: 'AAPL.US', market: 'us' as const, price: 110, prevClose: 100, open: 100, high: 111, low: 99, volume: 1000, timestamp: Date.now(), source: 'longbridge' as const };
  jest.mocked(getQuote).mockResolvedValueOnce(quote).mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ ...quote, prevClose: 0 }).mockRejectedValueOnce(new Error('Provider failed'));
  const result = await api('/market/watchlist');
  expect(result.status).toBe(200);
  expect(result.headers.get('cache-control')).toBe('no-store');
  expect(result.body).toHaveLength(4);
  expect(result.body[0].quote).toEqual(quote);
  expect(result.body[0].changePct).toBeCloseTo(10);
  expect(result.body.slice(1).map((item: { changePct: unknown }) => item.changePct)).toEqual([null, null, null]);
  expect(result.body[3].quote).toBeNull();
  expect(getQuote).toHaveBeenCalledTimes(4);
  expect(query).toHaveBeenCalledWith(expect.stringContaining('WHERE user_id = $1'), [owner]);
});

it('deletes only owned items and validates IDs', async () => {
  await api('/market/watchlist', 'POST', { symbol: 'AAPL', market: 'us' });
  const otherToken = jwt.sign({ userId: other }, config.JWT_SECRET);
  expect((await api(`/market/watchlist/${itemId}`, 'DELETE', undefined, otherToken)).status).toBe(404);
  expect(watchlist).toHaveLength(1);
  expect((await api('/market/watchlist/invalid', 'DELETE')).status).toBe(400);
  expect((await api(`/market/watchlist/${itemId}`, 'DELETE')).status).toBe(204);
  expect((await api(`/market/watchlist/${itemId}`, 'DELETE')).status).toBe(404);
  expect((await api('/market/watchlist')).body).toEqual([]);
  expect(queryOne).toHaveBeenCalledWith(expect.stringContaining('WHERE id = $1 AND user_id = $2'), [itemId, owner]);
});

it.each([
  ['/market/watchlist', 'GET'], ['/market/watchlist', 'POST'], [`/market/watchlist/${itemId}`, 'DELETE'],
  ['/market/news/refresh', 'POST'],
  ['/market/search?q=AAPL', 'GET'],
])('requires authentication for %s %s', async (route, method) => {
  expect((await api(route, method, undefined, null)).status).toBe(401);
  expect(query).not.toHaveBeenCalled();
  expect(newsService.fetchNews).not.toHaveBeenCalled();
  expect(axios.get).not.toHaveBeenCalled();
});

it('persists trading-rule defaults and JSON parameters, scopes CRUD by owner and ignores immutable fields', async () => {
  const rule = { id: itemId, userId: owner, name: 'Price alert', symbol: 'AAPL.US', market: 'us' as const, conditionType: 'price_above' };
  jest.mocked(queryOne).mockResolvedValue(rule);
  await db.createTradingRule(owner, rule);
  expect(queryOne).toHaveBeenLastCalledWith(expect.stringContaining('INSERT INTO trading_rules'),
    [owner, 'Price alert', 'AAPL.US', 'us', 'price_above', '{}', 'signal_only', 'buy', 10, null, null, null, true, true, null]);
  await db.updateTradingRule(owner, itemId, { conditionParams: { price: 150 }, enabled: false, stopLossPct: null,
    userId: other, id: other } as db.UpdateTradingRule);
  expect(queryOne).toHaveBeenLastCalledWith(expect.stringContaining('WHERE id = $4 AND user_id = $5'),
    ['{"price":150}', null, false, itemId, owner]);
  const updateSql = jest.mocked(queryOne).mock.calls.at(-1)![0];
  expect(updateSql).toContain('updated_at = NOW()');
  expect(updateSql).toContain('condition_params = $1::jsonb');
  await db.updateTradingRule(owner, itemId, {});
  expect(queryOne).toHaveBeenLastCalledWith('SELECT * FROM trading_rules WHERE id = $1 AND user_id = $2', [itemId, owner]);
  await db.getTradingRules(owner);
  expect(query).toHaveBeenLastCalledWith(expect.stringContaining('FROM trading_rules WHERE user_id = $1'), [owner]);
  expect(await db.deleteTradingRule(owner, itemId)).toBe(true);
  expect(queryOne).toHaveBeenLastCalledWith('DELETE FROM trading_rules WHERE id = $1 AND user_id = $2 RETURNING id', [itemId, owner]);
  jest.mocked(queryOne).mockResolvedValue(null);
  expect(await db.deleteTradingRule(other, itemId)).toBe(false);
});

it('uses the fast cron for equity and BTC polls, macro cron for macro polls, and VIP cron for VIP social polls', () => {
  startAllFetchers();
  expect(jest.mocked(cron.schedule).mock.calls.map(([expression]) => expression))
    .toEqual(['*/1 * * * *', '*/1 * * * *', '*/1 * * * *', '*/1 * * * *', '*/5 * * * *', '*/3 * * * *']);
  const previous = config.NEWS_POLL_CRON;
  config.NEWS_POLL_CRON = '*/2 * * * *';
  try {
    startAllFetchers();
    expect(jest.mocked(cron.schedule).mock.calls[6][0]).toBe('*/2 * * * *');
  } finally { config.NEWS_POLL_CRON = previous; }
});

it('refreshes all markets, returns newly persisted counts and latest news, then enforces a 15s cooldown', async () => {
  const first = await api('/market/news/refresh', 'POST');
  expect(first.status).toBe(200);
  expect(first.body).toMatchObject({ persistedCount: 5, cooldown: false, retryAfterMs: 15_000 });
  expect(first.body.recentNews).toHaveLength(5);
  expect(enqueueNewsItem).toHaveBeenCalledTimes(5);
  const second = await api('/market/news/refresh', 'POST');
  expect(second.body).toMatchObject({ persistedCount: 0, cooldown: true, recentNews: first.body.recentNews });
  expect(newsService.fetchNews).toHaveBeenCalledTimes(5);
  clock += 15_000;
  const third = await api('/market/news/refresh', 'POST');
  expect(third.body).toMatchObject({ persistedCount: 0, cooldown: false });
  expect(newsService.fetchNews).toHaveBeenCalledTimes(10);
  expect(enqueueNewsItem).toHaveBeenCalledTimes(5);
  expect(query).toHaveBeenLastCalledWith(expect.stringContaining('ORDER BY published_at DESC NULLS LAST, created_at DESC LIMIT $1'), [150]);
});

it.each(['btc_rate_limit', 'duplicate_within_1h', 'daily_call_limit_reached'])(
  'captures news despite analysis filter %s, without queueing rejected items', async reason => {
  jest.mocked(preFilter).mockResolvedValue({ pass: false, reason });
  expect(await triggerImmediateNewsRefresh()).toMatchObject({ persistedCount: 5, cooldown: false });
  expect(news).toHaveLength(5);
  expect(enqueueNewsItem).not.toHaveBeenCalled();
});

it('keeps capturing and counts persisted news when the analysis queue is unavailable', async () => {
  jest.mocked(enqueueNewsItem).mockRejectedValue(new Error('Queue unavailable'));
  expect(await triggerImmediateNewsRefresh()).toMatchObject({ persistedCount: 5, cooldown: false });
  expect(news).toHaveLength(5);
});

it('prevents overlapping manual refreshes even after the cooldown expires', async () => {
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  jest.mocked(newsService.fetchNews).mockImplementation(async () => {
    await blocked;
    return { items: [], source: 'wire', fetchedAt: new Date() };
  });
  const first = triggerImmediateNewsRefresh();
  try {
    clock += 20_000;
    expect(await triggerImmediateNewsRefresh()).toMatchObject({ persistedCount: 0, cooldown: true });
    expect(newsService.fetchNews).toHaveBeenCalledTimes(3);
  } finally { release(); await first; }
});

it('continues healthy markets when one source fails and reports total refresh failures', async () => {
  jest.mocked(newsService.fetchNews).mockRejectedValueOnce(new Error('US source down'));
  expect(await triggerImmediateNewsRefresh()).toMatchObject({ persistedCount: 4 });
  clock += 15_000;
  jest.mocked(newsService.fetchNews).mockRejectedValue(new Error('Sources down'));
  expect((await api('/market/news/refresh', 'POST')).status).toBe(500);
  clock += 15_000;
  jest.mocked(newsService.fetchNews).mockResolvedValue({ items: [], source: 'wire', fetchedAt: new Date() });
  expect(await triggerImmediateNewsRefresh()).toMatchObject({ persistedCount: 0, cooldown: false });
});

describe('localized stock names resolution and symbol-name route', () => {
  it('maps symbols to Tencent codes and parses valid quote lines', () => {
    expect(toTencentCode('AAPL.US', 'us')).toBe('usAAPL');
    expect(toTencentCode('BRK.B.US', 'us')).toBe('usBRK.B');
    expect(toTencentCode('700.HK', 'hk')).toBe('hk00700');
    expect(toTencentCode('600519.SH', 'a')).toBe('sh600519');
    expect(toTencentCode('002594.SZ', 'a')).toBe('sz002594');
    expect(toTencentCode('BTC-USD', 'btc')).toBeNull();

    const parsed = parseTencentNames('v_usAAPL="200~苹果~AAPL.OQ";\nv_usEMPTY="200~--~BAD";');
    expect(parsed.get('usAAPL')).toBe('苹果');
    expect(parsed.has('usEMPTY')).toBe(false);
  });

  it('decodes GBK buffer and string responses from Tencent and caches resolved names', async () => {
    const payload = Buffer.concat([
      Buffer.from('v_usSMCIX="200~', 'ascii'),
      Buffer.from([0xb3, 0xac, 0xce, 0xa2]),
      Buffer.from('~SMCIX.OQ";', 'ascii'),
    ]);
    jest.mocked(axios.get).mockResolvedValueOnce({ data: payload });
    const first = await resolveChineseNames([{ symbol: 'SMCIX.US', market: 'us' }]);
    expect(first.get('us:SMCIX.US')).toBe('超微');
    expect(axios.get).toHaveBeenCalledTimes(1);

    const second = await resolveChineseNames([{ symbol: 'SMCIX.US', market: 'us' }]);
    expect(second.get('us:SMCIX.US')).toBe('超微');
    expect(axios.get).toHaveBeenCalledTimes(1);

    jest.mocked(axios.get).mockResolvedValueOnce({ data: 'v_usSTRX="200~测试公司~STRX.OQ";' });
    const fromStr = await resolveChineseNames([{ symbol: 'STRX.US', market: 'us' }]);
    expect(fromStr.get('us:STRX.US')).toBe('测试公司');
  });

  it('serves /market/symbol-name for known, fetched, and invalid tickers', async () => {
    const known = await api('/market/symbol-name?symbol=AAPL&market=us');
    expect(known.status).toBe(200);
    expect(known.body).toEqual({ symbol: 'AAPL', market: 'us', nameCn: '苹果' });

    jest.mocked(axios.get).mockResolvedValueOnce({ data: 'v_usUNKN="200~未知科技~UNKN.OQ";' });
    const fetched = await api('/market/symbol-name?symbol=UNKN&market=us');
    expect(fetched.status).toBe(200);
    expect(fetched.body).toEqual({ symbol: 'UNKN', market: 'us', nameCn: '未知科技' });

    const invalid = await api('/market/symbol-name?symbol=bad!sym&market=us');
    expect(invalid.status).toBe(200);
    expect(invalid.body).toEqual({ symbol: 'BAD!SYM', market: 'us', nameCn: null });
  });
});
