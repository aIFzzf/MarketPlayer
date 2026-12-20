import { mockOrderStorage, orderWrites, expectDeliveryWrite } from './fixtures/order-storage';
jest.mock('../src/services/trading/preview-store', () => jest.requireActual('./fixtures/preview-store'));
import { verifyQueuedIntent } from '../src/services/trading/queued-intent';
import { previewOrder } from '../src/services/trading/order-preview';
import { getLongbridgeOrderMode } from '../src/services/longbridge/connection';
import { getQuantityRule } from '../src/services/trading/quantity';
import { confirmDeliveryOrder, placeDirectOrder as submitDirectOrder, ignoreDelivery, abandonDelivery, cancelEntryOrder, closeProtection } from '../src/services/trading/orders';
import * as db from '../src/db/queries';
import { queryOne, withSessionLock } from '../src/db/postgres';
import { config } from '../src/config';
import { getBrokerAdapter } from '../src/services/broker';
import { TradeError } from '../src/services/trading/validation';
import * as marketData from '../src/services/market-data';
import { checkRisk } from '../src/services/risk/engine';
import { slTpEngine } from '../src/services/sl-tp/engine';
import { publishTradingEvent } from '../src/services/notification/events';
import { acquireDistributedLock, releaseDistributedLock } from '../src/utils/idempotency';
import { User } from '../src/models/user';
import { Signal, SignalDelivery, RiskCheckResult } from '../src/models/signal';
import { Order, PositionProtection } from '../src/models/order';

jest.mock('../src/services/longbridge/connection', () => ({ getLongbridgeCredentials: jest.fn(async () => null), getLongbridgeOrderMode: jest.fn(async () => config.LONGBRIDGE_ORDER_MODE) }));
jest.mock('../src/config', () => ({ config: { PREFERRED_BROKER: 'longbridge', LONGBRIDGE_ORDER_MODE: 'A', COLD_START_MODE: false } }));
jest.mock('../src/db/queries', () => ({ getBrokerAccount: jest.fn(), getUserById: jest.fn(), getDelivery: jest.fn(), getSignal: jest.fn(), getManualPositions: jest.fn(),
  createSignal: jest.fn(), createSignalDelivery: jest.fn(), createOrder: jest.fn(), updateDeliveryStatus: jest.fn(),
  getOrder: jest.fn(), getPositionProtection: jest.fn(),
}));
jest.mock('../src/db/postgres', () => ({ withSessionLock: jest.fn(), queryOne: jest.fn(), transaction: jest.fn() }));
jest.mock('../src/services/trading/quantity', () => ({ ...jest.requireActual('../src/services/trading/quantity'), getQuantityRule: jest.fn() }));
jest.mock('../src/services/broker', () => ({ getBrokerAdapter: jest.fn() }));
jest.mock('../src/services/market-data', () => ({ getLatestPrice: jest.fn(), getSecurityInfo: jest.fn() }));
jest.mock('../src/services/risk/engine', () => ({ checkRisk: jest.fn() }));
jest.mock('../src/services/sl-tp/engine', () => ({ slTpEngine: { createProtection: jest.fn(), poll: jest.fn(), handleOrderUpdate: jest.fn(), closePositionNow: jest.fn() } }));
jest.mock('../src/services/notification/events', () => ({ publishTradingEvent: jest.fn() }));
jest.mock('../src/utils/idempotency', () => ({ acquireDistributedLock: jest.fn(), releaseDistributedLock: jest.fn() }));
jest.mock('../src/utils/logger', () => ({ logger: { warn: jest.fn() } }));

async function placeDirectOrder(userId: string, input: Parameters<typeof submitDirectOrder>[1]) {
  const preview = await previewOrder(userId, input);
  return submitDirectOrder(userId, { ...input, previewToken: preview.previewToken, confirmed: true });
}

