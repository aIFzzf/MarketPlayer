import { mockOrderStorage, orderWrites, expectDeliveryWrite } from './fixtures/order-storage';
jest.mock('../src/services/trading/preview-store', () => jest.requireActual('./fixtures/preview-store'));
import { getLongbridgeOrderMode } from '../src/services/longbridge/connection';
import { getQuantityRule } from '../src/services/trading/quantity';
import { AddressInfo } from 'net';
import { once } from 'events';
import { createServer } from 'http';
import jwt from 'jsonwebtoken';
import WebSocket from 'ws';
import { httpServer, webSocketHub } from '../src/api/server';
import * as db from '../src/db/queries';
import { query, queryOne } from '../src/db/postgres';
import * as marketData from '../src/services/market-data';
import { getBrokerAdapter } from '../src/services/broker';
import { checkRisk } from '../src/services/risk/engine';
import { slTpEngine } from '../src/services/sl-tp/engine';
import { publishTradingEvent } from '../src/services/notification/events';
import { Order, PositionProtection } from '../src/models/order';
import { User } from '../src/models/user';
import { Signal, SignalDelivery, RiskCheckResult } from '../src/models/signal';
import { acquireDistributedLock, releaseDistributedLock } from '../src/utils/idempotency';
import { getMarketAnalysis } from '../src/services/market-data/analysis';
import { attachWebSocketHub } from '../src/api/ws';
import axios from 'axios';
import { redisClient } from '../src/db/redis';
import { TradeError } from '../src/services/trading/validation';
import { pushNotification } from '../src/services/notification/pusher';

jest.mock('../src/services/trading/quantity', () => ({ ...jest.requireActual('../src/services/trading/quantity'), getQuantityRule: jest.fn() }));
jest.mock('../src/services/longbridge/connection', () => ({ getLongbridgeCredentials: jest.fn(async () => null), getLongbridgeOrderMode: jest.fn(async () => 'A') }));
jest.mock('axios');
jest.mock('../src/services/notification/pusher', () => ({ pushNotification: jest.fn() }));
jest.mock('../src/db/redis', () => ({ redisClient: { get: jest.fn(), set: jest.fn() } }));
jest.mock('../src/services/scheduler/news-fetcher', () => ({ triggerImmediateNewsRefresh: jest.fn(async () => ({ persistedCount: 0, cooldown: false })) }));

jest.mock('../src/config', () => ({ config: {
  PORT: 3010, JWT_SECRET: 'test-secret-with-at-least-32-characters', JWT_EXPIRES_IN: '1h', ADMIN_DISCORD_USER_ID: '123456789012345678', ADMIN_EMAIL: 'neozheng2336@gmail.com', PREFERRED_BROKER: 'longbridge', LONGBRIDGE_ORDER_MODE: 'A', COLD_START_MODE: false,
} }));
jest.mock('../src/db/queries', () => ({ getBrokerAccount: jest.fn(), getUserById: jest.fn(), getUserByDiscordId: jest.fn(), getManualPositions: jest.fn(),
  getUserByEmail: jest.fn(), upsertUserByEmail: jest.fn(), getRecentNews: jest.fn(),
  getDelivery: jest.fn(), getSignal: jest.fn(), createSignal: jest.fn(), createSignalDelivery: jest.fn(), createOrder: jest.fn(),
  getOrder: jest.fn(), updateDeliveryStatus: jest.fn(),
  getPositionProtections: jest.fn(), getPositionProtection: jest.fn(), createUser: jest.fn(),
}));
jest.mock('../src/db/postgres', () => ({ withSessionLock: jest.fn(), query: jest.fn(), queryOne: jest.fn(),
  transaction: jest.fn(async (fn: (client: { query: jest.Mock }) => Promise<unknown>) => fn({ query: jest.fn() })),
}));
jest.mock('../src/services/market-data', () => ({ getQuote: jest.fn(), getCandlesticks: jest.fn(), getSecurityInfo: jest.fn(),
  getLatestPrice: jest.fn(), subscribeQuotes: jest.fn(), getBenchmarks: jest.fn(),
}));
jest.mock('../src/utils/idempotency', () => ({ acquireDistributedLock: jest.fn(), releaseDistributedLock: jest.fn() }));
jest.mock('../src/services/broker', () => ({ getBrokerAdapter: jest.fn() }));
jest.mock('../src/services/risk/engine', () => ({ checkRisk: jest.fn() }));
jest.mock('../src/services/sl-tp/engine', () => ({ slTpEngine: { createProtection: jest.fn(), poll: jest.fn(), handleOrderUpdate: jest.fn(), closePositionNow: jest.fn() } }));
jest.mock('../src/services/feishu/handler', () => ({ handleFeishuEvent: jest.fn() }));
jest.mock('../src/utils/logger', () => ({ logger: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() } }));

const secret = 'test-secret-with-at-least-32-characters';
const owner = '00000000-0000-4000-8000-000000000001';
const other = '00000000-0000-4000-8000-000000000002';
const resourceId = '00000000-0000-4000-8000-000000000003';
const adminDiscordId = '123456789012345678';
const ownerDiscordId = '223456789012345678';
const activeUser = { id: owner, discordUserId: ownerDiscordId, discordUsername: 'Trader', isActive: true, riskPreference: 'balanced' } as User;
const adminToken = jwt.sign({ userId: owner, role: 'admin' }, secret);
const token = jwt.sign({ userId: owner }, secret, { expiresIn: '1h' });
const signal = { id: 'signal', symbol: 'AAPL', market: 'us', direction: 'long', suggestedPositionPct: 5, stopLossPct: 5,
  takeProfitPct: 12, status: 'sent', expiresAt: new Date(Date.now() + 3600_000) } as Signal;
const delivery = { id: resourceId, userId: owner, signalId: signal.id, status: 'pending', orderToken: 'token' } as SignalDelivery;
const order = { id: resourceId, userId: owner, deliveryId: resourceId, broker: 'longbridge', symbol: 'AAPL', market: 'us',
  direction: 'buy', quantity: 10, referencePrice: 100, orderRole: 'entry', executionMode: 'A', version: 3, brokerOrderId: 'broker-order', status: 'submitted' } as Order;
const snapshot = { broker: 'longbridge', totalAssets: 100_000, availableCash: 50_000, positions: [], totalPositionPct: 0, fetchedAt: new Date(), source: 'live' as const };
const risk = { projectedSinglePositionPct: 5, projectedTotalPositionPct: 5, status: 'pass', blockReasons: [], warningMessages: [] } as unknown as RiskCheckResult;
const adapter = { broker: 'longbridge' as const, getAccountSnapshot: jest.fn(), getAccountSnapshotForOrder: jest.fn(),
  invalidatePositionCache: jest.fn(), executeOrder: jest.fn(), cancelOrder: jest.fn(), orderDetail: jest.fn() };
