import express from 'express';
import { createServer } from 'http';
import { once } from 'events';
import { AddressInfo } from 'net';
import jwt from 'jsonwebtoken';
import routes from '../src/api/routes/index';
import { config } from '../src/config';
import { query, queryOne } from '../src/db/postgres';
import * as db from '../src/db/queries';
import { encrypt, decrypt } from '../src/utils/encryption';
import { BrokerAccount, User } from '../src/models/user';
import { Order } from '../src/models/order';
import { getLongbridgeContext, resetLongbridgeContext, testLongbridgeCredentials, LongbridgeCredentials } from '../src/services/longbridge/connection';
import { executeLongbridgeOrder, cancelLongbridgeOrder } from '../src/services/longbridge/order';
import { LongbridgeAdapter } from '../src/services/longbridge/adapter';
import { getLongbridgeSnapshot } from '../src/services/longbridge/position';
import { getLongbridgeQuoteContext, resetLongbridgeQuoteContext } from '../src/services/longbridge/quote';
import { createEntryProtection } from '../src/services/trading/lifecycle';
import { slTpEngine } from '../src/services/sl-tp/engine';
import { redisClient } from '../src/db/redis';
import { Config, QuoteContext, TradeContext } from 'longport';

jest.mock('../src/config', () => ({ config: {
  JWT_SECRET: 'test-secret-with-at-least-32-characters', LONGBRIDGE_ORDER_MODE: 'B', COLD_START_MODE: false,
  ENCRYPTION_KEY: '11'.repeat(32), ENCRYPTION_IV: '22'.repeat(16),
  LONGPORT_APP_KEY: '', LONGPORT_APP_SECRET: '', LONGPORT_ACCESS_TOKEN: '',
} }));
jest.mock('../src/db/postgres', () => ({ query: jest.fn(), queryOne: jest.fn(), transaction: jest.fn() }));
jest.mock('../src/db/redis', () => ({ redisClient: { get: jest.fn(), setEx: jest.fn(), del: jest.fn() } }));
jest.mock('../src/services/feishu/handler', () => ({ handleFeishuEvent: jest.fn() }));
jest.mock('../src/services/sl-tp/engine', () => ({ slTpEngine: {
  disconnectUserOrderUpdates: jest.fn(async () => {}), createProtection: jest.fn(),
} }));
jest.mock('../src/utils/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock('longport', () => ({
  Config: Object.assign(jest.fn(function (this: Record<string, unknown>, value) { Object.assign(this, value); }),
    { fromEnv: jest.fn(() => ({ appKey: 'env-key' })) }),
  TradeContext: { new: jest.fn() }, QuoteContext: { new: jest.fn() },
  Decimal: class { constructor(public value: string) {} }, OrderType: { LO: 1 }, OrderSide: { Buy: 1, Sell: 2 },
  TimeInForceType: { Day: 1 }, OutsideRTH: {}, SubType: { Quote: 1 }, TopicType: { Private: 0 },
}));