let testClock = Date.now();
afterEach(() => { jest.restoreAllMocks(); });
const user = { id: 'user', isActive: true, riskPreference: 'balanced' } as User;
const signal = { id: 'signal', symbol: 'AAPL', market: 'us', direction: 'long', suggestedPositionPct: 5,
  stopLossPct: 4, takeProfitPct: 10, trailingStopPct: 2, status: 'sent', expiresAt: new Date(Date.now() + 3600_000) } as Signal;
const delivery = { id: 'delivery', userId: user.id, signalId: signal.id, status: 'pending', orderToken: 'token' } as SignalDelivery;
const risk = { projectedSinglePositionPct: 5, projectedTotalPositionPct: 5, status: 'pass', warningMessages: [], blockReasons: [] } as unknown as RiskCheckResult;
const snapshot = { broker: 'longbridge', totalAssets: 100000, availableCash: 50000, positions: [], totalPositionPct: 0, fetchedAt: new Date(), source: 'live' as const };
const entry = { id: 'entry', deliveryId: delivery.id, userId: user.id, broker: 'longbridge', symbol: 'AAPL', market: 'us',
  direction: 'buy', quantity: 50, referencePrice: 100, status: 'pending', orderRole: 'entry', retryCount: 0 } as Order;
const adapter = { broker: 'longbridge' as const, executeOrder: jest.fn(), cancelOrder: jest.fn(), orderDetail: jest.fn(),
  getAccountSnapshot: jest.fn(), getAccountSnapshotForOrder: jest.fn(), invalidatePositionCache: jest.fn() };
const lockQuery = jest.fn();

beforeEach(() => {
  jest.resetAllMocks();
  jest.mocked(getLongbridgeOrderMode).mockImplementation(async () => config.LONGBRIDGE_ORDER_MODE);
  jest.spyOn(Date, 'now').mockReturnValue(testClock += 11_000);
  signal.expiresAt = new Date(testClock + 3600_000);
  jest.mocked(getQuantityRule).mockResolvedValue({ step: 1, note: 'Test lot' });
  jest.mocked(db.getBrokerAccount).mockImplementation(async (_id, broker) => ({ id: 'account', isActive: true, broker, encryptedCredentials: '' } as never));
  config.LONGBRIDGE_ORDER_MODE = 'A'; config.COLD_START_MODE = false;
  jest.mocked(acquireDistributedLock).mockResolvedValue(true);
  jest.mocked(releaseDistributedLock).mockResolvedValue(undefined);
  jest.mocked(db.getUserById).mockResolvedValue(user);
  jest.mocked(db.getDelivery).mockResolvedValue({ ...delivery });
  jest.mocked(db.getSignal).mockResolvedValue({ ...signal });
  jest.mocked(db.getManualPositions).mockResolvedValue([]);
  jest.mocked(db.createSignal).mockResolvedValue(signal);
  jest.mocked(db.createSignalDelivery).mockResolvedValue(delivery);
  jest.mocked(db.createOrder).mockImplementation(async input => ({ ...entry, ...input }));
  jest.mocked(queryOne).mockImplementation(async sql => sql.startsWith('UPDATE') ? { ...delivery, status: 'confirmed' } : null);
  jest.mocked(getBrokerAdapter).mockReturnValue(adapter);
  adapter.getAccountSnapshotForOrder.mockImplementation(async () => ({ ...snapshot, broker: jest.mocked(getBrokerAdapter).mock.results.at(-1)?.value?.broker ?? 'longbridge' }));
  adapter.invalidatePositionCache.mockResolvedValue(undefined);
  mockOrderStorage(lockQuery);
  adapter.executeOrder.mockResolvedValue({ success: true, mode: 'A', brokerOrderId: 'broker-entry', orderStatus: 'submitted' });
  jest.mocked(marketData.getLatestPrice).mockResolvedValue(100);
  jest.mocked(marketData.getSecurityInfo).mockResolvedValue(null);
  jest.mocked(checkRisk).mockResolvedValue(risk);
  jest.mocked(slTpEngine.poll).mockResolvedValue(undefined);
});