let testClock = Date.now();
let base: string;
let wsBase: string;
const clients = new Set<WebSocket>();

async function api<T = Record<string, unknown>>(path: string, body?: unknown, auth: string | null = token): Promise<{ status: number; body: T }> {
  if (path === '/trade/orders' && body && auth) {
    const preview = await api<{ previewToken?: string }>('/trade/orders/preview', body, auth);
    if (preview.status !== 200) return preview as unknown as { status: number; body: T };
    body = { ...body, previewToken: preview.body.previewToken, confirmed: true };
  }
  const response = await fetch(`${base}/api${path}`, { method: body === undefined ? 'GET' : 'POST',
    headers: { ...(auth === null ? {} : { Authorization: `Bearer ${auth}` }), 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() as T };
}

async function savePreMarketSettings(input: object) {
  return fetch(base + '/api/trade/pre-market/settings', {
    method: 'PUT', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
}

it('P03 reads and writes pre-market settings only for the authenticated user', async () => {
  expect((await api('/trade/pre-market/settings', undefined, null)).status).toBe(401);
  expect((await api('/trade/pre-market/settings')).body.enabledMarkets).toEqual(['hk', 'us']);
  const row = { enabledMarkets: ['us'], strategyPrompt: 'common', hkPrompt: '', usPrompt: 'special', updatedAt: new Date(0) };
  jest.mocked(query).mockResolvedValue([row]);
  const response = await savePreMarketSettings({ enabledMarkets: ['us'], strategyPrompt: 'common', usPrompt: 'special' });
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(query).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO pre_market_settings'),
    [owner, ['us'], 'common', undefined, 'special']);
  const saved = await response.json();
  expect(saved).toEqual({ ...row, updatedAt: row.updatedAt.toISOString() });
  expect((await api('/trade/pre-market/settings')).body).toEqual(saved);
});

it('P05 distinguishes invalid pre-market requests from corrupt or unavailable storage', async () => {
  for (const input of [{}, { enabledMarkets: ['bad'] }, { enabledMarkets: ['us', 'us'] }, { strategyPrompt: null }, { userId: other }]) {
    expect((await savePreMarketSettings(input)).status).toBe(400);
  }
  expect((await api('/trade/pre-market/report?market=bad')).status).toBe(400);
  expect((await api('/trade/pre-market/push', { requestId: 'bad' })).status).toBe(400);
  jest.mocked(query).mockResolvedValueOnce([{ enabledMarkets: ['bad'] }]).mockRejectedValue(new Error('database unavailable'));
  expect((await api('/trade/pre-market/settings')).status).toBe(503);
  expect((await savePreMarketSettings({ enabledMarkets: [] })).status).toBe(503);
  expect((await api('/trade/pre-market/report')).status).toBe(503);
  expect((await api('/trade/pre-market/push', { market: 'hk' })).status).toBe(503);
  expect(marketData.getBenchmarks).not.toHaveBeenCalled();
  expect(pushNotification).not.toHaveBeenCalled();
});

it('P06/P10 rejects opted-out manual pushes and scopes history and receipts to the current user', async () => {
  jest.mocked(db.getUserById).mockResolvedValue({ ...activeUser, notificationPreferences: { events: { pre_market: false } } });
  expect((await api('/trade/pre-market/push', {}, null)).status).toBe(401);
  expect((await api('/trade/pre-market/push', { market: 'hk' })).status).toBe(409);
  expect((await api('/trade/pre-market/history?market=bad')).status).toBe(400);
  expect(pushNotification).not.toHaveBeenCalled();
  const results = { email: { status: 'sent' }, webhook: { status: 'unknown' } };
  jest.mocked(query).mockResolvedValue([{ id: resourceId, source: 'manual', requestKey: 'manual:' + resourceId,
    payload: { title: 'report', market: 'us' }, results }]);
  const response = await api('/trade/pre-market/history?market=us&limit=2');
  expect(query).toHaveBeenCalledWith(expect.stringContaining('WHERE r.user_id = $1'), [owner, 'us', 2]);
  expect(response.body.reports).toEqual([{ id: resourceId, source: 'manual', requestId: resourceId,
    title: 'report', market: 'us', results }]);
});

it('authenticates daily review endpoints and pushes only to the resolved current user', async () => {
  expect((await api('/trade/market-review', undefined, null)).status).toBe(401);
  expect((await api('/trade/market-review/push', {}, null)).status).toBe(401);
  expect(marketData.getBenchmarks).not.toHaveBeenCalled();
  const response = await api('/trade/market-review');
  expect(response.status).toBe(200);
  expect(response.body).toMatchObject({ title: expect.stringContaining('每日市场复盘'),
    generatedAt: expect.any(String), benchmarksCount: 0, sections: expect.arrayContaining([
      expect.objectContaining({ title: '大宗商品' }), expect.objectContaining({ title: '主要汇率' }),
    ]) });
  expect(pushNotification).not.toHaveBeenCalled();
  const pushed = await api('/trade/market-review/push', { userId: other });
  expect(pushed.status).toBe(200);
  expect(pushed.body).toMatchObject({ results: { bark: { status: 'sent' } }, review: { summaryText: expect.stringContaining('美元与美债') } });
  expect(pushNotification).toHaveBeenCalledWith(expect.objectContaining({ id: owner }), expect.objectContaining({ eventType: 'daily_review' }));
  expect(marketData.getBenchmarks).toHaveBeenCalledTimes(2);
});
function message(socket: WebSocket): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    socket.once('message', data => { resolve(JSON.parse(data.toString()) as Record<string, unknown>); });
    socket.once('error', reject);
  });
}
async function connect(auth = token, mode: boolean | 'protocol' | 'raw-protocol' = false) {
  const url = mode ? `${wsBase}/ws` : `${wsBase}/ws?token=${auth}`;
  const socket = mode === 'protocol' ? new WebSocket(url, ['bearer', auth])
    : mode === 'raw-protocol' ? new WebSocket(url, auth)
    : new WebSocket(url, mode ? { headers: { Authorization: `Bearer ${auth}` } } : undefined);
  clients.add(socket);
  const ready = await message(socket);
  expect(ready.type).toBe('ready');
  return socket;
}