const owner = '00000000-0000-4000-8000-000000000001';
const other = '00000000-0000-4000-8000-000000000002';
const positionId = '00000000-0000-4000-8000-000000000003';
const credentials = { appKey: 'private-app-key-1234', appSecret: 'private-secret', accessToken: 'private-token', orderMode: 'A' as const };
// orderMode is an application policy; only SDK connection options are forwarded.
const sdkCredentials = { appKey: credentials.appKey, appSecret: credentials.appSecret, accessToken: credentials.accessToken, enablePrintQuotePackages: false };
const accounts = new Map<string, BrokerAccount>();
const user = { id: owner, isActive: true, riskPreference: 'balanced', customSingleOrderLimit: 4 } as User;
const rawContext = {
  accountBalance: jest.fn(), stockPositions: jest.fn(), submitOrder: jest.fn(), cancelOrder: jest.fn(),
  orderDetail: jest.fn(), subscribe: jest.fn(), unsubscribe: jest.fn(), setOnOrderChanged: jest.fn(),
};
const decimal = (value: number) => ({ toNumber: () => value });
const rawQuotes = {
  quote: jest.fn(async () => [{ symbol: 'AAPL.US', lastDone: decimal(25), prevClose: decimal(24), open: decimal(24),
    high: decimal(26), low: decimal(23), timestamp: new Date(), volume: 10, turnover: decimal(250) }]),
  setOnQuote: jest.fn(), subscribe: jest.fn(), unsubscribe: jest.fn(),
};
const app = express();
app.use(express.json());
app.use('/api', routes);
const server = createServer(app);
let base: string;
const originalEnv = { key: process.env.LONGPORT_APP_KEY, secret: process.env.LONGPORT_APP_SECRET, token: process.env.LONGPORT_ACCESS_TOKEN };
const token = (id = owner, role = 'user') => jwt.sign({ userId: id, role }, config.JWT_SECRET);
async function api(path: string, method = 'GET', body?: unknown, auth: string | null = token()) {
  const response = await fetch(`${base}/api/account${path}`, {
    method, headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${auth}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null, text, cacheControl: response.headers.get('cache-control') };
}
function bind(id = owner, values: LongbridgeCredentials = credentials) {
  const account = { id, userId: id, broker: 'longbridge', isActive: true, lastConnectedAt: new Date(),
    encryptedCredentials: encrypt(JSON.stringify(values)), createdAt: new Date() } as BrokerAccount;
  accounts.set(id, account);
  return account;
}

beforeAll(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await resetLongbridgeQuoteContext();
  resetLongbridgeContext();
  await new Promise<void>(resolve => server.close(() => resolve()));
  for (const [key, value] of Object.entries({ LONGPORT_APP_KEY: originalEnv.key, LONGPORT_APP_SECRET: originalEnv.secret, LONGPORT_ACCESS_TOKEN: originalEnv.token })) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});
beforeEach(async () => {
  await resetLongbridgeQuoteContext();
  resetLongbridgeContext();
  jest.clearAllMocks();
  accounts.clear();
  config.COLD_START_MODE = false;
  config.LONGBRIDGE_ORDER_MODE = 'B';
  config.LONGPORT_APP_KEY = config.LONGPORT_APP_SECRET = config.LONGPORT_ACCESS_TOKEN = '';
  delete process.env.LONGPORT_APP_KEY; delete process.env.LONGPORT_APP_SECRET; delete process.env.LONGPORT_ACCESS_TOKEN;
  rawContext.accountBalance.mockResolvedValue([{ netAssets: '1000', totalCash: '800', currency: 'USD',
    cashInfos: [{ currency: 'USD', availableCash: '800' }] }]);
  rawContext.stockPositions.mockResolvedValue({ channels: [{ positions: [{ symbol: 'AAPL.US', quantity: '10', costPrice: '20', currency: 'USD' }] }] });
  rawContext.submitOrder.mockResolvedValue({ orderId: 'broker-order' });
  rawContext.orderDetail.mockResolvedValue({ orderId: 'broker-order', status: 5, executedQuantity: '10', executedPrice: '25' });
  jest.mocked(TradeContext.new).mockResolvedValue(rawContext as unknown as TradeContext);
  jest.mocked(QuoteContext.new).mockResolvedValue(rawQuotes as unknown as QuoteContext);
  jest.mocked(redisClient.get).mockResolvedValue(null);
  jest.mocked(queryOne).mockImplementation(async (sql: string, values?: unknown[]) => {
    const id = String(values?.[0]);
    if (sql.includes('INSERT INTO broker_accounts')) {
      const account = bind(id);
      account.encryptedCredentials = String(values?.[2]);
      return account;
    }
    if (sql.includes('FROM broker_accounts ba')) return [...accounts.values()].find(item => item.isActive && !(values?.[0] as string[] | undefined)?.includes(item.id)) ?? null;
    if (sql.includes('FROM broker_accounts')) return values?.[1] === 'longbridge' && accounts.get(id)?.isActive ? accounts.get(id)! : null;
    if (sql.includes('FROM users')) return id === owner || id === other ? { ...user, id } : null;
    if (sql.includes('INSERT INTO manual_positions')) return { id: positionId, userId: id, symbol: values?.[1], market: values?.[2], quantity: values?.[3], avgCost: values?.[4] };
    if (sql.includes('DELETE FROM manual_positions')) return id === owner ? { id: positionId } : null;
    return null;
  });
  jest.mocked(query).mockImplementation(async (sql: string, values?: unknown[]) => {
    if (sql.includes('UPDATE broker_accounts')) {
      const account = accounts.get(String(values?.[0]));
      if (account) { account.isActive = false; account.encryptedCredentials = ''; }
    }
    return [];
  });
});