it('confirms with protection persisted before submission, invalidates cache and publishes scoped events', async () => {
  const placed = await confirmDeliveryOrder(user.id, delivery.id, { stopLossPct: 3 });
  expect(placed.status).toBe('submitted');
  expect(withSessionLock).toHaveBeenCalledWith('trading:user', expect.any(Function));
  expect(lockQuery).toHaveBeenCalledWith(expect.stringContaining('pg_advisory_xact_lock'), ['reserve:user:longbridge']);
  expect(queryOne).toHaveBeenCalledWith(expect.stringMatching(/UPDATE signal_deliveries[\s\S]*status IN \('pending', 'order_failed'\)[\s\S]*s.expires_at > NOW\(\)/),
    ['delivery', 'user', 5, false, 'token', false, null, 'token'], expect.objectContaining({ query: lockQuery }));
  expect(slTpEngine.createProtection).toHaveBeenCalledWith(expect.objectContaining({ orderRole: 'entry' }), expect.objectContaining({ stopLossPct: 3, takeProfitPct: 10, trailingStopPct: 2 }));
  expect(jest.mocked(slTpEngine.createProtection).mock.invocationCallOrder[0]).toBeLessThan(adapter.executeOrder.mock.invocationCallOrder[0]);
  expect(adapter.invalidatePositionCache).toHaveBeenCalledWith(user.id);
  expect(publishTradingEvent).toHaveBeenCalledWith('order', expect.objectContaining({ brokerOrderId: 'broker-entry' }), user.id);
  expect(publishTradingEvent).toHaveBeenCalledWith('delivery', expect.objectContaining({ status: 'order_placed' }), user.id);
  expect(releaseDistributedLock).toHaveBeenCalledWith('lock:order:user');
});

it.each([null, { ...user, isActive: false }])('rejects missing or inactive users', async invalid => {
  jest.mocked(db.getUserById).mockResolvedValue(invalid);
  await expect(confirmDeliveryOrder(user.id, delivery.id)).rejects.toMatchObject({ status: 403 });
  expect(adapter.executeOrder).not.toHaveBeenCalled();
});

it.each([null, { ...signal, status: 'expired' }, { ...signal, status: 'cancelled' },
  { ...signal, expiresAt: new Date(0) }, { ...signal, expiresAt: new Date(NaN) }])('rejects unavailable signals (%s)', async invalid => {
  jest.mocked(db.getSignal).mockResolvedValue(invalid as Signal | null);
  await expect(confirmDeliveryOrder(user.id, delivery.id)).rejects.toMatchObject({ status: 409 });
  expect(adapter.executeOrder).not.toHaveBeenCalled();
});

it.each([0, -1, NaN, Infinity])('rejects invalid live account assets %s', async totalAssets => {
  adapter.getAccountSnapshotForOrder.mockResolvedValue({ ...snapshot, totalAssets });
  await expect(confirmDeliveryOrder(user.id, delivery.id)).rejects.toThrow('assets');
  expect(db.createOrder).not.toHaveBeenCalled();
});

it.each([{ positionPct: 0 }, { positionPct: 101 }, { positionPct: NaN }, { stopLossPct: 0 }, { stopLossPct: 100 },
  { takeProfitPct: -1 }, { trailingStopPct: Infinity }, { trailingStopPct: 100 }])('validates option bounds %s before any claim', async input => {
  await expect(confirmDeliveryOrder(user.id, delivery.id, input)).rejects.toThrow();
  expect(queryOne).not.toHaveBeenCalled();
});

it.each([{ suggestedPositionPct: 101 }, { suggestedPositionPct: NaN }, { stopLossPct: 100 }, { takeProfitPct: -1 }, { trailingStopPct: 0 }])('validates inherited signal bounds %s', async invalid => {
  jest.mocked(db.getSignal).mockResolvedValue({ ...signal, ...invalid });
  await expect(confirmDeliveryOrder(user.id, delivery.id)).rejects.toMatchObject({ status: 400 });
  expect(db.createOrder).not.toHaveBeenCalled();
});

