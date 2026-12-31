import { createServer } from 'http';
import { AddressInfo } from 'net';
import { once } from 'events';
import { app, extractToolParams, startMCPServer } from '../src/mcp/server';
import * as trading from '../src/services/trading';
import * as db from '../src/db/queries';
import { queryOne } from '../src/db/postgres';
import * as broker from '../src/services/broker';
import * as market from '../src/services/market-data';
import { getMarketAnalysis } from '../src/services/market-data/analysis';
import { checkRisk } from '../src/services/risk/engine';
import { orderQueue } from '../src/queues/order-queue';
import { User } from '../src/models/user';
import { Order, PositionProtection } from '../src/models/order';
import { NewsItem, Signal, SignalDelivery } from '../src/models/signal';
import { AccountSnapshot } from '../src/models/position';

jest.mock('../src/config', () => ({ config: { PREFERRED_BROKER: 'longbridge' } }));
jest.mock('../src/services/trading', () => ({
  ...jest.requireActual('../src/services/trading/validation'),
  placeDirectOrder: jest.fn(), confirmDeliveryOrder: jest.fn(), cancelEntryOrder: jest.fn(),
  createSignalFromAnalysis: jest.fn(), closeProtection: jest.fn(),
}));
jest.mock('../src/db/queries', () => ({
  getUserById: jest.fn(), getManualPositions: jest.fn(), getDelivery: jest.fn(), getNewsItem: jest.fn(),
  updateNewsItem: jest.fn(), createSignal: jest.fn(), getPositionProtections: jest.fn(),
}));
jest.mock('../src/db/postgres', () => ({ query: jest.fn(), queryOne: jest.fn() }));
jest.mock('../src/services/broker', () => ({ getAccountSnapshotForOrder: jest.fn(), getAccountSnapshot: jest.fn() }));
jest.mock('../src/services/market-data', () => ({ getQuote: jest.fn() }));
jest.mock('../src/services/market-data/analysis', () => ({ getMarketAnalysis: jest.fn() }));
jest.mock('../src/services/ai/analyzer', () => ({ analyzeNewsItem: jest.fn(), generateSignal: jest.fn() }));
jest.mock('../src/services/risk/engine', () => ({ checkRisk: jest.fn() }));
jest.mock('../src/queues/order-queue', () => ({ orderQueue: { add: jest.fn() } }));
jest.mock('../src/mcp/tools/news', () => ({ fetch_news: jest.fn(), process_pipeline: jest.fn() }));
jest.mock('../src/utils/logger', () => ({ logger: { info: jest.fn(), error: jest.fn() } }));

const userId = '00000000-0000-4000-8000-000000000001';
const id = '00000000-0000-4000-8000-000000000002';
const user = { id: userId, isActive: true } as User;
const delivery = { id, userId, orderToken: 'existing-token', status: 'pending' } as SignalDelivery;
const order = { id, userId, broker: 'longbridge', orderRole: 'entry', deepLink: 'longbridge://trade', status: 'submitted' } as Order;
const snapshot = { totalAssets: 10_000, availableCash: 5_000, positions: [], totalPositionPct: 50, source: 'live', fetchedAt: new Date() } as unknown as AccountSnapshot;
const news = { id: 'news', market: 'us', symbols: ['AAPL'], aiProcessed: true, aiSummary: 'Summary', aiImpactAnalysis: 'Impact' } as NewsItem;
const signal = { id, symbol: 'AAPL', stopLossPct: 5, takeProfitPct: 10, trailingStopPct: 2, status: 'sent' } as Signal;
const server = createServer(app);
let base: string;

it('returns the listening MCP handle bound to 127.0.0.1 by default and rejects startup on an occupied port', async () => {
  const started = await startMCPServer(0);
  try {
    expect(started.listening).toBe(true);
    const addr = started.address() as AddressInfo;
    expect(addr.address).toBe('127.0.0.1');
    await expect(startMCPServer(addr.port)).rejects.toMatchObject({ code: 'EADDRINUSE' });
  } finally {
    await new Promise<void>(resolve => started.close(() => resolve()));
  }
});

