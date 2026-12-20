import { mockOrderStorage, orderWrites, expectDeliveryWrite } from './fixtures/order-storage';
import { queueBinding } from '../src/services/trading/queued-intent';
import { sizeOrder } from '../src/services/trading/validation';
import { stepExecuteOrder } from '../src/queues/steps/order-execute';
import * as db from '../src/db/queries';
import { queryOne } from '../src/db/postgres';
import * as marketData from '../src/services/market-data';
import { getBrokerAdapter } from '../src/services/broker';
import { config } from '../src/config';
import { slTpEngine } from '../src/services/sl-tp/engine';
import { User } from '../src/models/user';
import { Signal, SignalDelivery, RiskCheckResult } from '../src/models/signal';
import { AccountSnapshot } from '../src/models/position';
import { Order } from '../src/models/order';

jest.mock('../src/config', () => ({ config: { PREFERRED_BROKER: 'longbridge', LONGBRIDGE_ORDER_MODE: 'B' } }));
jest.mock('../src/db/queries', () => ({ getBrokerAccount: jest.fn(), createOrder: jest.fn(), updateDeliveryStatus: jest.fn(), }));
jest.mock('../src/db/postgres', () => ({ withSessionLock: jest.fn(), queryOne: jest.fn(), transaction: jest.fn() }));
jest.mock('../src/services/market-data', () => ({ getLatestPrice: jest.fn(), getSecurityInfo: jest.fn() }));
jest.mock('../src/services/broker', () => ({ getBrokerAdapter: jest.fn() }));
jest.mock('../src/services/sl-tp/engine', () => ({ slTpEngine: { createProtection: jest.fn(), poll: jest.fn(async () => {}) } }));
jest.mock('../src/services/notification/pusher', () => ({ notifyOrderRetry: jest.fn(), notifyOrderFailed: jest.fn(), notifyOrderSucceeded: jest.fn() }));
jest.mock('../src/utils/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));

const user = { id: 'user', isActive: true } as User;
const signal = { id: 'signal', symbol: '700.HK', market: 'hk', direction: 'long', suggestedPositionPct: 20, status: 'sent', expiresAt: new Date(Date.now() + 3600_000) } as Signal;
const delivery = { id: 'delivery', userId: 'user', orderToken: 'token', status: 'confirmed' } as SignalDelivery;
const snapshot = { broker: 'longbridge', source: 'live', totalAssets: 100000, currency: 'HKD', positions: [], totalPositionPct: 0, availableCash: 100000, fetchedAt: new Date() } as AccountSnapshot;
const risk = { status: 'pass' } as RiskCheckResult;
const adapter = { broker: 'longbridge' as const, executeOrder: jest.fn(), cancelOrder: jest.fn(),
  invalidatePositionCache: jest.fn(async () => {}), getAccountSnapshot: jest.fn(), getAccountSnapshotForOrder: jest.fn() };

beforeEach(async () => {
  jest.clearAllMocks();
  config.PREFERRED_BROKER = 'longbridge';
  config.LONGBRIDGE_ORDER_MODE = 'B';
  jest.mocked(db.getBrokerAccount).mockResolvedValue({ id: 'id', isActive: true, broker: 'longbridge' } as never);
  delivery.queuedIntent = { broker: 'longbridge', binding: await queueBinding(user.id, 'longbridge'),
    direction: 'buy', price: 32, quantity: 600, symbol: signal.symbol, market: signal.market, expires: +signal.expiresAt };
  jest.mocked(queryOne).mockResolvedValue(null);
  jest.mocked(getBrokerAdapter).mockReturnValue(adapter);
  jest.mocked(marketData.getLatestPrice).mockResolvedValue(32);
  jest.mocked(marketData.getSecurityInfo).mockResolvedValue({ lotSize: 100 } as marketData.SecurityInfo);
  jest.mocked(db.createOrder).mockImplementation(async data => ({ ...data, id: 'entry', status: 'pending', retryCount: 0 } as Order));
  mockOrderStorage();
  adapter.executeOrder.mockResolvedValue({ success: true, mode: 'B', orderStatus: 'handoff', deepLink: 'longbridge://order' });
});

it.each([
  ['hk', 100, 600], ['a', 100, 600], ['us', 1, 625],
] as const)('sizes %s orders from price and rounds down to lots of %i', async (market, lot, quantity) => {
  const symbol = market === 'us' ? 'AAPL.US' : market === 'a' ? '600000.SH' : signal.symbol;
  const marketSnapshot = { ...snapshot, currency: market === 'hk' ? 'HKD' : market === 'a' ? 'CNY' : 'USD' };
  const sized = await sizeOrder(symbol, market, marketSnapshot, { positionPct: 20 }, user.id);
  expect(sized.quantity).toBe(quantity);
  await stepExecuteOrder(user, { ...signal, symbol, market }, { ...delivery,
    queuedIntent: { ...delivery.queuedIntent!, symbol, market, quantity } }, marketSnapshot, risk);
  expect(marketData.getLatestPrice).toHaveBeenCalledWith(symbol, market);
  expect(db.createOrder).toHaveBeenCalledWith(expect.objectContaining({ quantity, referencePrice: 32 }), expect.objectContaining({ query: expect.any(Function) }));
  expect(quantity % lot).toBe(0);
  expect(getBrokerAdapter).toHaveBeenCalledWith('longbridge');
});

it('honors actual HK board lots and adjusted percentage', async () => {
  jest.mocked(marketData.getSecurityInfo).mockResolvedValue({ lotSize: 500 } as marketData.SecurityInfo);
  const sized = await sizeOrder(signal.symbol, signal.market, snapshot, { positionPct: 35 }, user.id);
  await stepExecuteOrder(user, signal, { ...delivery, adjustedPositionPct: 35,
    queuedIntent: { ...delivery.queuedIntent!, quantity: sized.quantity } }, snapshot, risk);
  expect(db.createOrder).toHaveBeenCalledWith(expect.objectContaining({ quantity: 1000 }), expect.objectContaining({ query: expect.any(Function) }));
});

it.each([0, -1, NaN, Infinity, null])('fails before creating/submitting an order for invalid price %s', async price => {
  jest.mocked(marketData.getLatestPrice).mockResolvedValue(price);
  await expect(sizeOrder(signal.symbol, signal.market, snapshot, { positionPct: 20 }, user.id)).rejects.toThrow('Reference price');
  expect(db.createOrder).not.toHaveBeenCalled();
  expect(adapter.executeOrder).not.toHaveBeenCalled();
});

it('rejects quantities below a lot', async () => {
  await expect(sizeOrder(signal.symbol, signal.market, { ...snapshot, totalAssets: 100 }, { positionPct: 20 }, user.id)).rejects.toThrow('lot limits');
  expect(adapter.executeOrder).not.toHaveBeenCalled();
});

it('persists deepLink in its dedicated column', async () => {
  await stepExecuteOrder(user, signal, delivery, snapshot, risk);
  expect(orderWrites()).toEqual([expect.objectContaining({
    id: 'entry', status: 'handoff', deepLink: 'longbridge://order', brokerOrderId: undefined, failureMessage: undefined,
  })]);
  expectDeliveryWrite('delivery', 'handoff');
});

it('requires a fresh confirmation after a broker failure and never retries automatically', async () => {
  adapter.executeOrder.mockResolvedValueOnce({ success: false, failureType: 'retryable', failureMessage: 'network' });
  await expect(stepExecuteOrder(user, signal, delivery, snapshot, risk, { attempt: 1, maxAttempts: 3 })).rejects.toThrow('待核对');
  expectDeliveryWrite('delivery', 'reconciliation');
  jest.mocked(queryOne).mockResolvedValue({ id: 'entry', broker: 'longbridge', status: 'failed', failureType: 'retryable' });
  await expect(stepExecuteOrder(user, signal, delivery, snapshot, risk, { attempt: 2, maxAttempts: 3 })).rejects.toThrow('fresh user confirmation');
  expect(adapter.executeOrder).toHaveBeenCalledTimes(1);
});

it('rejects unconfirmed queue deliveries before any broker call', async () => {
  await expect(stepExecuteOrder(user, signal, { ...delivery, status: 'pending' }, snapshot, risk)).rejects.toThrow('confirmation');
  expect(adapter.executeOrder).not.toHaveBeenCalled();
});

it.each(['price_deviation', 'insufficient_funds'])('marks terminal %s failures after the allowed attempt', async failureType => {
  adapter.executeOrder.mockResolvedValue({ success: false, failureType, failureMessage: 'failed' });
  await expect(stepExecuteOrder(user, signal, delivery, snapshot, risk, { attempt: 1, maxAttempts: 3 })).rejects.toThrow('failed');
  expectDeliveryWrite('delivery', 'order_failed');
});

it('never resubmits a broker-accepted entry when a worker resumes', async () => {
  jest.mocked(queryOne).mockResolvedValue({ id: 'entry', broker: 'longbridge', brokerOrderId: 'accepted', status: 'submitted' });
  await stepExecuteOrder(user, signal, delivery, snapshot, risk);
  expect(adapter.executeOrder).not.toHaveBeenCalled();
  expect(queryOne).toHaveBeenCalledWith(expect.stringContaining("status='confirmed' AND order_token=$4"),
    ['delivery','order_placed','user','token','entry','submitted']);
});

it('creates pending protection before Mode A entry submission', async () => {
  config.LONGBRIDGE_ORDER_MODE = 'A';
  delivery.queuedIntent!.binding = await queueBinding(user.id, 'longbridge');
  await stepExecuteOrder(user, signal, delivery, snapshot, risk);
  expect(slTpEngine.createProtection).toHaveBeenCalled();
  expect(jest.mocked(slTpEngine.createProtection).mock.invocationCallOrder[0]).toBeLessThan(adapter.executeOrder.mock.invocationCallOrder[0]);
});

it('requires reconciliation instead of creating a second entry after terminal failure', async () => {
  jest.mocked(queryOne).mockResolvedValue({ id: 'entry', broker: 'longbridge', status: 'failed', failureType: 'insufficient_funds' });
  await expect(stepExecuteOrder(user, signal, delivery, snapshot, risk)).rejects.toThrow('reconciliation');
  expect(db.createOrder).not.toHaveBeenCalled();
  expect(adapter.executeOrder).not.toHaveBeenCalled();
});

it('executes the confirmed limit and quantity without re-pricing', async () => {
  jest.mocked(marketData.getLatestPrice).mockResolvedValue(999);
  await stepExecuteOrder(user, signal, delivery, snapshot, risk);
  expect(marketData.getLatestPrice).not.toHaveBeenCalled();
  expect(adapter.executeOrder).toHaveBeenCalledWith(user, expect.objectContaining({ limitPrice: 32, quantity: 600 }));
});
it('rejects legacy confirmations without pinned terms', async () => {
  await expect(stepExecuteOrder(user, signal, { ...delivery, queuedIntent: null }, snapshot, risk)).rejects.toThrow('fresh');
  expect(adapter.executeOrder).not.toHaveBeenCalled();
});

jest.mock('../src/services/longbridge/connection', () => ({
  getLongbridgeCredentials: jest.fn(async () => ({ appKey: 'test' })),
  getLongbridgeOrderMode: jest.fn(async () => config.LONGBRIDGE_ORDER_MODE),
}));

it('does not replay an entry interrupted before its receipt was persisted', async () => {
  jest.mocked(queryOne).mockResolvedValue({ id: 'entry', broker: 'longbridge', status: 'pending' });
  await expect(stepExecuteOrder(user, signal, delivery, snapshot, risk)).rejects.toThrow('reconciliation');
  expect(adapter.executeOrder).not.toHaveBeenCalled();
});
