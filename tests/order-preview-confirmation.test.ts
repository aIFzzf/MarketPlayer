import { mockOrderStorage, orderWrites } from './fixtures/order-storage';
jest.mock('../src/services/trading/preview-store', () => jest.requireActual('./fixtures/preview-store'));
import express from 'express';
import { Server } from 'http';
import { AddressInfo } from 'net';
import jwt from 'jsonwebtoken';
import tradeRoutes from '../src/api/routes/trade';
import * as db from '../src/db/queries';
import { queryOne } from '../src/db/postgres';
import { getSecurityInfo } from '../src/services/market-data';
import { BinanceMcpClient } from '../src/services/binance/mcp-client';
import { decrypt } from '../src/utils/encryption';
import { getBrokerAdapter } from '../src/services/broker';
import { getQuantityRule, normalizeQuantity } from '../src/services/trading/quantity';
import { previewOrder, consumeOrderPreview, PREVIEW_TTL_MS, ORDER_DEBOUNCE_MS } from '../src/services/trading/order-preview';
import { placeDirectOrder } from '../src/services/trading/orders';
import { DirectOrderInput } from '../src/services/trading/validation';
import { getLongbridgeCredentials, getLongbridgeContext } from '../src/services/longbridge/connection';
import { executeLongbridgeOrder } from '../src/services/longbridge/order';
import { invalidateLongbridgeCache, getLongbridgeSnapshot } from '../src/services/longbridge/position';
import { FutuAdapter } from '../src/services/futu/adapter';
import { FutuMcpClient } from '../src/services/futu/mcp-client';
import { BinanceAdapter } from '../src/services/binance/adapter';
import { Order } from '../src/models/order';
import { BrokerAdapter } from '../src/services/broker/types';
import { McpExecutionConfirmation } from '../src/services/broker/order-confirmation';
import { LongbridgeMcpClient } from '../src/services/longbridge/mcp-client';
import { User, BrokerAccount } from '../src/models/user';
import { AccountSnapshot } from '../src/models/position';
import { acquireDistributedLock } from '../src/utils/idempotency';