beforeAll(async () => {
  httpServer.listen(0, '127.0.0.1');
  await once(httpServer, 'listening');
  base = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;
  wsBase = base.replace('http:', 'ws:');
});
afterAll(async () => {
  for (const socket of clients) socket.terminate();
  await new Promise<void>(resolve => webSocketHub.close(() => resolve()));
  await new Promise<void>(resolve => httpServer.close(() => resolve()));
});
afterEach(() => { jest.restoreAllMocks(); });
beforeEach(() => {
  jest.resetAllMocks();
  jest.mocked(getLongbridgeOrderMode).mockResolvedValue('A');
  jest.spyOn(Date, 'now').mockReturnValue(testClock += 11_000);
  signal.expiresAt = new Date(testClock + 3600_000);
  jest.mocked(getQuantityRule).mockImplementation(async (_id, _broker, _symbol, market) => ({ step: market === 'hk' || market === 'a' ? 100 : 1, note: 'Test lot' }));
  jest.mocked(db.getBrokerAccount).mockImplementation(async (_id, broker) => ({ id: 'account', isActive: true, broker } as never));
  jest.mocked(axios.get).mockRejectedValue(new Error('Translation offline'));
  jest.mocked(acquireDistributedLock).mockResolvedValue(true);
  jest.mocked(releaseDistributedLock).mockResolvedValue(undefined);
  jest.mocked(db.getUserById).mockImplementation(async id => ({ ...activeUser, id }));
  jest.mocked(db.getUserByDiscordId).mockResolvedValue(activeUser);
  jest.mocked(db.getDelivery).mockResolvedValue({ ...delivery });
  jest.mocked(db.getSignal).mockResolvedValue({ ...signal });
  jest.mocked(db.getManualPositions).mockResolvedValue([]);
  jest.mocked(db.createSignal).mockResolvedValue(signal);
  jest.mocked(db.createSignalDelivery).mockResolvedValue(delivery);
  jest.mocked(db.createOrder).mockImplementation(async data => ({ ...order, ...data, brokerOrderId: undefined, status: 'pending', version: 0 }));
  jest.mocked(db.getOrder).mockResolvedValue({ ...order });
  jest.mocked(db.getPositionProtections).mockResolvedValue([]);
  jest.mocked(db.getPositionProtection).mockResolvedValue({ id: resourceId, userId: owner, status: 'active' } as PositionProtection);
  jest.mocked(query).mockResolvedValue([]);
  jest.mocked(queryOne).mockImplementation(async sql => sql.startsWith('UPDATE') ? { ...delivery, status: 'confirmed' } : null);
  mockOrderStorage();
  jest.mocked(getBrokerAdapter).mockReturnValue(adapter);
  adapter.getAccountSnapshotForOrder.mockImplementation(async () => ({ ...snapshot, broker: jest.mocked(getBrokerAdapter).mock.results.at(-1)?.value?.broker ?? 'longbridge' }));
  adapter.invalidatePositionCache.mockResolvedValue(undefined);
  adapter.executeOrder.mockResolvedValue({ success: true, mode: 'A', brokerOrderId: 'broker-order', orderStatus: 'submitted' });
  adapter.cancelOrder.mockResolvedValue({ success: true });
  adapter.orderDetail.mockResolvedValue({ orderId: 'broker-order', status: 'cancelled', filledQuantity: 0 });
  jest.mocked(checkRisk).mockResolvedValue(risk);
  jest.mocked(slTpEngine.poll).mockResolvedValue(undefined);
  jest.mocked(marketData.getLatestPrice).mockResolvedValue(100);
  jest.mocked(marketData.getBenchmarks).mockResolvedValue([]);
  jest.mocked(db.getRecentNews).mockResolvedValue([]);
  jest.mocked(pushNotification).mockResolvedValue({ bark: { status: 'sent' } });
  jest.mocked(marketData.getSecurityInfo).mockResolvedValue(null);
  jest.mocked(marketData.getQuote).mockResolvedValue({ symbol: 'AAPL.US', market: 'us', price: 105, prevClose: 100, timestamp: 1, open: 100, high: 106, low: 99, volume: 100 });
  jest.mocked(marketData.getCandlesticks).mockResolvedValue([{ timestamp: 1, open: 100, low: 99, high: 106, close: 105, volume: 100 }]);
});
afterEach(async () => {
  for (const socket of clients) {
    if (socket.readyState !== WebSocket.CLOSED) { const closed = once(socket, 'close'); socket.terminate(); await closed; }
  }
  clients.clear();
});

it('keeps health public and requires valid JWTs for every market/trade endpoint', async () => {
  expect((await api('/health', undefined, null)).status).toBe(200);
  expect((await api('/market/quote?symbol=AAPL&market=us', undefined, null)).status).toBe(401);
  expect((await api('/trade/overview', undefined, 'invalid')).status).toBe(401);
  expect((await api('/trade/overview', undefined, jwt.sign({}, secret))).status).toBe(401);
});

it.each(['1d', '1w', '1m'] as const)('returns candlesticks, MACD and chip distribution for %s', async timeframe => {
  const result = await api<Awaited<ReturnType<typeof getMarketAnalysis>>>(`/market/candlesticks?symbol=AAPL&market=us&timeframe=${timeframe}`);
  expect(result.status).toBe(200);
  expect(result.body.candlesticks).toHaveLength(1);
  expect(result.body.macd.latest).toMatchObject({ dif: 0, dea: 0, histogram: 0 });
  expect(result.body.chipDistribution.avgCost).toBeGreaterThan(0);
  expect(result.body.chipDistribution.profitRatio).toBeGreaterThanOrEqual(0);
  expect(result.body.chipDistribution.profitRatio).toBeLessThanOrEqual(1);
  expect(Array.isArray(result.body.chipDistribution.bins)).toBe(true);
  expect(marketData.getCandlesticks).toHaveBeenCalledWith('AAPL', 'us', timeframe);
});

it('validates chart queries, returns quote changes, and handles unavailable optional metadata', async () => {
  expect((await api('/market/candlesticks?symbol=AAPL&market=us&timeframe=1h')).status).toBe(400);
  expect((await api('/market/quote?market=us')).status).toBe(400);
  expect((await api('/market/quote?symbol=AAPL&market=us')).body.changePct).toBeCloseTo(5);
  jest.mocked(marketData.getSecurityInfo).mockRejectedValue(new Error('unavailable'));
  jest.mocked(marketData.getQuote).mockResolvedValue(null);
  expect((await api('/market/quote?symbol=AAPL&market=us')).status).toBe(503);
  expect((await api('/market/candlesticks?symbol=AAPL&market=us')).status).toBe(200);
});

it('returns the live account and owner-scoped recent activity', async () => {
  expect((await api('/trade/overview')).body).toMatchObject({ accountSnapshot: { source: 'live' }, signals: [], deliveries: [], orders: [], protections: [], recentNews: [] });
  expect(adapter.getAccountSnapshotForOrder).toHaveBeenCalledWith(owner);
  for (const [sql, params] of jest.mocked(query).mock.calls) {
    if (sql.includes('FROM news_items')) expect(sql).toContain('ORDER BY published_at DESC NULLS LAST, created_at DESC LIMIT $1');
    else expect(params).toEqual([owner]);
  }
  expect(db.getPositionProtections).toHaveBeenCalledWith(owner, ['pending_entry', 'active', 'triggered']);
});