it('accepts PostgreSQL decimal percentages and validates adjusted delivery percentages', async () => {
  jest.mocked(db.getDelivery).mockResolvedValue({ ...delivery, adjustedPositionPct: '2.50' as unknown as number });
  await confirmDeliveryOrder(user.id, delivery.id);
  expect(db.createOrder).toHaveBeenCalledWith(expect.objectContaining({ quantity: 25 }), expect.objectContaining({ query: expect.any(Function) }));
  jest.mocked(db.getDelivery).mockResolvedValue({ ...delivery, adjustedPositionPct: -1 });
  await expect(confirmDeliveryOrder(user.id, delivery.id)).rejects.toMatchObject({ status: 400 });
});

it('checks owner and current delivery status', async () => {
  jest.mocked(db.getDelivery).mockResolvedValue({ ...delivery, userId: 'other' });
  await expect(confirmDeliveryOrder(user.id, delivery.id)).rejects.toMatchObject({ status: 404 });
  jest.mocked(db.getDelivery).mockResolvedValue({ ...delivery, status: 'confirmed' });
  await expect(confirmDeliveryOrder(user.id, delivery.id)).rejects.toMatchObject({ status: 409 });
  expect(adapter.executeOrder).not.toHaveBeenCalled();
});

it('rejects an existing entry and a lost atomic claim without submitting', async () => {
  jest.mocked(queryOne).mockResolvedValueOnce(entry);
  await expect(confirmDeliveryOrder(user.id, delivery.id)).rejects.toThrow('already has an order');
  jest.mocked(queryOne).mockImplementation(async sql =>
    sql.includes('clock_timestamp() AS started_at') ? { startedAt: new Date() } : null);
  await expect(confirmDeliveryOrder(user.id, delivery.id)).rejects.toThrow('already handled');
  expect(adapter.executeOrder).not.toHaveBeenCalled();
});

it('blocks risk warnings unless overridden and never overrides blocked risk', async () => {
  jest.mocked(checkRisk).mockResolvedValue({ ...risk, status: 'warning' });
  await expect(confirmDeliveryOrder(user.id, delivery.id)).rejects.toMatchObject({ status: 409 });
  await confirmDeliveryOrder(user.id, delivery.id, { overrideWarning: true });
  jest.mocked(checkRisk).mockResolvedValue({ ...risk, status: 'blocked' });
  await expect(confirmDeliveryOrder(user.id, delivery.id, { overrideWarning: true })).rejects.toMatchObject({ status: 409 });
  expect(adapter.executeOrder).toHaveBeenCalledTimes(1);
});

it('rejects wrong-side SL/TP prices and resolves short-side protection without mutating the signal', async () => {
  await expect(confirmDeliveryOrder(user.id, delivery.id, { stopLossPrice: 105 })).rejects.toMatchObject({ status: 400 });
  await expect(confirmDeliveryOrder(user.id, delivery.id, { takeProfitPrice: 90 })).rejects.toMatchObject({ status: 400 });
  jest.mocked(db.getSignal).mockResolvedValue({ ...signal, direction: 'short' });
  await confirmDeliveryOrder(user.id, delivery.id, { stopLossPrice: 105, takeProfitPrice: 90 });
  const protection = jest.mocked(slTpEngine.createProtection).mock.calls[0][1];
  expect(Number(protection.stopLossPct)).toBeCloseTo(5);
  expect(Number(protection.takeProfitPct)).toBeCloseTo(10);
  expect(signal.stopLossPct).toBe(4);
});