jest.mock('../src/services/binance/mcp-client');
jest.mock('../src/utils/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock('../src/services/futu/oauth', () => ({ ...jest.requireActual('../src/services/futu/oauth'), ensureFutuOAuth: jest.fn(async (_user, credentials) => credentials) }));
jest.mock('../src/services/longbridge/position', () => ({ invalidateLongbridgeCache: jest.fn(async () => {}), getLongbridgeSnapshot: jest.fn() }));
jest.mock('../src/utils/encryption', () => ({ decrypt: jest.fn(), encrypt: jest.fn() }));
jest.mock('../src/services/binance/oauth', () => ({ ...jest.requireActual('../src/services/binance/oauth'), ensureBinanceOAuth: jest.fn(async (_user, credentials) => credentials) }));
jest.mock('../src/config', () => ({ config: { JWT_SECRET: 'preview-test-secret', COLD_START_MODE: false } }));
jest.mock('../src/db/queries');
jest.mock('../src/db/postgres', () => ({ withSessionLock: jest.fn(), queryOne: jest.fn(), query: jest.fn(), transaction: jest.fn() }));
jest.mock('../src/services/broker', () => ({ getBrokerAdapter: jest.fn() }));
jest.mock('../src/services/market-data', () => ({ getLatestPrice: jest.fn(async () => 100), getSecurityInfo: jest.fn() }));
jest.mock('../src/services/trading/quantity', () => ({ ...jest.requireActual('../src/services/trading/quantity'), getQuantityRule: jest.fn() }));
jest.mock('../src/services/longbridge/connection', () => ({ getLongbridgeCredentials: jest.fn(), getLongbridgeContext: jest.fn(), getLongbridgeOrderMode: jest.fn(async () => 'B') }));
jest.mock('../src/services/longbridge/oauth', () => ({ ...jest.requireActual('../src/services/longbridge/oauth'), ensureLongbridgeOAuth: jest.fn(async (_user, credentials) => credentials) }));
jest.mock('../src/services/longbridge/mcp-client');
jest.mock('../src/utils/idempotency', () => ({ acquireDistributedLock: jest.fn(), releaseDistributedLock: jest.fn(async () => {}) }));
jest.mock('../src/services/notification/events', () => ({ publishTradingEvent: jest.fn() }));
jest.mock('../src/services/sl-tp/engine', () => ({ slTpEngine: { createProtection: jest.fn(), poll: jest.fn() } }));

const owner = '00000000-0000-4000-8000-000000000001';
const other = '00000000-0000-4000-8000-000000000002';
const input: DirectOrderInput = { symbol: 'AAPL', market: 'us', direction: 'buy', quantity: 10, entryPrice: 100 };
let user: User;
let snapshot: AccountSnapshot;
const adapter = { broker: 'longbridge' as const, getAccountSnapshotForOrder: jest.fn(), executeOrder: jest.fn(),
  invalidatePositionCache: jest.fn(async () => {}) };
let clock = Date.now();
let server: Server;
let base: string;

beforeAll(async () => {
  const app = express(); app.use(express.json()); app.use('/api', tradeRoutes);
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/trade/orders`;
});
afterAll(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });
beforeEach(() => {
  jest.clearAllMocks();
  clock += PREVIEW_TTL_MS * 2;
  jest.spyOn(Date, 'now').mockImplementation(() => clock);
  user = { id: owner, isActive: true, riskPreference: 'balanced', riskAgreementSigned: true } as User;
  snapshot = { broker: 'longbridge', totalAssets: 100000, availableCash: 100000, positions: [], totalPositionPct: 0,
    fetchedAt: new Date(clock), source: 'live' };
  jest.mocked(db.getUserById).mockImplementation(async id => ({ ...user, id }));
  jest.mocked(db.getManualPositions).mockResolvedValue([]);
  jest.mocked(db.getBrokerAccount).mockImplementation(async (userId, broker) => ({ id: 'account', userId, broker, isActive: true } as BrokerAccount));
  jest.mocked(getBrokerAdapter).mockReturnValue(adapter as unknown as ReturnType<typeof getBrokerAdapter>);
  adapter.getAccountSnapshotForOrder.mockImplementation(async () => snapshot);
  adapter.executeOrder.mockResolvedValue({ success: true, mode: 'A', brokerOrderId: 'broker-id', orderStatus: 'submitted' });
  jest.mocked(getQuantityRule).mockImplementation(async (_user, _broker, _symbol, market) => ({ step: market === 'a' ? 100 : market === 'btc' ? 0.00001 : 1, note: 'Market lot rule' }));
  jest.mocked(getLongbridgeCredentials).mockResolvedValue(null);
  jest.mocked(queryOne).mockImplementation(async sql => sql.startsWith('UPDATE signal_deliveries') ? { id: 'delivery', userId: owner, status: 'confirmed' } : null);
  jest.mocked(db.createSignal).mockResolvedValue({ id: 'signal' } as never);
  jest.mocked(db.createSignalDelivery).mockResolvedValue({ id: 'delivery', userId: owner, orderToken: 'token', status: 'pending' } as never);
  jest.mocked(db.createOrder).mockImplementation(async order => ({ ...order, id: 'order', status: 'pending', retryCount: 0 } as never));
  jest.mocked(acquireDistributedLock).mockResolvedValue(true);
  mockOrderStorage();
});
afterEach(() => { jest.restoreAllMocks(); });
async function api(suffix: string, body: unknown, identity: string | null = owner) {
  const response = await fetch(base + suffix, { method: 'POST', headers: { 'Content-Type': 'application/json',
    ...(identity ? { Authorization: `Bearer ${jwt.sign({ userId: identity, role: 'user' }, 'preview-test-secret')}` } : {}) }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() as { previewToken: string }, cache: response.headers.get('cache-control') };
}
async function confirmed(terms = input) {
  const preview = await previewOrder(owner, terms);
  return { ...terms, previewToken: preview.previewToken, confirmed: true };
}

it.each([
  [255, 100, 200], [101, 100, 100], [10.9, 1, 10], [0.123456789, 0.00001, 0.12345],
  [0.3, 0.1, 0.3], [0.000000039, 1e-8, 0.00000003], [0.0003, 0.0001, 0.0003],
])('normalizes %s downward to step %s without floating point lot loss', (quantity, step, expected) => {
  const result = normalizeQuantity(quantity, { step, note: 'lot' });
  expect(result.normalizedQuantity).toBe(expected);
  expect(result.adjustmentWarnings.length).toBe(quantity === expected ? 0 : 1);
});
it.each([0, -1, NaN, Infinity, 0.000001])('rejects invalid/below-minimum quantity %s', quantity => {
  expect(() => normalizeQuantity(quantity, { step: 1, note: 'lot' })).toThrow();
});
it('rejects quantities above exchange limits', () => {
  expect(() => normalizeQuantity(11, { step: 1, maximum: 10, note: 'lot' })).toThrow();
});
it('previews adjusted A-share quantities and never writes orders or executes a broker tool', async () => {
  snapshot.currency = 'CNY';
  const result = await previewOrder(owner, { ...input, symbol: '600519', market: 'a', quantity: 255 });
  expect(result).toMatchObject({ requestedQuantity: 255, normalizedQuantity: 200, estimatedNotional: 20000, orderType: 'LO' });
  expect(result.adjustmentWarnings).toHaveLength(1);
  expect(Object.keys(result.riskCheck.gates)).toHaveLength(5);
  expect(Date.parse(result.expiresAt)).toBe(clock + PREVIEW_TTL_MS);
  expect(adapter.executeOrder).not.toHaveBeenCalled();
  expect(db.createOrder).not.toHaveBeenCalled();
});
it('freezes the preview price and normalized quantity for percentage and decimal orders', async () => {
  const terms: DirectOrderInput = { symbol: 'BTC-USD', market: 'btc', direction: 'buy', broker: 'binance', positionPct: 0.1234567, price: 100 };
  snapshot.broker = 'binance';
  jest.mocked(getBrokerAdapter).mockReturnValue({ ...adapter, broker: 'binance' } as never);
  const preview = await previewOrder(owner, terms);
  snapshot.totalAssets = 200000;
  await placeDirectOrder(owner, { ...terms, confirmed: true, previewToken: preview.previewToken });
  expect(adapter.executeOrder).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ quantity: preview.normalizedQuantity, referencePrice: 100, limitPrice: 100 }),
    expect.objectContaining({ confirmed: true, preview: expect.objectContaining({ previewToken: preview.previewToken }) }));
});
it('requests official OAuth MCP confirmation_code with no execute argument', async () => {
  jest.mocked(getLongbridgeCredentials).mockResolvedValue({ authType: 'oauth_mcp', accessToken: 'secret', mcpUrl: 'https://mcp.longbridge.com' } as never);
  jest.mocked(LongbridgeMcpClient.prototype.callTool).mockResolvedValue({ confirmation_code: 'official-code' });
  expect((await previewOrder(owner, input)).confirmationCode).toBe('official-code');
  expect(LongbridgeMcpClient.prototype.callTool).toHaveBeenCalledTimes(1);
  const [name, args] = jest.mocked(LongbridgeMcpClient.prototype.callTool).mock.calls[0];
  expect(name).toBe('submit_order');
  expect(args).toMatchObject({ symbol: 'AAPL.US', submitted_quantity: '10', submitted_price: '100' });
  expect(args).not.toHaveProperty('execute');
  expect(adapter.executeOrder).not.toHaveBeenCalled();
});
it('fails closed if official preview lacks a confirmation code', async () => {
  jest.mocked(getLongbridgeCredentials).mockResolvedValue({ authType: 'oauth_mcp' } as never);
  jest.mocked(LongbridgeMcpClient.prototype.callTool).mockResolvedValue({ order_id: 'unexpected' });
  await expect(previewOrder(owner, input)).rejects.toMatchObject({ status: 502 });
  expect(adapter.executeOrder).not.toHaveBeenCalled();
});
it.each(['singlePosition', 'totalPosition', 'dailyLoss', 'duplicateOrder', 'brokerConnection'] as const)('blocks the %s risk gate and prevents submission', async gate => {
  if (gate === 'singlePosition') user.customSinglePositionLimit = 0.5;
  if (gate === 'totalPosition') user.customTotalPositionLimit = 0.5;
  if (gate === 'dailyLoss') { user.maxDailyLossPct = 3; snapshot.dailyLossPct = 3; }
  if (gate === 'duplicateOrder') jest.mocked(queryOne).mockResolvedValue({ id: 'recent' });
  if (gate === 'brokerConnection') jest.mocked(db.getBrokerAccount).mockResolvedValue(null);
  const result = await previewOrder(owner, input);
  expect(result.riskCheck.gates[gate].passed).toBe(false);
  await expect(placeDirectOrder(owner, { ...input, previewToken: result.previewToken, confirmed: true, overrideWarning: true })).rejects.toMatchObject({ status: 409 });
  expect(adapter.executeOrder).not.toHaveBeenCalled();
});
it('fails closed when daily loss is configured but unavailable or account data is cached', async () => {
  user.maxDailyLossPct = 3;
  snapshot.source = 'cache';
  const result = await previewOrder(owner, input);
  expect(result.riskCheck.gates.dailyLoss.passed).toBe(false);
  expect(result.riskCheck.gates.brokerConnection.passed).toBe(false);
});
it('requires both a preview and explicit confirmation', async () => {
  await expect(placeDirectOrder(owner, input)).rejects.toMatchObject({ status: 409 });
  const preview = await previewOrder(owner, input);
  await expect(placeDirectOrder(owner, { ...input, previewToken: preview.previewToken })).rejects.toMatchObject({ status: 409 });
  await expect(placeDirectOrder(owner, { ...input, confirmed: true })).rejects.toMatchObject({ status: 409 });
  expect(adapter.executeOrder).not.toHaveBeenCalled();
});
it.each([{ quantity: 11 }, { symbol: 'MSFT' }, { market: 'hk' }, { direction: 'sell' }, { entryPrice: 101 },
  { broker: 'futu' }, { stopLossPct: 5 }, { takeProfitPct: 5 }, { positionPct: 5 }, { overrideWarning: true }])('binds the token to exact order parameters %j', async patch => {
  const terms = await confirmed();
  await expect(placeDirectOrder(owner, { ...terms, ...patch } as DirectOrderInput)).rejects.toMatchObject({ status: 409 });
  expect(adapter.executeOrder).not.toHaveBeenCalled();
});
it('rejects forged, expired, reused and cross-user tokens', async () => {
  const terms = await confirmed();
  await expect(consumeOrderPreview(other, terms)).rejects.toThrow();
  await expect(consumeOrderPreview(owner, { ...terms, previewToken: 'forged' })).rejects.toThrow();
  clock += PREVIEW_TTL_MS;
  await expect(consumeOrderPreview(owner, terms)).rejects.toThrow();
  const fresh = await confirmed();
  await placeDirectOrder(owner, fresh);
  await expect(placeDirectOrder(owner, fresh)).rejects.toMatchObject({ status: 409 });
  expect(adapter.executeOrder).toHaveBeenCalledTimes(1);
});
it('rechecks live risk and connection after confirmation and never bypasses a changed limit', async () => {
  const terms = await confirmed();
  user.customSinglePositionLimit = 0.1;
  await expect(placeDirectOrder(owner, terms)).rejects.toMatchObject({ status: 409 });
  expect(adapter.executeOrder).not.toHaveBeenCalled();
});
it('rejects changed lot rules and a preview expiring during the live check', async () => {
  const terms = await confirmed();
  jest.mocked(getQuantityRule).mockResolvedValueOnce({ step: 3, note: 'new lot' });
  await expect(placeDirectOrder(owner, terms)).rejects.toMatchObject({ status: 409 });
  const fresh = await confirmed();
  adapter.getAccountSnapshotForOrder.mockImplementationOnce(async () => { clock += PREVIEW_TTL_MS; return snapshot; });
  await expect(placeDirectOrder(owner, fresh)).rejects.toMatchObject({ status: 409 });
  expect(adapter.executeOrder).not.toHaveBeenCalled();
});
it('debounces independent previews and ambiguous failures until the window elapses', async () => {
  const a = await confirmed(); const b = await confirmed();
  adapter.executeOrder.mockResolvedValueOnce({ success: false, failureType: 'system_error' });
  await expect(placeDirectOrder(owner, a)).rejects.toMatchObject({ status: 409, details: { status: 'reconciliation' } });
  await expect(placeDirectOrder(owner, b)).rejects.toMatchObject({ status: 409 });
  expect(adapter.executeOrder).toHaveBeenCalledTimes(1);
  clock += ORDER_DEBOUNCE_MS;
  jest.mocked(queryOne).mockResolvedValueOnce({ id: 'unresolved' });
  expect((await previewOrder(owner, input)).riskCheck.gates.duplicateOrder.passed).toBe(false);
  expect(queryOne).toHaveBeenLastCalledWith(expect.stringContaining("'pending', 'reconciliation'"), expect.anything());
  // After broker reconciliation clears the persisted hold a new confirmation is allowed.
  await placeDirectOrder(owner, await confirmed());
  expect(adapter.executeOrder).toHaveBeenCalledTimes(2);
});
it('exposes an authenticated, non-cached preview API followed by one explicit order submission', async () => {
  expect((await api('/preview', input, null)).status).toBe(401);
  expect((await api('', input)).status).toBe(409);
  const preview = await api('/preview', input);
  expect(preview.status).toBe(200); expect(preview.cache).toBe('no-store');
  expect(adapter.executeOrder).not.toHaveBeenCalled();
  expect((await api('', { ...input, confirmed: true, previewToken: preview.body.previewToken }, other)).status).toBe(409);
  const submitted = await api('', { ...input, confirmed: true, previewToken: preview.body.previewToken });
  expect(submitted.status).toBe(201);
  expect((await api('', { ...input, confirmed: true, previewToken: preview.body.previewToken })).status).toBe(409);
  expect(adapter.executeOrder).toHaveBeenCalledTimes(1);
});
it('rejects invalid inputs and inactive users at the preview API', async () => {
  expect((await api('/preview', { ...input, quantity: 0 })).status).toBe(400);
  expect((await api('/preview', { ...input, orderType: 'MO' })).status).toBe(400);
  user.isActive = false;
  expect((await api('/preview', input)).status).toBe(401);
});

const actualQuantityRule = jest.requireActual<typeof import('../src/services/trading/quantity')>('../src/services/trading/quantity').getQuantityRule;
it('uses fixed A-share and whole-share US rules, and actual HK board lots', async () => {
  expect((await actualQuantityRule(owner, 'longbridge', '600519.SH', 'a')).step).toBe(100);
  expect((await actualQuantityRule(owner, 'futu', 'AAPL.US', 'us')).step).toBe(1);
  jest.mocked(getSecurityInfo).mockResolvedValue({ lotSize: 500 } as never);
  expect((await actualQuantityRule(owner, 'longbridge', '700.HK', 'hk')).step).toBe(500);
  expect(normalizeQuantity(999, await actualQuantityRule(owner, 'futu', '700.HK', 'hk')).normalizedQuantity).toBe(500);
});
it('fails closed when HK board-lot metadata is unavailable for unknown HK symbols', async () => {
  jest.mocked(getSecurityInfo).mockResolvedValue(null);
  await expect(actualQuantityRule(owner, 'longbridge', '9999.HK', 'hk')).rejects.toMatchObject({
    status: 409,
    message: expect.stringContaining('HK board lot unavailable'),
  });
});
it('falls back to known HK board-lot sizes when live metadata is unavailable', async () => {
  jest.mocked(getSecurityInfo).mockResolvedValue(null);
  expect(await actualQuantityRule(owner, 'futu', '3968.HK', 'hk')).toMatchObject({ step: 500, note: 'HK board lot: 500 shares' });
  expect(await actualQuantityRule(owner, 'longbridge', '0700.HK', 'hk')).toMatchObject({ step: 100, note: 'HK board lot: 100 shares' });
  expect(normalizeQuantity(1200, await actualQuantityRule(owner, 'futu', '3968.HK', 'hk')).normalizedQuantity).toBe(1000);
});
it('loads Binance decimal precision and quantity bounds from the exchange LOT_SIZE filter', async () => {
  jest.mocked(decrypt).mockReturnValue(JSON.stringify({ authType: 'oauth_mcp', mcpUrl: 'https://binance.example/mcp',
    clientId: 'client', accessToken: 'token', expiresAt: clock + 3600000 }));
  jest.mocked(BinanceMcpClient.prototype.listTools).mockResolvedValue([{ name: 'binance_spot_exchange_info' }]);
  jest.mocked(BinanceMcpClient.prototype.callTool).mockResolvedValue({ symbols: [{ symbol: 'BTCUSDT', status: 'TRADING',
    filters: [{ filterType: 'LOT_SIZE', stepSize: '0.00001000', minQty: '0.00001000', maxQty: '1000.00000000' }] }] });
  const rule = await actualQuantityRule(owner, 'binance', 'BTC-USD', 'btc');
  expect(rule).toMatchObject({ step: 0.00001, minimum: 0.00001, maximum: 1000 });
  expect(normalizeQuantity(0.123456789, rule).normalizedQuantity).toBe(0.12345);
  expect(BinanceMcpClient.prototype.callTool).toHaveBeenCalledWith('binance_spot_exchange_info', { symbol: 'BTCUSDT' });
});
it('rejects missing Binance filters and mismatched broker/market combinations', async () => {
  jest.mocked(decrypt).mockReturnValue(JSON.stringify({ authType: 'oauth_mcp', mcpUrl: 'https://binance.example/mcp',
    clientId: 'client', accessToken: 'token', expiresAt: clock + 3600000 }));
  jest.mocked(BinanceMcpClient.prototype.listTools).mockResolvedValue([{ name: 'exchange_info' }]);
  jest.mocked(BinanceMcpClient.prototype.callTool).mockResolvedValue({ symbols: [] });
  await expect(actualQuantityRule(owner, 'binance', 'BTC-USD', 'btc')).rejects.toMatchObject({ status: 409 });
  await expect(actualQuantityRule(owner, 'binance', 'AAPL', 'us')).rejects.toMatchObject({ status: 400 });
  await expect(actualQuantityRule(owner, 'longbridge', 'BTC-USD', 'btc')).rejects.toMatchObject({ status: 400 });
});
it('uses absolute exposure when a sell closes a long position', async () => {
  snapshot.positions = [{ symbol: 'AAPL.US', market: 'us', quantity: 10, marketValue: 1000, positionPct: 1 }];
  const result = await previewOrder(owner, { ...input, direction: 'sell' });
  expect(result.riskCheck.projectedSinglePositionPct).toBe(0);
  expect(result.riskCheck.projectedTotalPositionPct).toBe(0);
});

it('permits only one concurrent confirmation of the same preview', async () => {
  const terms = await confirmed();
  const results = await Promise.allSettled([placeDirectOrder(owner, terms), placeDirectOrder(owner, terms)]);
  expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
  expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
  expect(adapter.executeOrder).toHaveBeenCalledTimes(1);
});
it('blocks nonfinite account cash and disconnection between preview and confirmation', async () => {
  snapshot.availableCash = NaN;
  expect((await previewOrder(owner, input)).riskCheck.gates.brokerConnection.passed).toBe(false);
  snapshot.availableCash = 100000;
  const terms = await confirmed();
  jest.mocked(db.getBrokerAccount).mockResolvedValue(null);
  await expect(placeDirectOrder(owner, terms)).rejects.toMatchObject({ status: 409 });
  expect(adapter.executeOrder).not.toHaveBeenCalled();
});

const actualLongbridgeMcp = jest.requireActual<typeof import('../src/services/longbridge/mcp-client')>('../src/services/longbridge/mcp-client');
function oauthLongbridge(executed = 10) {
  jest.mocked(getLongbridgeCredentials).mockResolvedValue({ authType: 'oauth_mcp', accessToken: 'secret', mcpUrl: 'https://mcp.longbridge.com', orderMode: 'B' } as never);
  jest.mocked(LongbridgeMcpClient.prototype.callTool).mockResolvedValue({ data: { confirmation_code: 'official-code' } });
  jest.mocked(getLongbridgeContext).mockResolvedValue(new actualLongbridgeMcp.LongbridgeMcpContext('https://mcp.longbridge.com', 'secret', owner));
  jest.mocked(getLongbridgeSnapshot).mockResolvedValue(snapshot);
  adapter.executeOrder.mockImplementation(executeLongbridgeOrder);
  return jest.spyOn(actualLongbridgeMcp.LongbridgeMcpClient.prototype, 'callTool').mockImplementation(async name => {
    if (name === 'submit_order') return { order_id: 'oauth-order' };
    if (name === 'order_detail') return { order_id: 'oauth-order', status: 'Filled', executed_quantity: String(executed), executed_price: '100' };
    throw new Error('Unexpected tool');
  });
}

it('executes the consumed OAuth preview with its stored code, invalidates positions and reconciles the order', async () => {
  const call = oauthLongbridge();
  const preview = await previewOrder(owner, input);
  // Mutating the client copy cannot replace the code bound to the token.
  preview.confirmationCode = 'client-forgery';
  const terms = { ...input, confirmed: true, previewToken: preview.previewToken };
  const order = await placeDirectOrder(owner, terms);
  expect(call).toHaveBeenCalledWith('submit_order', {
    symbol: 'AAPL.US', side: 'Buy', order_type: 'LO', submitted_quantity: '10', submitted_price: '100',
    time_in_force: 'Day', execute: 'official-code',
  });
  expect(invalidateLongbridgeCache).toHaveBeenCalledWith(owner);
  expect(getLongbridgeSnapshot).toHaveBeenCalledWith(owner, true);
  expect(call).toHaveBeenCalledWith('order_detail', { order_id: 'oauth-order' });
  expect(order).toMatchObject({ status: 'filled', brokerOrderId: 'oauth-order', filledQuantity: 10, executedPrice: 100 });
  expect(orderWrites()).toContainEqual(expect.objectContaining({ id: 'order', status: 'filled', filledQuantity: 10 }));
  await expect(placeDirectOrder(owner, terms)).rejects.toMatchObject({ status: 409 });
  expect(call.mock.calls.filter(([name]) => name === 'submit_order')).toHaveLength(1);
});

it('keeps an accepted OAuth order when position and order reconciliation fail', async () => {
  const call = oauthLongbridge();
  call.mockImplementation(async name => { if (name === 'submit_order') return { order_id: 'oauth-order' }; throw new Error('offline'); });
  jest.mocked(invalidateLongbridgeCache).mockRejectedValueOnce(new Error('redis offline'));
  jest.mocked(getLongbridgeSnapshot).mockRejectedValueOnce(new Error('offline'));
  expect(await placeDirectOrder(owner, await confirmed())).toMatchObject({ status: 'submitted', brokerOrderId: 'oauth-order' });
  expect(call.mock.calls.filter(([name]) => name === 'submit_order')).toHaveLength(1);
});

it('requires a verified capability even when confirmed and an official code are supplied directly', async () => {
  const call = oauthLongbridge();
  const preview = await previewOrder(owner, input);
  const context = await getLongbridgeContext(owner);
  const req = { symbol: 'AAPL.US', side: 'Buy' as const, orderType: 'LO' as const, quantity: 10, price: 100 };
  await expect(context.submitOrder(req, { confirmed: true, preview })).rejects.toThrow('single-use');
  const authority = await consumeOrderPreview(owner, { ...input, previewToken: preview.previewToken, confirmed: true });
  await expect(context.submitOrder({ ...req, quantity: 11 }, { confirmed: true, preview: authority })).rejects.toThrow('single-use');
  await expect(context.submitOrder(req, { confirmed: false, preview: authority } as never)).rejects.toThrow('single-use');
  await context.submitOrder(req, { confirmed: true, preview: authority });
  await expect(context.submitOrder(req, { confirmed: true, preview: authority })).rejects.toThrow('single-use');
  expect(call.mock.calls.filter(([name]) => name === 'submit_order')).toHaveLength(1);
});

it('consumes the capability before an ambiguous OAuth execution failure', async () => {
  const call = oauthLongbridge();
  call.mockRejectedValue(new Error('network timeout'));
  const preview = await previewOrder(owner, input);
  const authority = await consumeOrderPreview(owner, { ...input, previewToken: preview.previewToken, confirmed: true });
  const context = await getLongbridgeContext(owner);
  const req = { symbol: 'AAPL.US', side: 'Buy' as const, orderType: 'LO' as const, quantity: 10, price: 100 };
  await expect(context.submitOrder(req, { confirmed: true, preview: authority })).rejects.toThrow('network timeout');
  await expect(context.submitOrder(req, { confirmed: true, preview: authority })).rejects.toThrow('single-use');
  expect(call).toHaveBeenCalledTimes(1);
});

it.each(['futu', 'binance'] as const)('guards %s MCP execution and reconciles cache, positions and order after confirmation', async broker => {
  snapshot.broker = broker;
  const terms: DirectOrderInput = broker === 'binance'
    ? { symbol: 'BTC-USD', market: 'btc', broker, direction: 'buy', quantity: 0.01, price: 100 }
    : { ...input, broker };
  jest.mocked(decrypt).mockReturnValue(JSON.stringify({ authType: 'oauth_mcp', mcpUrl: `https://${broker}.example/mcp`,
    clientId: 'client', accessToken: 'token', expiresAt: clock + 3600000, ...(broker === 'futu' ? { orderMode: 'B' } : {}) }));
  const instance: BrokerAdapter = broker === 'futu' ? new FutuAdapter() : new BinanceAdapter();
  jest.spyOn(instance, 'getAccountSnapshotForOrder').mockResolvedValue(snapshot);
  const refresh = jest.spyOn(instance, 'getAccountSnapshot').mockResolvedValue(snapshot);
  const invalidate = jest.spyOn(instance, 'invalidatePositionCache').mockResolvedValue();
  const submit = broker === 'futu' ? 'trade_place_order' : 'spot_new_order';
  const query = broker === 'futu' ? 'order_detail' : 'spot_get_order';
  const response = { order_id: 'mcp-order', status: 'SUBMITTED' };
  const detail = broker === 'futu' ? { order_id: 'mcp-order', status: 'FILLED_ALL', dealt_qty: 10, dealt_avg_price: 100 }
    : { orderId: 'mcp-order', status: 'FILLED', executedQty: '0.01', cummulativeQuoteQty: '1' };
  let call: jest.SpyInstance;
  if (broker === 'futu') {
    jest.spyOn(FutuMcpClient.prototype, 'listTools').mockResolvedValue([{ name: submit }, { name: query }]);
    call = jest.spyOn(FutuMcpClient.prototype, 'callTool').mockImplementation(async name =>
      name === 'account_authorized_trd_accs' ? { accounts: [{ acc_id: 'account-1' }] } : name === submit ? response : detail);
  } else {
    jest.mocked(BinanceMcpClient.prototype.listTools).mockResolvedValue([{ name: submit }, { name: query }]);
    call = jest.mocked(BinanceMcpClient.prototype.callTool).mockImplementation(async name => name === submit ? response : detail);
  }
  jest.mocked(getBrokerAdapter).mockReturnValue(instance);
  const prepared = await instance.prepareOrder!(owner);
  const preview = await previewOrder(owner, terms);
  const order = { id: 'order', userId: owner, broker, symbol: preview.symbol, market: terms.market, direction: terms.direction,
    quantity: preview.normalizedQuantity, limitPrice: 100, referencePrice: 100, orderType: 'LO' } as Order;
  expect(await prepared.executeOrder(user, order)).toMatchObject({ success: false });
  expect(await prepared.executeOrder(user, order, { confirmed: true, preview })).toMatchObject({ success: false });
  expect(call.mock.calls.filter(([name]) => name === submit)).toHaveLength(0);
  const result = await placeDirectOrder(owner, { ...terms, previewToken: preview.previewToken, confirmed: true });
  expect(result).toMatchObject({ brokerOrderId: 'mcp-order', status: 'filled', executedPrice: 100 });
  expect(invalidate).toHaveBeenCalledWith(owner);
  expect(refresh).toHaveBeenCalledWith(owner, true);
  expect(call.mock.calls.filter(([name]) => name === submit)).toHaveLength(1);
  expect(call.mock.calls.filter(([name]) => name === query)).toHaveLength(1);
  const verified = await consumeOrderPreview(owner, await confirmed({ ...terms, direction: 'sell' }));
  const confirmation: McpExecutionConfirmation = { confirmed: true, preview: verified };
  refresh.mockRejectedValueOnce(new Error('positions offline'));
  invalidate.mockRejectedValueOnce(new Error('cache offline'));
  if (broker === 'futu') jest.spyOn(FutuMcpClient.prototype, 'callTool').mockImplementation(async name => {
    if (name === submit) return response; throw new Error('query offline');
  });
  else jest.mocked(BinanceMcpClient.prototype.callTool).mockImplementation(async name => {
    if (name === submit) return response; throw new Error('query offline');
  });
  expect(await prepared.executeOrder(user, { ...order, direction: 'sell' }, confirmation)).toMatchObject({ success: true, brokerOrderId: 'mcp-order' });
  expect(await prepared.executeOrder(user, { ...order, direction: 'sell' }, confirmation)).toMatchObject({ success: false });
});