it('places a direct order with a custom entry and SL/TP prices and trailing stop', async () => {
  const result = await api('/trade/orders', { symbol: 'AAPL', market: 'us', direction: 'buy', quantity: 10,
    entryPrice: 100, stopLossPrice: 95, takeProfitPrice: 120, trailingStopPct: 3 });
  expect(result.status).toBe(201);
  expect(db.createOrder).toHaveBeenCalledWith(expect.objectContaining({ quantity: 10, referencePrice: 100, limitPrice: 100 }), expect.objectContaining({ query: expect.any(Function) }));
  const protectionSignal = jest.mocked(slTpEngine.createProtection).mock.calls[0][1];
  expect(Number(protectionSignal.stopLossPct)).toBeCloseTo(5);
  expect(Number(protectionSignal.takeProfitPct)).toBeCloseTo(20);
  expect(protectionSignal.trailingStopPct).toBe(3);
  expect(adapter.executeOrder).toHaveBeenCalledTimes(1);
  expect(jest.mocked(db.createSignal).mock.calls[0][0].expiresAt!.getTime()).toBeLessThanOrEqual(Date.now());
  expect(acquireDistributedLock).toHaveBeenCalledWith(`lock:order:${owner}`, 600);
  expect(releaseDistributedLock).toHaveBeenCalledWith(`lock:order:${owner}`);
});

it.each(['longbridge', 'futu', 'binance'] as const)('accepts the %s broker on POST /trade/orders', async broker => {
  jest.mocked(getBrokerAdapter).mockReturnValue({ ...adapter, broker });
  const response = await api('/trade/orders', { broker, symbol: broker === 'binance' ? 'BTC-USD' : 'AAPL',
    market: broker === 'binance' ? 'btc' : 'us', direction: 'buy', quantity: 10 });
  expect(response.status).toBe(201);
  expect(response.body.broker).toBe(broker);
  expect(getBrokerAdapter).toHaveBeenCalledWith(broker);
});

it.each(['futu', 'binance'] as const)('reports a clear 409 when %s is disconnected', async broker => {
  jest.mocked(getBrokerAdapter).mockReturnValue({ ...adapter, broker,
    prepareOrder: jest.fn().mockRejectedValue(new TradeError(409, `${broker} is not connected`)) });
  const response = await api('/trade/orders', { broker, symbol: broker === 'binance' ? 'BTC-USD' : 'AAPL',
    market: broker === 'binance' ? 'btc' : 'us', direction: 'buy', quantity: 10 });
  expect(response.status).toBe(409);
  expect(db.createOrder).not.toHaveBeenCalled();
});

it('rejects unknown brokers instead of silently routing to the default', async () => {
  expect((await api('/trade/orders', { broker: 'unknown', symbol: 'AAPL', market: 'us', direction: 'buy', quantity: 10 })).status).toBe(400);
  expect(adapter.executeOrder).not.toHaveBeenCalled();
});

it('rounds percentage orders to board lots and blocks invalid protection values or risk', async () => {
  jest.mocked(marketData.getSecurityInfo).mockResolvedValue({ lotSize: 100 } as marketData.SecurityInfo);
  jest.mocked(marketData.getLatestPrice).mockResolvedValue(10);
  adapter.getAccountSnapshotForOrder.mockResolvedValueOnce({ ...snapshot, currency: 'HKD' });
  expect((await api('/trade/orders', { symbol: '700', market: 'hk', direction: 'buy', positionPct: 5 })).status).toBe(201);
  expect(db.createOrder).toHaveBeenCalledWith(expect.objectContaining({ quantity: 500 }), expect.objectContaining({ query: expect.any(Function) }));
  jest.mocked(marketData.getLatestPrice).mockResolvedValue(100);
  const input = { symbol: 'AAPL', market: 'us', direction: 'buy', quantity: 100 };
  expect((await api('/trade/orders', { ...input, stopLossPrice: 110 })).status).toBe(400);
  expect((await api('/trade/orders', { ...input, stopLossPct: -1 })).status).toBe(400);
  jest.mocked(checkRisk).mockResolvedValue({ ...risk, status: 'blocked' });
  expect((await api('/trade/orders', input)).status).toBe(409);
  adapter.getAccountSnapshotForOrder.mockResolvedValue({ ...snapshot, totalAssets: 0 });
  expect((await api('/trade/orders', input)).status).toBe(409);
  expect(adapter.executeOrder).toHaveBeenCalledTimes(1);
});

it('confirms and adjusts owned deliveries without changing the shared signal', async () => {
  expect((await api(`/trade/deliveries/${resourceId}/confirm`, { stopLossPct: 4 })).status).toBe(201);
  expect(slTpEngine.createProtection).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ stopLossPct: 4, takeProfitPct: 12 }));
  expect((await api(`/trade/deliveries/${resourceId}/adjust`, { positionPct: 2, entryPrice: 100 })).status).toBe(201);
  expect(db.createOrder).toHaveBeenLastCalledWith(expect.objectContaining({ quantity: 20 }), expect.objectContaining({ query: expect.any(Function) }));
  jest.mocked(db.getSignal).mockResolvedValue({ ...signal, expiresAt: new Date(0) });
  expect((await api(`/trade/deliveries/${resourceId}/confirm`, {})).status).toBe(409);
});

it('rejects duplicate confirmations, ignores pending deliveries, and enforces ownership', async () => {
  jest.mocked(queryOne).mockResolvedValueOnce(order);
  expect((await api(`/trade/deliveries/${resourceId}/confirm`, {})).status).toBe(409);
  expect(adapter.executeOrder).not.toHaveBeenCalled();
  expect((await api(`/trade/deliveries/${resourceId}/ignore`, {})).status).toBe(200);
  jest.mocked(db.getDelivery).mockResolvedValue({ ...delivery, userId: other });
  for (const action of ['ignore', 'confirm', 'adjust']) {
    expect((await api(`/trade/deliveries/${resourceId}/${action}`, { positionPct: 2 })).status).toBe(404);
  }
  jest.mocked(db.getOrder).mockResolvedValue({ ...order, userId: other });
  expect((await api(`/trade/orders/${resourceId}/cancel`, {})).status).toBe(404);
  jest.mocked(db.getPositionProtection).mockResolvedValue({ id: resourceId, userId: other } as PositionProtection);
  expect((await api(`/trade/protections/${resourceId}/close`, {})).status).toBe(404);
});

it('cancels entries using broker confirmation and delegates manual close to the OCO engine', async () => {
  expect((await api(`/trade/orders/${resourceId}/cancel`, {})).status).toBe(202);
  expect(adapter.cancelOrder).toHaveBeenCalledWith(expect.objectContaining({ id: owner }), 'broker-order', { symbol: 'AAPL', market: 'us' });
  expect(orderWrites()).toContainEqual(expect.objectContaining({ id: resourceId, status: 'cancelled' }));
  expect((await api(`/trade/protections/${resourceId}/close`, {})).status).toBe(202);
  expect(slTpEngine.closePositionNow).toHaveBeenCalledWith(resourceId);
  jest.mocked(db.getOrder).mockResolvedValue({ ...order, orderRole: 'stop_loss' });
  expect((await api(`/trade/orders/${resourceId}/cancel`, {})).status).toBe(409);
});