it('encrypts each user binding, isolates and deduplicates contexts, and only invalidates the selected user', async () => {
  bind(); bind(other, { ...credentials, appKey: 'other-key' });
  const [first, same] = await Promise.all([getLongbridgeContext(owner), getLongbridgeContext(owner)]);
  expect(first).toBe(same);
  const second = await getLongbridgeContext(other);
  expect(second).not.toBe(first);
  expect(TradeContext.new).toHaveBeenCalledTimes(2);
  expect(Config).toHaveBeenCalledWith(sdkCredentials);
  expect(Config).toHaveBeenCalledWith(expect.objectContaining({ appKey: 'other-key' }));
  resetLongbridgeContext(owner);
  expect(await getLongbridgeContext(other)).toBe(second);
  expect(await getLongbridgeContext(owner)).not.toBe(first);
  expect(accounts.get(owner)!.encryptedCredentials).not.toContain(credentials.accessToken);
});

it('uses Config.fromEnv only for unbound users and does not fall back for corrupt stored secrets', async () => {
  process.env.LONGPORT_APP_KEY = 'env-key'; process.env.LONGPORT_APP_SECRET = 'env-secret'; process.env.LONGPORT_ACCESS_TOKEN = 'env-token';
  await getLongbridgeContext(other);
  expect(Config.fromEnv).toHaveBeenCalledTimes(1);
  bind().encryptedCredentials = 'broken';
  await expect(getLongbridgeContext(owner)).rejects.toThrow();
  expect(Config.fromEnv).toHaveBeenCalledTimes(1);
});

it('does not cache failed context initialization and sanitizes SDK errors', async () => {
  bind();
  jest.mocked(TradeContext.new).mockRejectedValueOnce(new Error(credentials.accessToken));
  const failures = await Promise.allSettled([getLongbridgeContext(owner), getLongbridgeContext(owner)]);
  expect(failures).toEqual([
    { status: 'rejected', reason: new Error('Unable to connect to Longbridge') },
    { status: 'rejected', reason: new Error('Unable to connect to Longbridge') },
  ]);
  await getLongbridgeContext(owner);
  expect(TradeContext.new).toHaveBeenCalledTimes(2);
});

it('probes both trading endpoints with the supplied credentials and sanitizes failures', async () => {
  await testLongbridgeCredentials(credentials);
  expect(rawContext.accountBalance).toHaveBeenCalledWith(undefined);
  expect(rawContext.stockPositions).toHaveBeenCalledWith(undefined);
  rawContext.stockPositions.mockRejectedValueOnce(new Error(credentials.accessToken));
  await expect(testLongbridgeCredentials(credentials)).rejects.toThrow('Longbridge credential verification failed');
});

it('uses a stored account for quotes when the environment token is empty and retires deactivated credentials', async () => {
  bind();
  const first = await getLongbridgeQuoteContext();
  expect(first).toBe(rawQuotes);
  expect(Config).toHaveBeenCalledWith(sdkCredentials);
  expect(Config.fromEnv).not.toHaveBeenCalled();
  accounts.get(owner)!.isActive = false;
  expect(await getLongbridgeQuoteContext()).toBeNull();
});

it.each(['A', 'B', 'C'] as const)('honors user Mode %s over the environment mode for orders and protections', async mode => {
  bind(owner, { ...credentials, orderMode: mode });
  const order = { id: 'order', userId: owner, symbol: 'AAPL.US', market: 'us', quantity: 10, direction: 'buy', referencePrice: 25, broker: 'longbridge' } as Order;
  const result = await executeLongbridgeOrder(user, order);
  expect(result).toMatchObject({ success: true, mode });
  expect(rawContext.submitOrder).toHaveBeenCalledTimes(mode === 'A' ? 1 : 0);
  expect(await createEntryProtection(order, {} as never)).toBe(mode === 'A');
  expect(slTpEngine.createProtection).toHaveBeenCalledTimes(mode === 'A' ? 1 : 0);
});

it('uses the owning account for fresh snapshots, cancellation, detail and push subscriptions', async () => {
  bind();
  expect((await getLongbridgeSnapshot(owner, true)).totalAssets).toBe(1000);
  expect((await cancelLongbridgeOrder(user, 'broker-order')).success).toBe(true);
  const adapter = new LongbridgeAdapter();
  expect(await adapter.orderDetail('broker-order', owner)).toMatchObject({ status: 'filled' });
  await adapter.subscribeOrderUpdates(jest.fn(), owner);
  expect(Config.fromEnv).not.toHaveBeenCalled();
  expect(TradeContext.new).toHaveBeenCalledTimes(1);
});