it('supports market orders (MO) in schema, preview, fingerprint binding, and order persistence without limitPrice', async () => {
  const moInput: DirectOrderInput = { symbol: 'AAPL', market: 'us', direction: 'buy', quantity: 10, orderType: 'MO' };
  const loInput: DirectOrderInput = { symbol: 'AAPL', market: 'us', direction: 'buy', quantity: 10, orderType: 'LO' };
  expect((await api('/preview', { ...moInput, entryPrice: 100 })).status).toBe(400);
  expect((await api('/preview', { ...moInput, price: 100 })).status).toBe(400);
  expect((await api('/preview', { ...moInput, orderType: 'INVALID' })).status).toBe(400);

  const preview = await previewOrder(owner, moInput);
  expect(preview).toMatchObject({ orderType: 'MO', price: 100, estimatedNotional: 1000, normalizedQuantity: 10 });
  expect(preview.adjustmentWarnings.some(msg => msg.includes('滑点'))).toBe(true);

  // Fingerprint binds orderType: MO token cannot be used for LO, and LO token cannot be used for MO.
  await expect(placeDirectOrder(owner, { ...loInput, previewToken: preview.previewToken, confirmed: true })).rejects.toMatchObject({ status: 409 });
  const loPreview = await previewOrder(owner, loInput);
  await expect(placeDirectOrder(owner, { ...moInput, previewToken: loPreview.previewToken, confirmed: true })).rejects.toMatchObject({ status: 409 });

  await placeDirectOrder(owner, { ...moInput, previewToken: preview.previewToken, confirmed: true });
  expect(db.createOrder).toHaveBeenCalledWith(expect.objectContaining({
    orderType: 'MO', referencePrice: 100, limitPrice: undefined,
  }), expect.objectContaining({ query: expect.any(Function) }));
});