it('validates and atomically claims queued confirmations with token verification', async () => {
  const enqueue = jest.fn(async () => {});
  await expect(confirmDeliveryOrder(user.id, delivery.id, {}, { orderToken: 'wrong', enqueue })).rejects.toThrow('token mismatch');
  const claimed = await confirmDeliveryOrder(user.id, delivery.id, { positionPct: 2 }, { orderToken: 'token', enqueue });
  expect(enqueue).toHaveBeenCalledWith(claimed);
  const queuedIntent = JSON.parse(jest.mocked(queryOne).mock.calls.at(-1)![1]![6]);
  expect(queuedIntent).toMatchObject({ broker: 'longbridge', direction: 'buy', quantity: 20, price: 100 });
  const stored = { ...claimed, queuedIntent };
  await expect(verifyQueuedIntent(stored, signal)).resolves.toEqual(queuedIntent);
  await expect(verifyQueuedIntent(stored, { ...signal, direction: 'short' })).rejects.toThrow('fresh');
  config.PREFERRED_BROKER = 'futu';
  try {
    await expect(verifyQueuedIntent(stored, signal)).rejects.toThrow('fresh');
    await expect(confirmDeliveryOrder(user.id, delivery.id, {}, { orderToken: 'token', enqueue })).rejects.toThrow('direct order preview');
  } finally { config.PREFERRED_BROKER = 'longbridge'; }
  jest.mocked(db.getBrokerAccount).mockResolvedValue({ id: 'changed', isActive: true, broker: 'longbridge' } as never);
  await expect(verifyQueuedIntent(stored, signal)).rejects.toThrow('fresh');
  expect(adapter.executeOrder).not.toHaveBeenCalled();
  expect(db.createOrder).not.toHaveBeenCalled();
});

it.each(['B', 'C'] as const)('does not create automatic protection in Mode %s', async mode => {
  config.LONGBRIDGE_ORDER_MODE = mode;
  await confirmDeliveryOrder(user.id, delivery.id);
  expect(slTpEngine.createProtection).not.toHaveBeenCalled();
});

it('uses the shared validation and protection flow for direct orders', async () => {
  await placeDirectOrder(user.id, { symbol: 'AAPL', market: 'us', direction: 'buy', quantity: 10, stopLossPct: 3 });
  expect(db.createSignal).toHaveBeenCalledWith(expect.objectContaining({ stopLossPct: 3 }), expect.objectContaining({ query: expect.any(Function) }));
  expect(slTpEngine.createProtection).toHaveBeenCalled();
});

it.each([undefined, 'longbridge', 'futu', 'binance'] as const)('routes direct orders to %s and persists the selected broker', async broker => {
  const selected = broker ?? 'longbridge';
  const execution = { ...adapter, broker: selected };
  const prepareOrder = jest.fn().mockResolvedValue(execution);
  jest.mocked(getBrokerAdapter).mockReturnValue({ ...execution, prepareOrder });
  // Order requests default to Longbridge independently of the background worker preference.
  config.PREFERRED_BROKER = 'futu';
  try {
    const placed = await placeDirectOrder(user.id, { broker, symbol: selected === 'binance' ? 'BTC-USD' : 'AAPL',
      market: selected === 'binance' ? 'btc' : 'us', direction: 'buy', quantity: 10 });
    expect(getBrokerAdapter).toHaveBeenCalledWith(selected);
    expect(prepareOrder).toHaveBeenCalledWith(user.id);
    expect(placed.broker).toBe(selected);
    expect(db.createOrder).toHaveBeenCalledWith(expect.objectContaining({ broker: selected }), expect.objectContaining({ query: expect.any(Function) }));
    expect(adapter.executeOrder).toHaveBeenCalledWith(user, expect.objectContaining({ broker: selected }), expect.objectContaining({ confirmed: true }));
    expect(checkRisk).toHaveBeenCalledWith(expect.objectContaining({ accountSnapshot: expect.objectContaining({ ...snapshot, broker: selected }) }));
    if (selected !== 'longbridge') expect(slTpEngine.createProtection).not.toHaveBeenCalled();
  } finally { config.PREFERRED_BROKER = 'longbridge'; }
});