it('keeps cold start from enabling automatic trading even with a Mode A binding', async () => {
  bind(); config.COLD_START_MODE = true;
  expect(await executeLongbridgeOrder(user, { symbol: 'AAPL', market: 'us', quantity: 1 } as Order)).toMatchObject({ mode: 'B' });
  expect(TradeContext.new).not.toHaveBeenCalled();
});

it.each([
  ['/broker', 'GET'], ['/broker/longbridge', 'GET'], ['/broker/longbridge', 'POST'], ['/broker/longbridge', 'DELETE'],
  ['/summary', 'GET'], ['/manual-positions', 'POST'], [`/manual-positions/${positionId}`, 'DELETE'],
])('guards %s %s with trading authentication', async (path, method) => {
  expect((await api(path, method, undefined, null)).status).toBe(401);
  expect((await api(path, method, undefined, token('inactive'))).status).toBe(401);
  expect(TradeContext.new).not.toHaveBeenCalled();
});

it('returns masked status for user, env and missing credentials without connecting', async () => {
  expect((await api('/broker/longbridge')).body).toEqual((await api('/broker')).body);
  expect((await api('/broker')).body).toMatchObject({ connected: false, source: 'none', maskedAppKey: null, orderMode: 'B', lastConnectedAt: null });
  config.LONGPORT_APP_KEY = 'environment-key'; config.LONGPORT_APP_SECRET = 'env-secret'; config.LONGPORT_ACCESS_TOKEN = 'env-token';
  expect((await api('/broker')).body).toMatchObject({ connected: true, source: 'env', maskedAppKey: '****-key' });
  bind();
  const result = await api('/broker');
  expect(result.body).toMatchObject({ connected: true, source: 'user', maskedAppKey: '****1234', orderMode: 'A' });
  expect(result.cacheControl).toBe('no-store');
  for (const secret of Object.values(credentials).slice(0, 3)) expect(result.text).not.toContain(secret);
  expect(TradeContext.new).not.toHaveBeenCalled();
  bind(owner, { ...credentials, appKey: 'abc' });
  expect((await api('/broker')).body.maskedAppKey).toBe('****');
});

it('verifies and values login before encrypted save, clears caches, and returns live data without secrets', async () => {
  bind(); await getLongbridgeContext(owner);
  const result = await api('/broker/longbridge', 'POST', { ...credentials, accessToken: 'replacement-token' });
  expect(result.status).toBe(200);
  expect(result.body.brokerStatus).toMatchObject({ connected: true, source: 'user', orderMode: 'A' });
  expect(result.body.accountSnapshot).toMatchObject({ totalAssets: 1000, availableCash: 800, source: 'live', totalPositionPct: 25 });
  expect(JSON.parse(decrypt(accounts.get(owner)!.encryptedCredentials))).toEqual({ ...credentials, accessToken: 'replacement-token' });
  const saveIndex = jest.mocked(queryOne).mock.calls.findIndex(([sql]) => sql.includes('INSERT INTO broker_accounts'));
  expect(rawContext.accountBalance.mock.invocationCallOrder[0]).toBeLessThan(jest.mocked(queryOne).mock.invocationCallOrder[saveIndex]);
  expect(rawContext.stockPositions.mock.invocationCallOrder[0]).toBeLessThan(jest.mocked(queryOne).mock.invocationCallOrder[saveIndex]);
  expect(redisClient.del).toHaveBeenCalledWith(`position:cache:${owner}:longbridge`);
  expect(slTpEngine.disconnectUserOrderUpdates).toHaveBeenCalledWith(owner);
  await getLongbridgeContext(owner);
  expect(TradeContext.new).toHaveBeenCalledTimes(3);
  for (const secret of [credentials.appKey, credentials.appSecret, 'replacement-token', accounts.get(owner)!.encryptedCredentials]) expect(result.text).not.toContain(secret);
});