it('quarantines a broker overfill and retains its real reference', async () => {
  oauthLongbridge(10);
  const terms = { ...input, entryPrice: undefined, direction: 'sell' as const, quantity: 5, orderType: 'MO' as const };
  const preview = await previewOrder(owner, terms);
  await expect(placeDirectOrder(owner, { ...terms, previewToken: preview.previewToken, confirmed: true }))
    .rejects.toMatchObject({ status: 409 });
  expect(orderWrites()).toContainEqual(expect.objectContaining({
    status: 'reconciliation', brokerOrderId: 'oauth-order', sendState: 'unknown', filledQuantity: 0,
  }));
});

it('maps MO orders without price for Longbridge OAuth MCP, Futu MCP (official and legacy), and Binance MCP', async () => {
  // 1. Longbridge OAuth MCP
  const lbCall = oauthLongbridge(5);
  const moInput: DirectOrderInput = { symbol: 'AAPL', market: 'us', direction: 'sell', quantity: 5, orderType: 'MO' };
  const lbPreview = await previewOrder(owner, moInput);
  const [previewTool, previewArgs] = jest.mocked(LongbridgeMcpClient.prototype.callTool).mock.calls[0];
  expect(previewTool).toBe('submit_order');
  expect(previewArgs).toEqual({ symbol: 'AAPL.US', side: 'Sell', order_type: 'MO', submitted_quantity: '5', time_in_force: 'Day' });
  await placeDirectOrder(owner, { ...moInput, previewToken: lbPreview.previewToken, confirmed: true });
  expect(lbCall).toHaveBeenCalledWith('submit_order', {
    symbol: 'AAPL.US', side: 'Sell', order_type: 'MO', submitted_quantity: '5', time_in_force: 'Day', execute: 'official-code',
  });

  // 2. Futu MCP (official trading_order_place and legacy trade_place_order)
  for (const futuTool of ['trading_order_place', 'trade_place_order'] as const) {
    clock += ORDER_DEBOUNCE_MS + 1000;
    snapshot.broker = 'futu';
    jest.mocked(decrypt).mockReturnValue(JSON.stringify({ authType: 'oauth_mcp', mcpUrl: 'https://futu.example/mcp',
      clientId: 'client', accessToken: 'token', expiresAt: clock + 3600000, orderMode: 'B' }));
    const futu = new FutuAdapter();
    jest.spyOn(futu, 'getAccountSnapshotForOrder').mockResolvedValue(snapshot);
    jest.spyOn(futu, 'getAccountSnapshot').mockResolvedValue(snapshot);
    jest.spyOn(futu, 'invalidatePositionCache').mockResolvedValue();
    jest.spyOn(FutuMcpClient.prototype, 'listTools').mockResolvedValue([{ name: futuTool }]);
    const futuCall = jest.spyOn(FutuMcpClient.prototype, 'callTool').mockImplementation(async name =>
      name === 'account_authorized_trd_accs' ? { accounts: [{ acc_id: 'acc-1' }] } : { order_id: 'futu-mo', status: 'SUBMITTED' });
    jest.mocked(getBrokerAdapter).mockReturnValue(futu);
    const futuInput: DirectOrderInput = { symbol: 'AAPL', market: 'us', broker: 'futu', direction: 'buy', quantity: 10, orderType: 'MO' };
    const futuPreview = await previewOrder(owner, futuInput);
    await placeDirectOrder(owner, { ...futuInput, previewToken: futuPreview.previewToken, confirmed: true });
    const placed = futuCall.mock.calls.find(([name]) => name === futuTool)!;
    if (futuTool === 'trading_order_place') {
      expect(placed[1]).toEqual({ acc_id: 'acc-1', code: 'US.AAPL', side: 'BUY', order_type: 'MARKET', qty: '10', time_in_force: 'DAY', remark: 'MarketPlayer order=order' });
    } else {
      expect(placed[1]).toEqual({ acc_id: 'acc-1', code: 'US.AAPL', trd_side: 'BUY', order_type: 'MARKET', qty: 10, remark: 'MarketPlayer order=order' });
    }
    expect(placed[1]).not.toHaveProperty('price');
  }

  // 3. Binance MCP
  clock += ORDER_DEBOUNCE_MS + 1000;
  snapshot.broker = 'binance';
  jest.mocked(decrypt).mockReturnValue(JSON.stringify({ authType: 'oauth_mcp', mcpUrl: 'https://binance.example/mcp',
    clientId: 'client', accessToken: 'token', expiresAt: clock + 3600000 }));
  const binance = new BinanceAdapter();
  jest.spyOn(binance, 'getAccountSnapshotForOrder').mockResolvedValue(snapshot);
  jest.spyOn(binance, 'getAccountSnapshot').mockResolvedValue(snapshot);
  jest.spyOn(binance, 'invalidatePositionCache').mockResolvedValue();
  jest.mocked(BinanceMcpClient.prototype.listTools).mockResolvedValue([{ name: 'spot_new_order' }]);
  const binanceCall = jest.mocked(BinanceMcpClient.prototype.callTool).mockResolvedValue({ orderId: 'bn-mo', status: 'FILLED' });
  jest.mocked(getBrokerAdapter).mockReturnValue(binance);
  const bnInput: DirectOrderInput = { symbol: 'BTC-USD', market: 'btc', broker: 'binance', direction: 'buy', quantity: 0.01, orderType: 'MO' };
  const bnPreview = await previewOrder(owner, bnInput);
  await placeDirectOrder(owner, { ...bnInput, previewToken: bnPreview.previewToken, confirmed: true });
  expect(binanceCall).toHaveBeenCalledWith('spot_new_order', {
    symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quantity: '0.01', newClientOrderId: 'order',
  });
});