it('resolves owned reconciliation orders to cancelled or filled and rejects invalid states/owners', async () => {
  const evidence = { version: 3, filledQuantity: 0, evidenceRef: 'broker-receipt-42' };
  const recOrder = { ...order, status: 'reconciliation' as const, filledQuantity: 0 };
  jest.mocked(db.getOrder).mockResolvedValue(recOrder);
  jest.mocked(db.getDelivery).mockResolvedValue({ ...delivery, status: 'reconciliation' });

  const path = `/trade/orders/${resourceId}/resolve-reconciliation`;
  expect((await api(path, { resolution: 'filled' })).status).toBe(400);
  expect((await api(path, { ...evidence, version: 2, resolution: 'cancelled' })).status).toBe(409);
  expect((await api(path, { ...evidence, resolution: 'filled', filledQuantity: 1 })).status).toBe(400);
  expect(orderWrites()).toHaveLength(0);
  const cancelled = await api(`/trade/orders/${resourceId}/resolve-reconciliation`, { ...evidence, resolution: 'cancelled' });
  expect(cancelled.status).toBe(200);
  expect(cancelled.body.status).toBe('cancelled');
  expect(orderWrites()).toContainEqual(expect.objectContaining({ id: resourceId, status: 'cancelled', version: 3, filledQuantity: 0 }));
  expectDeliveryWrite(resourceId, 'order_failed');

  jest.mocked(db.getOrder).mockResolvedValue(recOrder);
  jest.mocked(db.getDelivery).mockResolvedValue({ ...delivery, status: 'reconciliation' });
  const filled = await api(`/trade/orders/${resourceId}/resolve-reconciliation`, { ...evidence, resolution: 'filled', filledQuantity: recOrder.quantity });
  expect(filled.status).toBe(200);
  expect(filled.body.status).toBe('filled');
  expect(orderWrites()).toContainEqual(expect.objectContaining({ id: resourceId, status: 'filled', filledQuantity: recOrder.quantity }));
  expectDeliveryWrite(resourceId, 'completed');

  // Invalid resolution payload -> 400
  expect((await api(`/trade/orders/${resourceId}/resolve-reconciliation`, { resolution: 'submitted' })).status).toBe(400);
  // Non-reconciliation order -> 409
  jest.mocked(db.getOrder).mockResolvedValue({ ...order, status: 'submitted' });
  expect((await api(`/trade/orders/${resourceId}/resolve-reconciliation`, { ...evidence, resolution: 'cancelled' })).status).toBe(409);
  // Foreign order -> 404
  jest.mocked(db.getOrder).mockResolvedValue({ ...recOrder, userId: other });
  expect((await api(`/trade/orders/${resourceId}/resolve-reconciliation`, { ...evidence, resolution: 'cancelled' })).status).toBe(404);
});

it('reports broker rejections and never marks accepted cancellation as final without detail', async () => {
  adapter.executeOrder.mockResolvedValue({ success: false, mode: 'A', failureType: 'insufficient_funds', failureMessage: 'no cash' });
  expect((await api('/trade/orders', { symbol: 'AAPL', market: 'us', direction: 'buy', quantity: 10 })).status).toBe(502);
  expectDeliveryWrite(resourceId, 'order_failed');
  adapter.orderDetail.mockResolvedValue({ orderId: 'broker-order', status: 'submitted', filledQuantity: 0 });
  const response = await api(`/trade/orders/${resourceId}/cancel`, {});
  expect(response.status).toBe(202);
  expect(response.body.status).toBe('submitted');
});

it('rejects missing, forged and expired WebSocket JWTs before upgrading', async () => {
  for (const auth of ['', 'forged', jwt.sign({ userId: owner }, secret, { expiresIn: -1 })]) {
    const socket = new WebSocket(`${wsBase}/ws?token=${auth}`);
    clients.add(socket);
    const response = await new Promise<number>((resolve, reject) => {
      socket.once('unexpected-response', (_req, res) => { res.resume(); socket.terminate(); resolve(res.statusCode!); });
      socket.on('error', () => { /* Expected termination of a rejected upgrade. */ });
      socket.once('open', () => reject(new Error('Unauthenticated socket opened')));
    });
    expect(response).toBe(401);
  }
});

it('authenticates WebSocket header/query JWTs and isolates private signal/order/protection events', async () => {
  const socket = await connect();
  const second = await connect(jwt.sign({ userId: other }, secret), true);
  const otherEvents: unknown[] = [];
  second.on('message', raw => { otherEvents.push(JSON.parse(raw.toString())); });
  for (const type of ['signal', 'order', 'protection', 'news'] as const) {
    const received = message(socket);
    publishTradingEvent(type, { id: type }, owner);
    expect(await received).toMatchObject({ type, userId: owner, data: { id: type } });
  }
  const received = message(second);
  publishTradingEvent('quote', { price: 123 });
  // If any owner event leaked, it would precede this public quote on the second socket.
  expect(await received).toMatchObject({ type: 'quote', data: { price: 123 } });
  expect(otherEvents).toEqual([expect.objectContaining({ type: 'quote' })]);
});

it('subscribes to real quote fanout and releases market subscriptions', async () => {
  const unsubscribe = jest.fn(async () => {});
  let tick: marketData.QuoteListener | undefined;
  jest.mocked(marketData.subscribeQuotes).mockImplementation(async (_symbols, _market, callback) => { tick = callback; return unsubscribe; });
  const socket = await connect();
  let received = message(socket);
  socket.send(JSON.stringify({ type: 'subscribe', market: 'us', symbols: ['AAPL'] }));
  expect((await received).type).toBe('subscribed');
  received = message(socket);
  tick!({ symbol: 'AAPL.US', market: 'us', price: 106, timestamp: 2, open: 100, low: 99, high: 106, volume: 200 });
  expect(await received).toMatchObject({ type: 'quote', data: { price: 106 } });
  received = message(socket);
  socket.send(JSON.stringify({ type: 'unsubscribe', market: 'us', symbols: ['AAPL'] }));
  await received;
  expect(unsubscribe).toHaveBeenCalledTimes(1);
  received = message(socket);
  socket.send('invalid-json');
  expect((await received).type).toBe('error');
});

it('coordinates with queued orders and validates short-side protection prices', async () => {
  jest.mocked(acquireDistributedLock).mockResolvedValueOnce(false);
  const input = { symbol: 'AAPL', market: 'us', direction: 'sell', quantity: 10 };
  expect((await api('/trade/orders', input)).status).toBe(409);
  expect(adapter.executeOrder).not.toHaveBeenCalled();
  expect((await api('/trade/orders', { ...input, stopLossPrice: 105, takeProfitPrice: 90 })).status).toBe(201);
  const protectionSignal = jest.mocked(slTpEngine.createProtection).mock.calls[0][1];
  expect(Number(protectionSignal.stopLossPct)).toBeCloseTo(5);
  expect(Number(protectionSignal.takeProfitPct)).toBeCloseTo(10);
});