it.each(['balance', 'positions', 'valuation'] as const)('preserves an existing binding when %s verification fails', async failure => {
  const encrypted = bind().encryptedCredentials;
  if (failure === 'balance') rawContext.accountBalance.mockRejectedValueOnce(new Error(credentials.accessToken));
  if (failure === 'positions') rawContext.stockPositions.mockRejectedValueOnce(new Error(credentials.accessToken));
  if (failure === 'valuation') rawQuotes.quote.mockResolvedValueOnce([]);
  const result = await api('/broker/longbridge', 'POST', credentials);
  expect(result.status).toBe(502);
  expect(result.text).not.toContain(credentials.accessToken);
  expect(accounts.get(owner)!.encryptedCredentials).toBe(encrypted);
  expect(jest.mocked(queryOne).mock.calls.some(([sql]) => sql.includes('INSERT INTO broker_accounts'))).toBe(false);
  expect(redisClient.del).not.toHaveBeenCalled();
});

it.each([
  {}, { ...credentials, orderMode: 'D' }, { ...credentials, appKey: ' ' },
  { ...credentials, userId: other }, { ...credentials, accessToken: 123 },
])('rejects malformed login input without live calls or persistence', async body => {
  expect((await api('/broker/longbridge', 'POST', body)).status).toBe(400);
  expect(TradeContext.new).not.toHaveBeenCalled();
});

it('deactivates only the authenticated binding, wipes persisted secrets, and invalidates its context', async () => {
  bind(); bind(other);
  await getLongbridgeContext(owner);
  expect((await api('/broker/longbridge', 'DELETE')).body.brokerStatus).toMatchObject({ connected: false, source: 'none' });
  expect(accounts.get(owner)).toMatchObject({ isActive: false, encryptedCredentials: '' });
  expect(accounts.get(other)!.isActive).toBe(true);
  await expect((await getLongbridgeContext(owner)).accountBalance()).rejects.toThrow('not configured');
  expect(redisClient.del).toHaveBeenCalledWith(`position:cache:${owner}:longbridge`);
  expect((await api('/broker/longbridge', 'DELETE')).status).toBe(200);
});

it('returns a forced live summary scoped to the authenticated user even for admins', async () => {
  bind();
  const result = await api('/summary', 'GET', undefined, token(owner, 'admin'));
  expect(result.status).toBe(200);
  expect(result.body).toMatchObject({ accountSnapshot: { totalAssets: 1000, source: 'live' }, manualPositions: [],
    brokerStatus: { source: 'user' }, riskLimits: { singlePositionLimit: 20, totalPositionLimit: 80, singleOrderLimit: 4 },
    aggregatedAccount: { baseCurrency: 'USD', totalNetAssets: 1000, totalAvailableCash: 800, totalPositionPct: 25,
      totalUnrealizedPnl: 50, connectedCount: 1, accounts: { futu: null, binance: null } } });
  expect(result.body.aggregatedAccount.accounts.longbridge).toEqual(result.body.accountSnapshot);
  expect(result.body.accountSnapshot.cashByCurrency).toEqual([{ currency: 'USD', availableCash: 800 }]);
  for (const key of ['accountSnapshot', 'manualPositions', 'brokerStatus', 'futuStatus', 'binanceStatus', 'binanceSnapshot', 'riskLimits']) {
    expect(result.body).toHaveProperty(key);
  }
  expect(rawContext.accountBalance).toHaveBeenCalledTimes(1);
  expect(redisClient.get).not.toHaveBeenCalled();
  expect(query).toHaveBeenCalledWith(expect.stringContaining('FROM manual_positions WHERE user_id = $1'), [owner]);
  expect(result.text).not.toContain(credentials.accessToken);
});

it('upserts canonical manual positions, accepts fractional quantities, and restricts deletion to the owner', async () => {
  const result = await api('/manual-positions', 'POST', { symbol: 'aapl', market: 'us', quantity: 1.5, avgCost: 0 });
  expect(result.status).toBe(201);
  expect(result.body).toMatchObject({ userId: owner, symbol: 'AAPL.US', quantity: 1.5, avgCost: 0 });
  expect(queryOne).toHaveBeenCalledWith(expect.stringContaining('ON CONFLICT (user_id, symbol, market)'), [owner, 'AAPL.US', 'us', 1.5, 0]);
  expect((await api(`/manual-positions/${positionId}`, 'DELETE', undefined, token(other, 'admin'))).status).toBe(404);
  expect(queryOne).toHaveBeenLastCalledWith(expect.stringContaining('WHERE user_id = $1 AND id = $2'), [other, positionId]);
  expect((await api(`/manual-positions/${positionId}`, 'DELETE')).status).toBe(204);
  expect((await api('/manual-positions/not-a-uuid', 'DELETE')).status).toBe(400);
});