it('distinguishes deterministic broker rejections from unknown network errors in Futu and Binance MCP adapters', async () => {
  snapshot.broker = 'binance';
  jest.mocked(decrypt).mockReturnValue(JSON.stringify({ authType: 'oauth_mcp', mcpUrl: 'https://binance.example/mcp',
    clientId: 'client', accessToken: 'token', expiresAt: clock + 3600000 }));
  const binance = new BinanceAdapter();
  jest.spyOn(binance, 'getAccountSnapshotForOrder').mockResolvedValue(snapshot);
  jest.mocked(BinanceMcpClient.prototype.listTools).mockResolvedValue([{ name: 'spot_new_order' }]);
  const preparedBinance = await binance.prepareOrder(owner);
  const terms: DirectOrderInput = { symbol: 'BTC-USD', market: 'btc', broker: 'binance', direction: 'buy', quantity: 0.01, price: 100 };

  const preview1 = await consumeOrderPreview(owner, await confirmed(terms));
  jest.mocked(BinanceMcpClient.prototype.callTool).mockRejectedValueOnce(new Error('Account has insufficient balance for requested action'));
  const order = { id: 'o1', userId: owner, broker: 'binance', symbol: preview1.symbol, market: 'btc', direction: 'buy',
    quantity: preview1.normalizedQuantity, limitPrice: 100, referencePrice: 100, orderType: 'LO' } as Order;
  expect(await preparedBinance.executeOrder(user, order, { confirmed: true, preview: preview1 }))
    .toMatchObject({ success: false, failureType: 'insufficient_funds', orderStatus: 'failed' });

  const preview2 = await consumeOrderPreview(owner, await confirmed(terms));
  jest.mocked(BinanceMcpClient.prototype.callTool).mockRejectedValueOnce(new Error('Filter failure: MIN_NOTIONAL'));
  expect(await preparedBinance.executeOrder(user, order, { confirmed: true, preview: preview2 }))
    .toMatchObject({ success: false, failureType: 'price_deviation', orderStatus: 'failed' });

  const preview3 = await consumeOrderPreview(owner, await confirmed(terms));
  jest.mocked(BinanceMcpClient.prototype.callTool).mockRejectedValueOnce(new Error('ECONNRESET'));
  expect(await preparedBinance.executeOrder(user, order, { confirmed: true, preview: preview3 }))
    .toMatchObject({ success: false, failureType: 'system_error' });
});