it.each(['longbridge', 'futu', 'binance'] as const)('uses %s for immediate delivery confirmations', async broker => {
  jest.mocked(getBrokerAdapter).mockReturnValue({ ...adapter, broker });
  if (broker === 'binance') jest.mocked(db.getSignal).mockResolvedValue({ ...signal, symbol: 'BTC-USD', market: 'btc' });
  expect((await confirmDeliveryOrder(user.id, delivery.id, { broker })).broker).toBe(broker);
  expect(getBrokerAdapter).toHaveBeenCalledWith(broker);
});

it.each(['futu', 'binance'] as const)('does not claim or persist orders when %s is disconnected', async broker => {
  const prepareOrder = jest.fn().mockRejectedValue(new TradeError(409, `${broker} is not connected`));
  jest.mocked(getBrokerAdapter).mockReturnValue({ ...adapter, broker, prepareOrder, getAccountSnapshotForOrder: jest.fn().mockRejectedValue(new TradeError(409, `${broker} is not connected`)) });
  await expect(placeDirectOrder(user.id, { broker, symbol: 'BTC-USD', market: broker === 'binance' ? 'btc' : 'us',
    direction: 'buy', quantity: 1 })).rejects.toMatchObject({ status: 409, message: expect.stringContaining('reconnect') });
  expect(db.createSignal).not.toHaveBeenCalled();
  expect(queryOne).not.toHaveBeenCalled();
  expect(db.createOrder).not.toHaveBeenCalled();
  expect(adapter.executeOrder).not.toHaveBeenCalled();
});

it.each(['futu', 'binance'] as const)('returns a connection conflict when the %s live read fails', async broker => {
  jest.mocked(getBrokerAdapter).mockReturnValue({ ...adapter, broker });
  adapter.getAccountSnapshotForOrder.mockRejectedValue(new Error('token expired'));
  await expect(placeDirectOrder(user.id, { broker, symbol: 'BTC-USD', market: broker === 'binance' ? 'btc' : 'us',
    direction: 'buy', quantity: 1 })).rejects.toMatchObject({ status: 409, message: expect.stringContaining('reconnect') });
  expect(db.createOrder).not.toHaveBeenCalled();
});

it.each([{ broker: 'invalid' }, { broker: 'binance', market: 'us' }, { broker: 'futu', market: 'btc' }])(
  'rejects invalid broker/market selections before creating orders (%s)', async override => {
    await expect(placeDirectOrder(user.id, { symbol: 'AAPL', market: 'us', direction: 'buy', quantity: 10,
      ...override } as Parameters<typeof placeDirectOrder>[1])).rejects.toThrow();
    expect(db.createOrder).not.toHaveBeenCalled();
    expect(adapter.executeOrder).not.toHaveBeenCalled();
  });

it('rejects queued broker overrides before claiming a delivery', async () => {
  const enqueue = jest.fn();
  await expect(confirmDeliveryOrder(user.id, delivery.id, { broker: 'futu' }, { orderToken: 'token', enqueue }))
    .rejects.toMatchObject({ status: 400 });
  expect(enqueue).not.toHaveBeenCalled();
  expect(queryOne).not.toHaveBeenCalledWith(expect.stringContaining('UPDATE signal_deliveries'), expect.anything());
});

it('uses atomic state transitions for ignore and abandon', async () => {
  jest.mocked(queryOne).mockResolvedValue({ ...delivery, status: 'ignored' });
  await ignoreDelivery(user.id, delivery.id);
  await abandonDelivery(user.id, delivery.id);
  expect(publishTradingEvent).toHaveBeenCalledWith('delivery', expect.objectContaining({ status: 'ignored' }), user.id);
  jest.mocked(queryOne).mockResolvedValue(null);
  await expect(ignoreDelivery(user.id, delivery.id)).rejects.toMatchObject({ status: 409 });
});