it('issues user JWTs for active users and reports the resolved identity', async () => {
  const result = await api<{ token: string; userId: string; role: string }>('/auth/token', { discordUserId: ownerDiscordId, role: 'admin' }, null);
  expect(result.status).toBe(200);
  expect(jwt.verify(result.body.token, secret)).toMatchObject({ userId: owner, role: 'user' });
  expect((await api('/auth/me', undefined, result.body.token)).body).toEqual({ userId: owner, role: 'user' });
  expect((await api('/auth/me', undefined, null)).status).toBe(401);
  expect(queryOne).not.toHaveBeenCalled();
});

it.each(['/auth/token', '/admin/token'])('provisions the configured email admin through %s without Discord', async path => {
  const admin = { ...activeUser, email: 'neozheng2336@gmail.com', discordUserId: null, discordUsername: null };
  jest.mocked(db.upsertUserByEmail).mockResolvedValue(admin);
  jest.mocked(db.getUserById).mockResolvedValue(admin);
  const result = await api<{ token: string; role: string }>(path, { email: '  NEOZHENG2336@GMAIL.COM  ' }, null);
  expect(result.status).toBe(200);
  expect(db.upsertUserByEmail).toHaveBeenCalledWith('neozheng2336@gmail.com');
  expect(db.getUserByDiscordId).not.toHaveBeenCalled();
  expect(jwt.verify(result.body.token, secret)).toMatchObject({ userId: owner, role: 'admin' });
  expect((await api('/auth/me', undefined, result.body.token)).body).toEqual({ userId: owner, role: 'admin' });
  expect((await api('/trade/overview', undefined, result.body.token)).status).toBe(200);
});

it('issues ordinary email users user JWTs, ignoring client roles and linked Discord admin identity', async () => {
  jest.mocked(db.getUserByEmail).mockResolvedValue({ ...activeUser, email: 'trader@gmail.com', discordUserId: adminDiscordId });
  const result = await api<{ token: string }>('/auth/token', { email: ' TRADER@GMAIL.COM ', role: 'admin' }, null);
  expect(result.status).toBe(200);
  expect(db.getUserByEmail).toHaveBeenCalledWith('trader@gmail.com');
  expect(jwt.verify(result.body.token, secret)).toMatchObject({ userId: owner, role: 'user' });
  expect(db.upsertUserByEmail).not.toHaveBeenCalled();
  expect((await api('/admin/token', { email: 'trader@gmail.com' }, null)).status).toBe(403);
});

it('rejects unknown/inactive emails, ambiguous identities and invalid email addresses', async () => {
  jest.mocked(db.getUserByEmail).mockResolvedValue(null);
  expect((await api('/auth/token', { email: 'unknown@gmail.com' }, null)).status).toBe(403);
  jest.mocked(db.getUserByEmail).mockResolvedValue({ ...activeUser, isActive: false });
  expect((await api('/auth/token', { email: 'inactive@gmail.com' }, null)).status).toBe(403);
  for (const body of [{ email: '' }, { email: 'invalid' }, { email: 123 }, { email: 'trader@gmail.com', discordUserId: adminDiscordId }]) {
    expect((await api('/auth/token', body, null)).status).toBe(400);
  }
  expect(db.upsertUserByEmail).not.toHaveBeenCalled();
});

const expectedImpact = (title: string, symbols: string[]) => ({
  event: expect.stringContaining(title), direction: expect.stringMatching(/^(bullish|bearish|two_way)$/),
  directionLabel: expect.any(String), analysis: expect.any(String), symbols, sourceLabel: expect.any(String),
});

it('translates existing English news in both overview and manual refresh using the shared cache', async () => {
  const cache = new Map<string, string>();
  jest.mocked(redisClient.get).mockImplementation(async (...args: unknown[]) => cache.get(String(args[0])) ?? null);
  jest.mocked(redisClient.set).mockImplementation(async (...args: unknown[]) => {
    cache.set(String(args[0]), String(args[1])); return 'OK';
  });
  jest.mocked(axios.get).mockResolvedValue({ data: [[['苹果股价上涨', 'Apple shares rise']]] });
  const news = [{ id: 'existing', title: 'Apple shares rise', content: 'Earnings report' }, { id: 'chinese', title: '中文新闻标题' }];
  jest.mocked(query).mockImplementation(async sql => sql.includes('FROM news_items') ? news : []);
  jest.mocked(db.getRecentNews).mockResolvedValue(news as never);
  const { triggerImmediateNewsRefresh } = await import('../src/services/scheduler/news-fetcher');
  jest.mocked(triggerImmediateNewsRefresh).mockResolvedValue({ persistedCount: 0, cooldown: true, retryAfterMs: 1000 });
  for (const response of [await api('/trade/overview'), await api('/market/news/refresh', {})]) {
    expect(response.status).toBe(200);
    expect(response.body.recentNews).toEqual([
      { ...news[0], title: '苹果股价上涨', content: 'Earnings report\n\n原始标题: Apple shares rise',
        impactAnalysis: expectedImpact('苹果股价上涨', ['AAPL.US']) },
      { ...news[1], impactAnalysis: expectedImpact(news[1].title, ['SPY.US', 'QQQ.US', 'GC=F']) },
    ]);
  }
  expect(axios.get).toHaveBeenCalledTimes(1);
  expect(news[0].title).toBe('Apple shares rise');
});

it.each(['/auth/token', '/admin/token'])('provisions an active admin UUID at %s usable by the trading API', async path => {
  const admin = { ...activeUser, discordUserId: adminDiscordId };
  jest.mocked(db.getUserByDiscordId).mockResolvedValue({ ...admin, isActive: false });
  jest.mocked(queryOne).mockResolvedValue(admin);
  const result = await api<{ token: string }>(path, { discordUserId: adminDiscordId }, null);
  expect(result.status).toBe(200);
  expect(jwt.verify(result.body.token, secret)).toMatchObject({ userId: owner, role: 'admin' });
  expect(queryOne).toHaveBeenCalledWith(expect.stringContaining('ON CONFLICT (discord_user_id)'), [adminDiscordId, 'Admin']);
  expect(jest.mocked(queryOne).mock.calls[0][0]).toContain('is_active = true');
  expect((await api('/auth/me', undefined, result.body.token)).body).toEqual({ userId: owner, role: 'admin' });
  expect((await api('/trade/overview', undefined, result.body.token)).status).toBe(200);
});