it('allows reducing an oversized long or short position in direct order preview without cash or position blocking', async () => {
  user.customSinglePositionLimit = 20;
  user.customTotalPositionLimit = 80;
  user.customSingleOrderLimit = 10;
  snapshot.totalAssets = 100000;
  snapshot.availableCash = 0;

  // Oversized long (35% > 20% limit) + total (90% > 80% limit): selling 15% reduces to 20%
  snapshot.positions = [
    { symbol: 'AAPL.US', market: 'us', quantity: 350, marketValue: 35000, positionPct: 35 },
    { symbol: 'MSFT.US', market: 'us', quantity: 550, marketValue: 55000, positionPct: 55 },
  ];
  const reduceLongTerms: DirectOrderInput = { symbol: 'AAPL', market: 'us', direction: 'sell', quantity: 150, entryPrice: 100 };
  const reduceLongPreview = await previewOrder(owner, reduceLongTerms);
  expect(reduceLongPreview.riskCheck.status).toBe('pass');
  expect(reduceLongPreview.riskCheck.gates.singlePosition.passed).toBe(true);
  expect(reduceLongPreview.riskCheck.gates.totalPosition.passed).toBe(true);
  expect(reduceLongPreview.riskCheck.blockReasons).toEqual([]);
  await expect(placeDirectOrder(owner, { ...reduceLongTerms, previewToken: reduceLongPreview.previewToken, confirmed: true })).resolves.toMatchObject({ status: 'submitted' });

  clock += ORDER_DEBOUNCE_MS + 1000;
  // Oversized short (-35%): buying 15% covers part of the short
  snapshot.positions = [
    { symbol: 'AAPL.US', market: 'us', quantity: -350, marketValue: -35000, positionPct: 35 },
    { symbol: 'MSFT.US', market: 'us', quantity: 550, marketValue: 55000, positionPct: 55 },
  ];
  const reduceShortTerms: DirectOrderInput = { symbol: 'AAPL', market: 'us', direction: 'buy', quantity: 150, entryPrice: 100 };
  const reduceShortPreview = await previewOrder(owner, reduceShortTerms);
  expect(reduceShortPreview.riskCheck.status).toBe('pass');
  expect(reduceShortPreview.riskCheck.gates.singlePosition.passed).toBe(true);
  expect(reduceShortPreview.riskCheck.gates.totalPosition.passed).toBe(true);
  expect(reduceShortPreview.riskCheck.blockReasons).toEqual([]);
  await expect(placeDirectOrder(owner, { ...reduceShortTerms, previewToken: reduceShortPreview.previewToken, confirmed: true })).resolves.toMatchObject({ status: 'submitted' });
});