it('requires broker confirmation for entry cancellation and refuses protective legs', async () => {
  jest.mocked(db.getOrder).mockResolvedValue({ ...entry, status: 'submitted', executionMode: 'A', version: 1, brokerOrderId: 'broker-entry' });
  adapter.cancelOrder.mockResolvedValue({ success: true });
  adapter.orderDetail.mockResolvedValue({ orderId: 'broker-entry', status: 'submitted', filledQuantity: 0 });
  expect(await cancelEntryOrder(user.id, entry.id)).toMatchObject({ status: 'submitted', cancellationRequested: true });
  expect(orderWrites()).not.toContainEqual(expect.objectContaining({ id: entry.id, status: 'cancelled' }));
  jest.mocked(db.getOrder).mockResolvedValue({ ...entry, orderRole: 'stop_loss' });
  await expect(cancelEntryOrder(user.id, entry.id)).rejects.toMatchObject({ status: 409 });
});

it('delegates manual close to the OCO cancellation barrier after checking ownership/status', async () => {
  jest.mocked(db.getPositionProtection).mockResolvedValue({ id: 'protection', userId: user.id, status: 'active' } as PositionProtection);
  await closeProtection(user.id, 'protection');
  expect(slTpEngine.closePositionNow).toHaveBeenCalledWith('protection');
  jest.mocked(db.getPositionProtection).mockResolvedValue({ userId: 'other', status: 'active' } as PositionProtection);
  await expect(closeProtection(user.id, 'protection')).rejects.toMatchObject({ status: 404 });
});

it('does not submit an unprotected Mode A order if protection persistence fails', async () => {
  jest.mocked(slTpEngine.createProtection).mockRejectedValueOnce(new Error('protection write failed'));
  await expect(confirmDeliveryOrder(user.id, delivery.id)).rejects.toThrow('protection write failed');
  expect(adapter.executeOrder).not.toHaveBeenCalled();
  expect(releaseDistributedLock).toHaveBeenCalledWith('lock:order:user');
});

it('keeps broker acceptance successful when cache invalidation or protection polling fails', async () => {
  adapter.invalidatePositionCache.mockRejectedValueOnce(new Error('cache down'));
  jest.mocked(slTpEngine.poll).mockRejectedValueOnce(new Error('poll failed'));
  await expect(confirmDeliveryOrder(user.id, delivery.id)).resolves.toMatchObject({ status: 'submitted' });
  expect(adapter.executeOrder).toHaveBeenCalledTimes(1);
});

it('refuses a direct preview after a binding change', async () => {
  const input = { symbol: 'AAPL', market: 'us', direction: 'buy', quantity: 5 } as const;
  const { previewToken } = await previewOrder(user.id, input);
  jest.mocked(db.getBrokerAccount).mockResolvedValue({ id: 'other', broker: 'longbridge', isActive: true } as never);
  await expect(submitDirectOrder(user.id, { ...input, previewToken, confirmed: true })).rejects.toThrow('binding changed');
  expect(adapter.executeOrder).not.toHaveBeenCalled();
});

it('retains the confirmed intent when the fast-path enqueue fails', async () => {
  const enqueue = jest.fn().mockRejectedValue(new Error('Redis offline'));
  await expect(confirmDeliveryOrder(user.id, delivery.id, {}, { orderToken: 'token', enqueue }))
    .resolves.toMatchObject({ status: 'confirmed' });
  expect(adapter.executeOrder).not.toHaveBeenCalled();
});

it('marks lost broker replies for reconciliation without resubmitting', async () => {
  adapter.executeOrder.mockRejectedValueOnce(new Error('connection reset'));
  await expect(confirmDeliveryOrder(user.id, delivery.id)).rejects.toThrow('待核对');
  expect(adapter.executeOrder).toHaveBeenCalledTimes(1);
  expect(orderWrites()).toContainEqual(expect.objectContaining({ id: 'entry', status: 'reconciliation', sendState: 'unknown' }));
  expectDeliveryWrite('delivery', 'reconciliation');
});