it('enforces Bearer token auth on /tools endpoints when MCP_AUTH_TOKEN is configured', async () => {
  const originalToken = process.env.MCP_AUTH_TOKEN;
  process.env.MCP_AUTH_TOKEN = 'super-secret-mcp-token';
  try {
    expect((await fetch(`${base}/health`)).status).toBe(200);
    expect((await fetch(`${base}/tools`)).status).toBe(401);
    expect((await fetch(`${base}/tools`, { headers: { Authorization: 'Bearer wrong-token' } })).status).toBe(401);
    expect((await fetch(`${base}/tools/get_quote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer wrong-token' },
      body: JSON.stringify({ symbol: 'AAPL', market: 'us' }),
    })).status).toBe(401);

    const authorized = await fetch(`${base}/tools`, { headers: { Authorization: 'Bearer super-secret-mcp-token' } });
    expect(authorized.status).toBe(200);
    const data = await authorized.json() as { tools: string[] };
    expect(data.tools).toContain('get_quote');
  } finally {
    if (originalToken === undefined) delete process.env.MCP_AUTH_TOKEN;
    else process.env.MCP_AUTH_TOKEN = originalToken;
  }
});

it('fails closed on write/trading tools outside test env when MCP_AUTH_TOKEN is unset', async () => {
  const originalToken = process.env.MCP_AUTH_TOKEN;
  const originalEnv = process.env.NODE_ENV;
  delete process.env.MCP_AUTH_TOKEN;
  process.env.NODE_ENV = 'development';
  try {
    const res = await fetch(`${base}/tools/execute_longbridge_order`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId, symbol: 'AAPL', market: 'us', direction: 'buy', quantity: 1 }),
    });
    expect(res.status).toBe(401);
  } finally {
    if (originalToken === undefined) delete process.env.MCP_AUTH_TOKEN;
    else process.env.MCP_AUTH_TOKEN = originalToken;
    process.env.NODE_ENV = originalEnv;
  }
});

async function tool<T = Record<string, unknown>>(name: string, params: unknown = {}) {
  const response = await fetch(`${base}/tools/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(params) });
  return { status: response.status, body: await response.json() as T };
}
beforeAll(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });
beforeEach(() => {
  jest.resetAllMocks();
  jest.mocked(db.getUserById).mockResolvedValue(user);
  jest.mocked(db.getDelivery).mockResolvedValue(delivery);
  jest.mocked(db.getNewsItem).mockResolvedValue(news);
  jest.mocked(db.getManualPositions).mockResolvedValue([]);
  jest.mocked(db.getPositionProtections).mockResolvedValue([]);
  jest.mocked(queryOne).mockResolvedValue(order);
  jest.mocked(trading.placeDirectOrder).mockResolvedValue(order);
  jest.mocked(trading.cancelEntryOrder).mockResolvedValue({ orderId: id, status: 'submitted', cancellationRequested: true });
  jest.mocked(trading.createSignalFromAnalysis).mockResolvedValue(signal);
  jest.mocked(trading.closeProtection).mockResolvedValue({ protectionId: id, closeRequested: true, orderId: 'exit-1', status: 'submitted' });
  jest.mocked(broker.getAccountSnapshotForOrder).mockResolvedValue(snapshot);
  jest.mocked(checkRisk).mockResolvedValue({ status: 'pass' } as Awaited<ReturnType<typeof checkRisk>>);
});

it('registers all four new tools and rejects unknown/inherited registry keys', async () => {
  const response = await fetch(`${base}/tools`);
  const data = await response.json() as { tools: string[]; count: number };
  expect(data.tools).toEqual(expect.arrayContaining(['get_quote', 'get_market_analysis', 'get_protections', 'close_protection']));
  expect(data.count).toBe(data.tools.length);
  for (const name of ['missing', 'constructor', '__proto__']) expect((await tool(name)).status).toBe(404);
});

it('routes direct execution through persisted trading with protection options and legacy reference prices', async () => {
  const input = { userId, symbol: 'AAPL', market: 'us', direction: 'buy', quantity: 10,
    referencePrice: 100, stopLossPct: 5, takeProfitPct: 12, trailingStopPct: 2, overrideWarning: true };
  const result = await tool('execute_longbridge_order', input);
  expect(result).toMatchObject({ status: 200, body: { id, deepLink: order.deepLink, orderRole: 'entry' } });
  expect(trading.placeDirectOrder).toHaveBeenCalledWith(userId, {
    symbol: 'AAPL', market: 'us', direction: 'buy', quantity: 10, entryPrice: 100,
    stopLossPct: 5, takeProfitPct: 12, trailingStopPct: 2, overrideWarning: true,
  });
  await tool('execute_longbridge_order', { ...input, entryPrice: 101 });
  expect(trading.placeDirectOrder).toHaveBeenLastCalledWith(userId, expect.objectContaining({ entryPrice: 101 }));
});

it('propagates shared risk/conflict errors and validates direct input before submission', async () => {
  const input = { userId, symbol: 'AAPL', market: 'us', direction: 'buy', quantity: 10 };
  expect((await tool('execute_longbridge_order', { ...input, quantity: -1 })).status).toBe(400);
  expect((await tool('execute_longbridge_order', { ...input, stopLossPct: 100 })).status).toBe(400);
  expect(trading.placeDirectOrder).not.toHaveBeenCalled();
  jest.mocked(trading.placeDirectOrder).mockRejectedValue(new trading.TradeError(409, 'Risk blocked'));
  expect(await tool('execute_longbridge_order', input)).toEqual({ status: 409, body: { error: 'Risk blocked' } });
});

it('resolves owned local orders before shared cancellation, supporting legacy broker IDs', async () => {
  expect((await tool('cancel_longbridge_order', { userId, brokerOrderId: 'broker-id' })).status).toBe(200);
  expect(queryOne).toHaveBeenCalledWith(expect.stringContaining("broker = 'longbridge'"), [userId, 'broker-id']);
  expect(jest.mocked(queryOne).mock.calls[0][0]).toContain('broker_order_id = $2');
  expect(trading.cancelEntryOrder).toHaveBeenCalledWith(userId, id);
  await tool('cancel_longbridge_order', { userId, orderId: id });
  expect(jest.mocked(queryOne).mock.calls[1][0]).toContain('AND id = $2');
});

it('never cancels an untracked order and leaves protective-leg/state checks to the shared service', async () => {
  jest.mocked(queryOne).mockResolvedValue(null);
  expect((await tool('cancel_longbridge_order', { userId, brokerOrderId: 'someone-elses-order' })).status).toBe(404);
  expect(trading.cancelEntryOrder).not.toHaveBeenCalled();
  jest.mocked(queryOne).mockResolvedValue(order);
  jest.mocked(trading.cancelEntryOrder).mockRejectedValue(new trading.TradeError(409, 'Order cannot be cancelled directly'));
  expect((await tool('cancel_longbridge_order', { userId, orderId: id })).status).toBe(409);
});

it('confirms using the shared service and enqueues only its claimed token', async () => {
  // Simulate the domain claim before invoking the provided enqueue callback.
  const claimed = { ...delivery, orderToken: 'claimed-token' };
  const confirm = jest.mocked(trading.confirmDeliveryOrder);
  confirm.mockImplementation(async (_userId, _id, _options, queued) => {
    await queued!.enqueue(claimed);
    return claimed;
  });
  expect(await tool('confirm_order', { userId, deliveryId: id, orderToken: 'existing-token', overrideWarning: true })).toEqual({
    status: 200, body: { kind: 'queued', orderToken: 'claimed-token' },
  });
  expect(confirm).toHaveBeenCalledWith(userId, id, { overrideWarning: true }, { orderToken: 'existing-token', enqueue: expect.any(Function) });
  expect(orderQueue.add).toHaveBeenCalledWith('place-order', { deliveryId: id, orderToken: 'claimed-token' }, { jobId: 'claimed-token' });
});

it('rejects mismatched confirmation ownership or order tokens without queueing', async () => {
  jest.mocked(db.getDelivery).mockResolvedValue({ ...delivery, userId: id });
  expect((await tool('confirm_order', { userId, deliveryId: id, orderToken: 'existing-token' })).status).toBe(404);
  expect(trading.confirmDeliveryOrder).not.toHaveBeenCalled();
  jest.mocked(db.getDelivery).mockResolvedValue(delivery);
  jest.mocked(trading.confirmDeliveryOrder).mockRejectedValue(new trading.TradeError(409, 'Order token mismatch'));
  expect((await tool('confirm_order', { deliveryId: id, orderToken: 'wrong-token' })).status).toBe(409);
  expect(orderQueue.add).not.toHaveBeenCalled();
});

it('creates or reuses signals through shared analysis, preserving protection fields', async () => {
  expect(await tool('generate_signal', { newsItemId: news.id })).toMatchObject({
    status: 200, body: { generated: true, signalId: id, stopLossPct: 5, takeProfitPct: 10, trailingStopPct: 2 },
  });
  expect(trading.createSignalFromAnalysis).toHaveBeenCalledWith(news, {
    summary: 'Summary', impact: 'Impact', sentiment: 'neutral', importance: 'medium',
  });
  expect(db.createSignal).not.toHaveBeenCalled();
  jest.mocked(trading.createSignalFromAnalysis).mockResolvedValue(null);
  expect((await tool('generate_signal', { newsItemId: news.id })).body.generated).toBe(false);
});

it('skips macro news without creating a signal', async () => {
  jest.mocked(db.getNewsItem).mockResolvedValue({ ...news, market: 'macro' });
  expect((await tool('generate_signal', { newsItemId: news.id })).body.generated).toBe(false);
  expect(trading.createSignalFromAnalysis).not.toHaveBeenCalled();
});

it('refreshes account, position, balance and risk snapshots through the broker facade', async () => {
  const positions = await tool<{ snapshot: Record<string, unknown> }>('get_positions', { userId, broker: 'futu', forceRefresh: false });
  expect(positions.body.snapshot).toMatchObject({ source: 'live', positions: [] });
  expect(positions.body.snapshot).not.toHaveProperty('totalAssets');
  expect(positions.body.snapshot).not.toHaveProperty('availableCash');
  expect(broker.getAccountSnapshotForOrder).toHaveBeenLastCalledWith(userId, 'futu');
  expect((await tool('get_account', { userId })).body).toMatchObject({ totalPositionPct: 50, source: 'live' });
  expect((await tool('get_broker_balance', { broker: 'longbridge', userId })).body).toMatchObject({ totalPositionPct: 50 });
  expect((await tool('check_risk', { userId, symbol: 'AAPL', market: 'us', direction: 'long', positionPct: 5 })).body.status).toBe('pass');
  expect(broker.getAccountSnapshotForOrder).toHaveBeenCalledTimes(4);
  expect(broker.getAccountSnapshot).not.toHaveBeenCalled();
  expect(checkRisk).toHaveBeenCalledWith(expect.objectContaining({ user, direction: 'buy', accountSnapshot: snapshot, manualPositions: [] }));
  await tool('check_risk', { userId, symbol: 'AAPL', market: 'us', direction: 'short', positionPct: 5 });
  expect(checkRisk).toHaveBeenLastCalledWith(expect.objectContaining({ direction: 'sell' }));
});

it('exposes quotes and full market analysis with API-compatible validation/defaults', async () => {
  jest.mocked(market.getQuote).mockResolvedValue({ symbol: 'AAPL.US', market: 'us', price: 105, prevClose: 100 } as market.Quote);
  expect((await tool('get_quote', { symbol: 'AAPL', market: 'us' })).body.changePct).toBeCloseTo(5);
  jest.mocked(market.getQuote).mockResolvedValue(null);
  expect((await tool('get_quote', { symbol: 'AAPL', market: 'us' })).status).toBe(503);
  const analysis = { candlesticks: [], macd: { series: [] }, chipDistribution: { bins: [] } } as unknown as Awaited<ReturnType<typeof getMarketAnalysis>>;
  jest.mocked(getMarketAnalysis).mockResolvedValue(analysis);
  expect((await tool('get_market_analysis', { symbol: 'AAPL', market: 'us' })).body).toEqual(analysis);
  expect(getMarketAnalysis).toHaveBeenCalledWith('AAPL', 'us', '1d');
  await tool('get_market_analysis', { symbol: 'AAPL', market: 'us', timeframe: '1w' });
  expect(getMarketAnalysis).toHaveBeenLastCalledWith('AAPL', 'us', '1w');
  expect((await tool('get_market_analysis', { symbol: 'AAPL', market: 'us', timeframe: '1h' })).status).toBe(400);
});

it.each([
  ['AAPL', 'us'], ['700.HK', 'hk'], ['600519.SH', 'a'], ['7203.T', 'jp'],
  ['SAP.DE', 'eu'], ['005930.KS', 'kr'], ['247540.KQ', 'kr'], ['ETH-USD', 'crypto'],
] as const)('exposes %s (%s) through the market tools', async (symbol, marketCode) => {
  jest.mocked(market.getQuote).mockResolvedValue({ symbol, market: marketCode, price: 100 } as market.Quote);
  const response = await tool('get_quote', { symbol, market: marketCode });
  expect(response.status).toBe(200);
  expect(response.body).toMatchObject({ symbol, market: marketCode, price: 100 });
  jest.mocked(getMarketAnalysis).mockResolvedValue({ symbol, market: marketCode } as Awaited<ReturnType<typeof getMarketAnalysis>>);
  expect((await tool('get_market_analysis', { symbol, market: marketCode })).status).toBe(200);
  expect(getMarketAnalysis).toHaveBeenCalledWith(symbol, marketCode, '1d');
});

it('scopes protection queries by user and delegates closing to the shared OCO workflow', async () => {
  const protection = { id, userId, status: 'active' } as PositionProtection;
  jest.mocked(db.getPositionProtections).mockResolvedValue([protection]);
  expect((await tool('get_protections', { userId, status: 'active' })).body).toEqual({ protections: [protection], total: 1 });
  expect(db.getPositionProtections).toHaveBeenCalledWith(userId, 'active');
  expect((await tool('get_protections', { userId, status: 'invalid' })).status).toBe(400);
  expect((await tool('close_protection', { userId, protectionId: id })).body).toEqual({ protectionId: id, closeRequested: true, orderId: 'exit-1', status: 'submitted' });
  expect(trading.closeProtection).toHaveBeenCalledWith(userId, id);
  jest.mocked(trading.closeProtection).mockRejectedValue(new trading.TradeError(404, 'Protection not found'));
  expect((await tool('close_protection', { userId, protectionId: id })).status).toBe(404);
});

it('unwraps MCP { arguments: { ... } } envelopes while preserving flat parameter bodies', async () => {
  jest.mocked(market.getQuote).mockResolvedValue({ symbol: 'AAPL.US', market: 'us', price: 210, prevClose: 200 } as market.Quote);
  const enveloped = await tool('get_quote', { arguments: { symbol: 'AAPL', market: 'us' } });
  expect(enveloped.status).toBe(200);
  expect(enveloped.body).toMatchObject({ symbol: 'AAPL.US', market: 'us', price: 210 });
  expect(market.getQuote).toHaveBeenCalledWith('AAPL', 'us');

  expect(extractToolParams({ arguments: { market: 'us' } })).toEqual({ market: 'us' });
  expect(extractToolParams({ symbol: 'AAPL', market: 'us' })).toEqual({ symbol: 'AAPL', market: 'us' });
  expect(extractToolParams({ arguments: { market: 'us' }, extra: true })).toEqual({ arguments: { market: 'us' }, extra: true });
  expect(extractToolParams(undefined)).toEqual({});
});