it.each([
  { symbol: 'AAPL', market: 'hk', quantity: 1 }, { symbol: 'AAPL', market: 'us', quantity: 0 },
  { symbol: 'AAPL', market: 'us', quantity: 1, avgCost: -1 }, { symbol: 'AAPL', market: 'us', quantity: 1, userId: other },
])('validates manual position input', async body => {
  expect((await api('/manual-positions', 'POST', body)).status).toBe(400);
});

it('reactivates a binding with an atomic upsert and records the verified connection time', async () => {
  await db.upsertBrokerAccount(owner, 'longbridge', encrypt(JSON.stringify(credentials)));
  expect(queryOne).toHaveBeenCalledWith(expect.stringMatching(/ON CONFLICT \(user_id, broker\)[\s\S]*is_active = true, last_connected_at = NOW\(\)/), [owner, 'longbridge', expect.any(String)]);
});

it('prefers complete environment quote credentials and selects stored fallback from active users only', async () => {
  bind();
  config.LONGPORT_APP_KEY = 'environment-key'; config.LONGPORT_APP_SECRET = 'environment-secret'; config.LONGPORT_ACCESS_TOKEN = 'environment-token';
  await getLongbridgeQuoteContext();
  expect(Config.fromEnv).toHaveBeenCalledTimes(1);
  config.LONGPORT_ACCESS_TOKEN = '';
  await getLongbridgeQuoteContext();
  expect(queryOne).toHaveBeenCalledWith(expect.stringMatching(/ba.is_active = true AND u.is_active = true/), [[]]);
  expect(Config).toHaveBeenCalledWith(sdkCredentials);
});

it('isolates unavailable summary data and sanitizes database failures', async () => {
  bind();
  rawContext.accountBalance.mockRejectedValueOnce(new Error(credentials.accessToken));
  let result = await api('/summary');
  expect(result.status).toBe(200);
  expect(result.body).toMatchObject({ accountSnapshot: { broker: 'longbridge', totalAssets: 0, positions: [] },
    aggregatedAccount: { connectedCount: 0, totalNetAssets: 0, accounts: { longbridge: null, futu: null, binance: null } } });
  expect(result.text).not.toContain(credentials.accessToken);
  jest.mocked(queryOne).mockRejectedValueOnce(new Error(credentials.appSecret));
  result = await api('/broker');
  expect(result.status).toBe(401); // Active-user authentication fails closed when the database is unavailable.
  expect(result.text).not.toContain(credentials.appSecret);
});

it('rejects unsupported summary base currencies before making broker calls', async () => {
  bind();
  expect((await api('/summary?baseCurrency=EUR')).status).toBe(400);
  expect(rawContext.accountBalance).not.toHaveBeenCalled();
});

it('reports stored OAuth bindings without exposing tokens or probing the SDK', async () => {
  const account = bind();
  account.encryptedCredentials = encrypt(JSON.stringify({ authType: 'oauth_mcp', region: 'cn', mcpUrl: 'https://mcp.longbridge.cn',
    clientId: 'public-client', accessToken: 'oauth-private-token', refreshToken: 'oauth-refresh-token', expiresAt: Date.now() + 3600000, orderMode: 'B' }));
  const result = await api('/broker/longbridge');
  expect(result.status).toBe(200);
  expect(result.body).toMatchObject({ connected: true, authType: 'oauth_mcp', region: 'cn', oauthNeedsReauth: false, maskedAppKey: null });
  expect(result.text).not.toMatch(/oauth-private-token|oauth-refresh-token|public-client/);
  expect(TradeContext.new).not.toHaveBeenCalled();
  expect(await getLongbridgeQuoteContext()).toBeNull();
  expect(QuoteContext.new).not.toHaveBeenCalled();
});

it('keeps shared SDK quote fallback available when another user most recently connected with OAuth', async () => {
  const latest = bind();
  latest.encryptedCredentials = encrypt(JSON.stringify({ authType: 'oauth_mcp', region: 'global', mcpUrl: 'https://mcp.longbridge.com',
    clientId: 'client', accessToken: 'oauth-token', expiresAt: Date.now() + 3600000, orderMode: 'B' }));
  bind(other);
  expect(await getLongbridgeQuoteContext()).not.toBeNull();
  expect(Config).toHaveBeenCalledWith(sdkCredentials);
});