it('preserves overridable warning status when crossing single-position limit from below, while blocking additions above limit', async () => {
  user.customSinglePositionLimit = 5;
  user.customSingleOrderLimit = 10;
  snapshot.positions = [{ symbol: 'AAPL.US', market: 'us', quantity: 30, marketValue: 3000, positionPct: 3 }];
  const crossingTerms: DirectOrderInput = { symbol: 'AAPL', market: 'us', direction: 'buy', quantity: 30, entryPrice: 100, overrideWarning: true };
  const crossingPreview = await previewOrder(owner, crossingTerms);
  expect(crossingPreview.riskCheck.status).toBe('warning');
  expect(crossingPreview.riskCheck.gates.singlePosition.passed).toBe(false);
  expect(crossingPreview.riskCheck.blockReasons).toEqual([]);
  await expect(placeDirectOrder(owner, { ...crossingTerms, previewToken: crossingPreview.previewToken, confirmed: true })).resolves.toMatchObject({ status: 'submitted' });

  // Already above limit: adding more must be hard-blocked even with overrideWarning
  clock += ORDER_DEBOUNCE_MS + 1000;
  snapshot.positions = [{ symbol: 'AAPL.US', market: 'us', quantity: 60, marketValue: 6000, positionPct: 6 }];
  const alreadyOverPreview = await previewOrder(owner, crossingTerms);
  expect(alreadyOverPreview.riskCheck.status).toBe('blocked');
  await expect(placeDirectOrder(owner, { ...crossingTerms, previewToken: alreadyOverPreview.previewToken, confirmed: true })).rejects.toMatchObject({ status: 409 });
});

it('enforces singleOrderLimit in direct order preview while exempting risk-reducing orders', async () => {
  user.customSingleOrderLimit = 5;
  const largeBuy: DirectOrderInput = { symbol: 'AAPL', market: 'us', direction: 'buy', quantity: 60, entryPrice: 100 };
  const blockedPreview = await previewOrder(owner, largeBuy);
  expect(blockedPreview.riskCheck.status).toBe('blocked');
  expect(blockedPreview.riskCheck.blockReasons.some(r => r.includes('单笔上限'))).toBe(true);
  await expect(placeDirectOrder(owner, { ...largeBuy, previewToken: blockedPreview.previewToken, confirmed: true })).rejects.toMatchObject({ status: 409 });
});