it('rejects unknown/inactive users and malformed identity exchanges without provisioning', async () => {
  jest.mocked(db.getUserByDiscordId).mockResolvedValue(null);
  expect((await api('/auth/token', { discordUserId: ownerDiscordId }, null)).status).toBe(403);
  jest.mocked(db.getUserByDiscordId).mockResolvedValue({ ...activeUser, isActive: false });
  expect((await api('/auth/token', { discordUserId: ownerDiscordId }, null)).status).toBe(403);
  expect((await api('/admin/token', { discordUserId: ownerDiscordId }, null)).status).toBe(403);
  for (const body of [{}, { discordUserId: 123 }, { discordUserId: 'bad' }]) {
    expect((await api('/auth/token', body, null)).status).toBe(400);
  }
  expect(queryOne).not.toHaveBeenCalled();
  expect(db.createUser).not.toHaveBeenCalled();
});

it('resolves legacy Discord JWTs and rejects missing/inactive trading identities', async () => {
  const legacy = jwt.sign({ userId: adminDiscordId, role: 'admin' }, secret);
  expect((await api('/auth/me', undefined, legacy)).body).toEqual({ userId: owner, role: 'admin' });
  jest.mocked(db.getUserByDiscordId).mockResolvedValue(null);
  expect((await api('/trade/overview', undefined, legacy)).status).toBe(401);
  jest.mocked(db.getUserById).mockResolvedValue({ ...activeUser, isActive: false });
  expect((await api('/auth/me')).status).toBe(401);
  jest.mocked(db.getUserById).mockResolvedValue(null);
  expect((await api('/trade/overview')).status).toBe(401);
});

it('protects every legacy user resource and allows only its owner or an admin', async () => {
  const paths = [`/users/${ownerDiscordId}`, ...['signals', 'orders', 'positions'].map(kind => `/users/${owner}/${kind}`)];
  for (const path of paths) {
    expect((await api(path, undefined, null)).status).toBe(401);
    expect((await api(path)).status).toBe(200);
    expect((await api(path, undefined, jwt.sign({ userId: other }, secret))).status).toBe(404);
    expect((await api(path, undefined, jwt.sign({ userId: other, role: 'admin' }, secret))).status).toBe(200);
  }
  jest.mocked(db.getUserByDiscordId).mockResolvedValue(null);
  expect((await api('/users/999999999999999999')).status).toBe(404);
});

it('returns recent news and full order details from the overview', async () => {
  const fullOrder = { ...order, deepLink: 'longbridge://order', ocoGroupId: resourceId, executedPrice: 101, filledQuantity: 4 };
  const news = { id: 'news', title: 'Recent headline' };
  jest.mocked(query).mockImplementation(async sql => sql.includes('FROM news_items') ? [news] : sql.includes('FROM orders') ? [fullOrder] : []);
  const response = await api('/trade/overview');
  expect(response.body.orders).toEqual([fullOrder]);
  expect(response.body.recentNews).toEqual([{ ...news, impactAnalysis: expectedImpact(news.title, ['SPY.US', 'QQQ.US', 'GC=F']) }]);
});

it('requires login for research and rejects invalid windows before querying storage', async () => {
  const committee = '/market/research/committee';
  expect((await api(committee + '/performance', undefined, null)).status).toBe(401);
  expect((await api(committee, undefined, null)).status).toBe(401);
  expect((await api(committee, {}, null)).status).toBe(401);
  expect((await api(committee + '/abc/review', {}, null)).status).toBe(401);
  expect((await api(committee + '/abc/review', {})).status).toBe(400);
  expect((await api(committee, { market: 'us', symbol: 'AAPL', userId: 'other' })).status).toBe(400);
  expect((await api('/market/research', undefined, null)).status).toBe(401);
  expect((await api('/market/research/sync', {}, null)).status).toBe(401);
  expect((await api('/market/research/backtest', {}, null)).status).toBe(401);
  expect((await api('/market/research/backtest', { market: 'us', symbol: '../x' })).status).toBe(400);
  for (const query of ['asOf=-1', 'from=2026-02-30', 'to=abc', 'from=2026-02-01&to=2026-01-01']) {
    expect((await api('/market/research?' + query)).status).toBe(400);
  }
});

it('protects legacy portfolio, sentiment, simulation and dashboard routes', async () => {
  for (const path of ['/technical/indicators/us/AAPL', '/portfolio/summary', '/sentiment/suggestions',
    '/futu/orders', '/watchlist', '/dashboard/news']) {
    expect((await api(path, undefined, null)).status).toBe(401);
    expect((await api(path)).status).toBe(403);
  }
  expect((await api('/dashboard/news', undefined, adminToken)).status).toBe(200);
  expect((await api('/sentiment/suggestions/1/approve', {})).status).toBe(403);
});

it('requires admin credentials for all dashboard and protection inventory endpoints', async () => {
  for (const path of ['/admin/dashboard/stats', '/admin/dashboard/signals', '/admin/protections']) {
    expect((await api(path, undefined, null)).status).toBe(401);
    expect((await api(path)).status).toBe(403);
    expect((await api(path, undefined, adminToken)).status).toBe(200);
  }
});

it('reports all eight delivery statuses and all protection states with camelCase database results', async () => {
  const deliveries = { total: 36, pending: 1, sent: 2, confirmed: 3, ignored: 4, expired: 5, orderPlaced: 6, orderFailed: 7, completed: 8 };
  const protections = { total: 15, pendingEntry: 1, active: 2, triggered: 3, cancelled: 4, completed: 5 };
  jest.mocked(queryOne).mockImplementation(async sql => {
    if (sql.includes('FROM signal_deliveries')) return deliveries;
    if (sql.includes('FROM position_protections')) return protections;
    if (sql.includes('FROM news_items')) return { total: 10, aiProcessed: 9 };
    if (sql.includes('FROM signals')) return { avgConfidence: '88.5' };
    return null;
  });
  const result = await api('/admin/dashboard/stats', undefined, adminToken);
  expect(result.body).toMatchObject({ deliveries, protections, news: { aiProcessed: 9 }, signals: { avgConfidence: 88.5 } });
  const deliverySql = jest.mocked(queryOne).mock.calls.find(([sql]) => sql.includes('FROM signal_deliveries'))![0];
  for (const status of ['pending', 'sent', 'confirmed', 'ignored', 'expired', 'order_placed', 'order_failed', 'completed']) {
    expect(deliverySql).toContain(`status = '${status}'`);
  }
});

it('includes signal protection parameters and supports filtered admin protection inventory', async () => {
  const protectedSignal = { ...signal, stopLossPct: 5, takeProfitPct: 12, trailingStopPct: 2 };
  const protection = { id: resourceId, userId: other, status: 'active', discordUsername: 'Other' };
  jest.mocked(query).mockResolvedValueOnce([protectedSignal]).mockResolvedValueOnce([protection]);
  expect((await api('/admin/dashboard/signals', undefined, adminToken)).body).toEqual([JSON.parse(JSON.stringify(protectedSignal))]);
  expect(jest.mocked(query).mock.calls[0][0]).toContain('s.stop_loss_pct, s.take_profit_pct, s.trailing_stop_pct, s.status');
  expect((await api('/admin/protections?status=active&limit=25', undefined, adminToken)).body).toEqual([protection]);
  expect(query).toHaveBeenLastCalledWith(expect.stringContaining('WHERE p.status = $2'), [25, 'active']);
  expect((await api('/admin/protections?status=unknown', undefined, adminToken)).status).toBe(400);
  expect((await api('/admin/protections?limit=NaN', undefined, adminToken)).status).toBe(400);
});

it.each(['protocol', 'raw-protocol'] as const)('supports WebSocket %s token authentication', async mode => {
  const socket = await connect(token, mode);
  expect(socket.protocol).toBe(mode === 'protocol' ? 'bearer' : token);
  const received = message(socket);
  publishTradingEvent('order', { id: resourceId }, owner);
  expect(await received).toMatchObject({ type: 'order', userId: owner });
});

it('resolves legacy identities for protocol-authenticated WebSockets', async () => {
  const socket = await connect(jwt.sign({ userId: adminDiscordId, role: 'admin' }, secret), 'protocol');
  const received = message(socket);
  publishTradingEvent('protection', { id: resourceId }, owner);
  expect(await received).toMatchObject({ type: 'protection', userId: owner });
});

it('serves an escaped native-broker CTA without allowing arbitrary redirect schemes', async () => {
  const deepLink = 'longbridge://trade/order?symbol=AAPL&note="<test>"';
  const response = await fetch(`${base}/api/broker-link?url=${encodeURIComponent(deepLink)}`);
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  const html = await response.text();
  expect(html).toContain('前往券商下单');
  expect(html).toContain('href="longbridge://trade/order?symbol=AAPL&amp;note=&quot;&lt;test&gt;&quot;"');
  for (const url of ['javascript:alert(1)', 'https://untrusted.example', 'invalid']) {
    expect((await fetch(`${base}/api/broker-link?url=${encodeURIComponent(url)}`)).status).toBe(400);
  }
});

it('drains an in-flight WebSocket subscription before shutdown resolves', async () => {
  const server = createServer();
  const hub = attachWebSocketHub(server);
  let release!: () => void;
  let entered!: () => void;
  const subscribing = new Promise<void>(resolve => { entered = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const unsubscribe = jest.fn(async () => {});
  jest.mocked(marketData.subscribeQuotes).mockImplementation(async () => {
    entered();
    await blocked;
    return unsubscribe;
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const socket = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws?token=${token}`);
  clients.add(socket);
  try {
    await message(socket);
    socket.send(JSON.stringify({ type: 'subscribe', market: 'us', symbols: ['AAPL'] }));
    await subscribing;
    const closing = hub.shutdown();
    expect(hub.shutdown()).toBe(closing);
    let finished = false;
    void closing.then(() => { finished = true; });
    await new Promise(resolve => setImmediate(resolve));
    expect(finished).toBe(false);
    release();
    await closing;
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(server.listenerCount('upgrade')).toBe(0);
  } finally {
    release();
    socket.terminate();
    await hub.shutdown();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it('scopes signal outcomes to authenticated deliveries', async () => {
  expect((await api('/trade/signal-outcomes', undefined, null)).status).toBe(401);
  expect((await api('/trade/signal-outcomes')).status).toBe(200);
  expect(query).toHaveBeenCalledWith(expect.stringContaining('WHERE d.user_id = $1'), [owner]);
});

it('limits equity history to the signed-in owner and keeps samples when the benchmark is offline', async () => {
  expect((await api('/trade/equity-history', undefined, null)).status).toBe(401);
  const samples = [{ day: '2026-01-02', broker: 'futu', equity: 100 }];
  jest.mocked(query).mockResolvedValueOnce(samples);
  jest.mocked(marketData.getCandlesticks).mockRejectedValueOnce(new Error('offline'));
  expect((await api('/trade/equity-history')).body).toEqual({ samples, benchmark: [] });
  expect(query).toHaveBeenCalledWith(expect.stringContaining('WHERE b.user_id = $1'), [owner]);
});

it('requires authentication on journal reads, edits and model calls', async () => {
  expect((await api('/trade/journal', undefined, null)).status).toBe(401);
  expect((await api('/trade/journal/review', {}, null)).status).toBe(401);
  expect((await fetch(base + '/api/trade/journal/' + resourceId, { method: 'PUT' })).status).toBe(401);
  expect((await api('/trade/journal?period=day&date=2026-12-12')).status).toBe(200);
  expect((await api('/trade/journal?period=day&date=2026-12-12&userId=' + other)).status).toBe(400);
});

it.each(['http://localhost:3010', 'http://127.0.0.1:3010'])('allows the configured workbench origin %s at login', async origin => {
  jest.mocked(db.getUserByEmail).mockResolvedValueOnce(activeUser);
  const response = await fetch(`${base}/api/auth/token`, { method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'trader@gmail.com' }) });
  expect(response.status).toBe(200);
  expect(response.headers.get('access-control-allow-origin')).toBe(origin);
  expect(await response.json()).toMatchObject({ token: expect.any(String) });
});

it('rejects an unlisted origin before processing the login', async () => {
  const response = await fetch(`${base}/api/auth/token`, { method: 'POST',
    headers: { Origin: 'http://localhost:3012', 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'trader@gmail.com' }) });
  expect(response.status).toBe(403);
  expect(response.headers.has('access-control-allow-origin')).toBe(false);
  expect(db.getUserByEmail).not.toHaveBeenCalled();
});

it('protects daily Treasury observations and handles missing provider data', async () => {
  expect((await api('/market/treasury', undefined, null)).status).toBe(401);
  jest.mocked(axios.get).mockRejectedValue(new Error('offline'));
  expect((await api('/market/treasury')).status).toBe(503);
  const year = new Date().getUTCFullYear();
  jest.mocked(axios.get).mockResolvedValue({ data: 'Date,2 Yr,10 Yr\n01/02/' + year + ',4.12,4.01' });
  expect((await api('/market/treasury')).body).toMatchObject({ rows: [{ day: year + '-01-02', rates: { '2Y': 4.12, '10Y': 4.01 } }] });
});

it('authenticates decision history and strictly validates step comments', async () => {
  const url = '/market/decisions/technical/11111111-1111-4111-8111-111111111111/comments';
  expect((await api('/market/decisions', undefined, null)).status).toBe(401);
  expect((await api(url, {}, null)).status).toBe(401);
  const draft = { note: 'test', verdict: 'question', base: 0, fingerprint: 'a'.repeat(64), step: 'MACD' };
  for (const invalid of [{ note: ' ' }, { userId: 'other' }, { base: -1 }, { verdict: 'buy' }, { note: 'x'.repeat(1501) }]) {
    expect((await api(url, { ...draft, ...invalid })).status).toBe(400);
  }
});
