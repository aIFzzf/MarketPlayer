import { SlTpEngine } from '../src/services/sl-tp/engine';
import * as db from '../src/db/queries';
import { query, queryOne } from '../src/db/postgres';
import { getBrokerAdapter } from '../src/services/broker';
import * as marketData from '../src/services/market-data';
import { Order, PositionProtection } from '../src/models/order';
import { User } from '../src/models/user';
import { Signal } from '../src/models/signal';
import { notifyProtectionUpdate } from '../src/services/notification/pusher';
import { logger } from '../src/utils/logger';

jest.mock('../src/config', () => ({ config: { LONGBRIDGE_ORDER_MODE: 'A' } }));
jest.mock('../src/db/queries', () => ({
  createOrder: jest.fn(), getOrder: jest.fn(), updateOrderStatus: jest.fn(), getUserById: jest.fn(), updateDeliveryStatus: jest.fn(),
  createPositionProtection: jest.fn(), getPositionProtection: jest.fn(), getPositionProtectionByEntryOrder: jest.fn(), updatePositionProtection: jest.fn(),
}));
jest.mock('../src/db/postgres', () => ({ query: jest.fn(), queryOne: jest.fn(),
  transaction: jest.fn(async (fn: (client: { query: jest.Mock }) => Promise<unknown>) => fn({ query: jest.fn() })),
}));
jest.mock('../src/services/broker', () => ({ getBrokerAdapter: jest.fn() }));
jest.mock('../src/services/market-data', () => ({ subscribeQuotes: jest.fn(), getLatestPrice: jest.fn() }));
jest.mock('../src/services/notification/pusher', () => ({ notifyProtectionUpdate: jest.fn() }));
jest.mock('../src/utils/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));

let engine: SlTpEngine;
let protection: PositionProtection;
let orders: Map<string, Order>;
let calls: string[];
const entry: Order = {
  id: 'entry', deliveryId: 'delivery', userId: 'user', broker: 'longbridge', symbol: '700.HK', market: 'hk',
  direction: 'buy', quantity: 100, referencePrice: 100, status: 'submitted', brokerOrderId: 'broker-entry',
  retryCount: 0, createdAt: new Date(), updatedAt: new Date(),
};
const adapter = {
  broker: 'longbridge' as const, executeOrder: jest.fn(), cancelOrder: jest.fn(), orderDetail: jest.fn(),
  subscribeOrderUpdates: jest.fn(), invalidatePositionCache: jest.fn(async () => {}),
  getAccountSnapshot: jest.fn(), getAccountSnapshotForOrder: jest.fn(),
};

beforeEach(() => {
  jest.clearAllMocks();
  adapter.subscribeOrderUpdates.mockReset();
  engine = new SlTpEngine();
  calls = [];
  orders = new Map([['entry', { ...entry }]]);
  protection = {
    id: 'protection', userId: 'user', entryOrderId: 'entry', symbol: '700.HK', market: 'hk', direction: 'long',
    quantity: 100, entryPrice: 100, stopLossPrice: 90, takeProfitPrice: 120, ocoGroupId: 'oco', status: 'pending_entry',
    createdAt: new Date(), updatedAt: new Date(),
  };
  jest.mocked(getBrokerAdapter).mockReturnValue(adapter);
  jest.mocked(db.getPositionProtection).mockImplementation(async () => ({ ...protection }));
  jest.mocked(db.getPositionProtectionByEntryOrder).mockResolvedValue(null);
  jest.mocked(db.createPositionProtection).mockImplementation(async data => ({ ...protection, ...data }));
  jest.mocked(db.updatePositionProtection).mockImplementation(async (_id, data) => { Object.assign(protection, data); });
  jest.mocked(db.getOrder).mockImplementation(async id => { const order = orders.get(id); return order ? { ...order } : null; });
  jest.mocked(db.getUserById).mockResolvedValue({ id: 'user' } as User);
  jest.mocked(db.createOrder).mockImplementation(async data => {
    const order = { ...entry, ...data, id: `local-${data.orderRole}`, brokerOrderId: undefined, status: 'pending' } as Order;
    orders.set(order.id, order);
    return { ...order };
  });
  jest.mocked(db.updateOrderStatus).mockImplementation(async (id, status, extra: Partial<Order> | undefined) => {
    const order = orders.get(id);
    if (order) Object.assign(order, { status }, extra);
  });
  jest.mocked(query).mockImplementation(async () => [{ ...protection }]);
  jest.mocked(queryOne).mockImplementation(async (_sql, params) => {
    return [...orders.values()].find(order => order.brokerOrderId === params?.[1]) ?? null;
  });
  jest.mocked(marketData.subscribeQuotes).mockResolvedValue(async () => {});
  jest.mocked(marketData.getLatestPrice).mockResolvedValue(100);
  adapter.executeOrder.mockImplementation(async (_user, order: Order) => {
    calls.push(`submit:${order.orderRole}`);
    return { success: true, mode: 'A', brokerOrderId: `broker-${order.orderRole}`, orderStatus: 'submitted' };
  });
  adapter.cancelOrder.mockImplementation(async () => { calls.push('cancel:stop'); return { success: true }; });
  adapter.orderDetail.mockImplementation(async () => {
    calls.push('detail:stop');
    return { orderId: 'broker-stop', status: 'cancelled', filledQuantity: 0 };
  });
});

afterEach(async () => { await engine.stop(); });

async function activate(legacyStop = true): Promise<void> {
  await engine.handleOrderUpdate({ orderId: 'broker-entry', status: 'filled', executedPrice: 100, filledQuantity: 100 });
  // Model a pre-existing broker stop from a legacy account, never a new automatic submission.
  if (legacyStop) {
    protection.stopLossOrderId = 'local-stop_loss';
    orders.set('local-stop_loss', { ...entry, id: 'local-stop_loss', orderRole: 'stop_loss', brokerOrderId: 'broker-stop_loss', status: 'submitted' });
  }
}

it('creates pending entry protection without submitting an SL before the entry fills', async () => {
  const created = await engine.createProtection(entry, { stopLossPct: 10, takeProfitPct: 20, trailingStopPct: 5 } as Signal);
  expect(created).toMatchObject({ status: 'pending_entry', stopLossPrice: 90, takeProfitPrice: 120, trailingStopPct: 5 });
  expect(adapter.executeOrder).not.toHaveBeenCalled();
  await engine.handleOrderUpdate({ orderId: 'broker-entry', status: 'partial_filled', executedPrice: 100, filledQuantity: 20 });
  expect(adapter.executeOrder).not.toHaveBeenCalled();
});

it('warns once per push failure state while OAuth MCP accounts continue polling', async () => {
  const unavailable = new Error('Longbridge API credentials not configured');
  adapter.subscribeOrderUpdates.mockRejectedValue(unavailable);
  for (let i = 0; i < 4; i++) await engine.poll();
  // Environment and user subscriptions have independent state, even with identical reasons.
  expect(logger.warn).toHaveBeenCalledTimes(2);
  expect(logger.warn).toHaveBeenCalledWith('SL/TP push unavailable; polling remains enabled', unavailable);
  expect(query).toHaveBeenCalledTimes(4);
  expect(adapter.orderDetail).toHaveBeenCalled();

  const changed = new Error('Push connection timed out');
  adapter.subscribeOrderUpdates.mockRejectedValue(changed);
  await engine.poll();
  await engine.poll();
  expect(logger.warn).toHaveBeenCalledTimes(4);

  // A recovered subscription allows a later failure to be reported again.
  adapter.subscribeOrderUpdates.mockResolvedValue(async () => {});
  await engine.poll();
  await engine.disconnectUserOrderUpdates('user');
  adapter.subscribeOrderUpdates.mockRejectedValue(unavailable);
  await engine.poll();
  await engine.poll();
  expect(logger.warn).toHaveBeenCalledTimes(5);
});

it('activates advisory protection anchored to the fill price without submitting a stop', async () => {
  await engine.handleOrderUpdate({ orderId: 'broker-entry', status: 'filled', executedPrice: 110, filledQuantity: 100 });
  expect(protection).toMatchObject({ status: 'active', entryPrice: 110, stopLossPrice: 99, takeProfitPrice: 132 });
  expect(protection.stopLossOrderId).toBeUndefined();
  expect(adapter.executeOrder).not.toHaveBeenCalled();
  expect(marketData.subscribeQuotes).toHaveBeenCalledWith(['700.HK'], 'hk', expect.any(Function));
  expect(notifyProtectionUpdate).toHaveBeenCalledWith(expect.objectContaining({ entryPrice: 110, stopLossPrice: 99, takeProfitPrice: 132 }), 'activated', undefined);
});

it('notifies on TP and SL quotes without cancelling or submitting any broker order', async () => {
  await activate();
  calls.length = 0;
  await engine.handleQuote('protection', 121);
  expect(calls).toEqual([]);
  expect(protection.status).toBe('active');
  expect(notifyProtectionUpdate).toHaveBeenLastCalledWith(expect.objectContaining({ id: protection.id }), 'take_profit', 121);
  await engine.handleQuote('protection', 89);
  expect(notifyProtectionUpdate).toHaveBeenLastCalledWith(expect.objectContaining({ id: protection.id }), 'stop_loss', 89);
  expect(adapter.executeOrder).not.toHaveBeenCalled();
  expect(adapter.cancelOrder).not.toHaveBeenCalled();
});

it('uses the same cancel-before-exit barrier for manual closes', async () => {
  await activate();
  calls.length = 0;
  adapter.orderDetail.mockResolvedValueOnce({ orderId: 'broker-stop_loss', status: 'submitted', filledQuantity: 0 });
  await engine.closePosition('protection');
  expect(calls).toEqual(['cancel:stop', 'detail:stop', 'submit:exit']);
});

it('withholds the exit if cancellation fails', async () => {
  await activate();
  adapter.orderDetail.mockResolvedValue({ orderId: 'broker-stop_loss', status: 'submitted', filledQuantity: 0 });
  adapter.cancelOrder.mockResolvedValueOnce({ success: false, failureMessage: 'cancel failed' });
  await expect(engine.closePosition('protection')).rejects.toThrow('cancel failed');
  expect(calls).toEqual([]);
  expect(protection.status).toBe('active');
});

it('waits for final cancelled status rather than treating pending-cancel as cancelled', async () => {
  await activate();
  adapter.orderDetail.mockResolvedValueOnce({ orderId: 'broker-stop_loss', status: 'submitted', filledQuantity: 0 })
    .mockResolvedValueOnce({ orderId: 'broker-stop_loss', status: 'submitted', filledQuantity: 0 })
    .mockResolvedValueOnce({ orderId: 'broker-stop_loss', status: 'cancelled', filledQuantity: 0 });
  calls.length = 0;
  await engine.closePosition('protection');
  expect(adapter.orderDetail).toHaveBeenCalledTimes(3);
  expect(calls).toEqual(['cancel:stop', 'submit:exit']);
});

it('handles a broker SL fill cleanly and never submits a competing exit', async () => {
  await activate();
  await engine.handleOrderUpdate({ orderId: 'broker-stop_loss', status: 'filled', executedPrice: 89, filledQuantity: 100 });
  expect(protection.status).toBe('triggered');
  expect(notifyProtectionUpdate).toHaveBeenLastCalledWith(expect.objectContaining({ id: protection.id }), 'stop_loss', 89);
  expect(orders.get('local-stop_loss')).toMatchObject({ status: 'filled', filledQuantity: 100, executedPrice: 89 });
  await engine.handleQuote('protection', 121);
  await engine.closePosition('protection');
  expect(adapter.executeOrder).not.toHaveBeenCalled();
  expect(adapter.cancelOrder).not.toHaveBeenCalled();
});

it('recognizes an SL fill during the cancellation race and withholds the exit', async () => {
  await activate();
  adapter.orderDetail.mockResolvedValueOnce({ orderId: 'broker-stop_loss', status: 'submitted', filledQuantity: 0 })
    .mockResolvedValueOnce({ orderId: 'broker-stop_loss', status: 'filled', filledQuantity: 100, executedPrice: 90 });
  await engine.closePosition('protection');
  expect(protection.status).toBe('triggered');
  expect(adapter.executeOrder).not.toHaveBeenCalled();
});

it('subtracts partial SL fills from the close quantity after cancellation', async () => {
  await activate();
  adapter.orderDetail.mockResolvedValue({ orderId: 'broker-stop_loss', status: 'cancelled', filledQuantity: 30 });
  await engine.closePosition('protection');
  expect(adapter.executeOrder).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.objectContaining({ quantity: 70 }),
    expect.objectContaining({ confirmed: true, preview: expect.objectContaining({ broker: 'longbridge', orderType: 'MO', normalizedQuantity: 70 }) }),
  );
});

it('tracks the trailing high-water mark and notifies on a retracement', async () => {
  await activate();
  protection.trailingStopPct = 10;
  protection.takeProfitPrice = null;
  await engine.handleQuote('protection', 110);
  expect(protection.highWaterMark).toBe(110);
  expect(adapter.executeOrder).not.toHaveBeenCalled();
  await engine.handleQuote('protection', 98);
  expect(adapter.executeOrder).not.toHaveBeenCalled();
  expect(notifyProtectionUpdate).toHaveBeenLastCalledWith(expect.objectContaining({ id: protection.id }), 'trailing_stop', 98);
});

it('supports short protections and reverses the closing side', async () => {
  orders.set('entry', { ...entry, direction: 'sell' });
  protection.direction = 'short';
  protection.stopLossPrice = 110;
  protection.takeProfitPrice = 80;
  await activate();
  expect(adapter.executeOrder).not.toHaveBeenCalled();
  await engine.handleQuote('protection', 79);
  expect(adapter.executeOrder).not.toHaveBeenCalled();
  await engine.closePosition('protection');
  expect(adapter.executeOrder).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.objectContaining({ direction: 'buy' }),
    expect.objectContaining({ confirmed: true, preview: expect.objectContaining({ broker: 'longbridge', direction: 'buy', orderType: 'MO' }) }),
  );
});

it('marks the protection completed when the TP exit fills', async () => {
  await activate();
  await engine.closePosition('protection');
  await engine.handleOrderUpdate({ orderId: 'broker-exit', status: 'filled', executedPrice: 120, filledQuantity: 100 });
  expect(protection.status).toBe('completed');
});

it('recovers pending entry fills and active protections through fallback polling', async () => {
  adapter.orderDetail.mockImplementation(async orderId => orderId === 'broker-entry'
    ? { orderId, status: 'filled', executedPrice: 100, filledQuantity: 100 }
    : { orderId, status: 'submitted', filledQuantity: 0 });
  await engine.poll();
  expect(protection.status).toBe('active');
  expect(marketData.getLatestPrice).toHaveBeenCalledWith('700.HK', 'hk');
});

it('protects a partially filled entry that is then cancelled, using only the executed quantity', async () => {
  await engine.handleOrderUpdate({ orderId: 'broker-entry', status: 'cancelled', executedPrice: 100, filledQuantity: 40 });
  expect(protection.quantity).toBe(40);
  expect(adapter.executeOrder).not.toHaveBeenCalled();
});

it('serializes simultaneous manual/quote closes into one exit', async () => {
  await activate();
  await Promise.all([engine.closePosition('protection'), engine.handleQuote('protection', 121)]);
  expect(adapter.executeOrder).toHaveBeenCalledTimes(1); // Only the explicitly requested manual exit.
});

it('accepts PostgreSQL numeric percentage strings', async () => {
  const result = await engine.createProtection(entry, { stopLossPct: '10', takeProfitPct: '20' } as unknown as Signal);
  expect(result).toMatchObject({ stopLossPrice: 90, takeProfitPrice: 120 });
});

it('drains an in-flight quote subscription during shutdown and immediately releases its late handle', async () => {
  protection.status = 'active';
  let release!: () => void;
  let entered!: () => void;
  const subscribing = new Promise<void>(resolve => { entered = resolve; });
  const pending = new Promise<void>(resolve => { release = resolve; });
  const unsubscribe = jest.fn(async () => {});
  jest.mocked(marketData.subscribeQuotes).mockImplementationOnce(async () => {
    entered();
    await pending;
    return unsubscribe;
  });
  const polling = engine.poll();
  await subscribing;
  let finished = false;
  const stopping = engine.stop().then(() => { finished = true; });
  await new Promise(resolve => setImmediate(resolve));
  expect(finished).toBe(false);
  release();
  await Promise.all([polling, stopping]);
  expect(unsubscribe).toHaveBeenCalledTimes(1);
});

it('drains an in-flight manual close before shutdown resolves', async () => {
  await activate(false);
  let release!: () => void;
  let entered!: () => void;
  const submitting = new Promise<void>(resolve => { entered = resolve; });
  const pending = new Promise<void>(resolve => { release = resolve; });
  adapter.executeOrder.mockImplementationOnce(async () => {
    entered();
    await pending;
    return { success: true, mode: 'A', brokerOrderId: 'broker-stop_loss', orderStatus: 'submitted' };
  });
  const activating = engine.closePosition('protection');
  await submitting;
  let finished = false;
  const stopping = engine.stop().then(() => { finished = true; });
  await new Promise(resolve => setImmediate(resolve));
  expect(finished).toBe(false);
  release();
  await Promise.all([activating, stopping]);
  expect(protection.status).toBe('triggered');
});

it('keeps protection active and retryable when broker exit submission fails transiently', async () => {
  await activate(false);
  adapter.executeOrder.mockResolvedValueOnce({
    success: false, mode: 'A', failureType: 'retryable', failureMessage: 'temporary network timeout',
  });
  await expect(engine.closePosition('protection')).rejects.toThrow('temporary network timeout');
  expect(protection.status).toBe('active');
  expect(protection.takeProfitOrderId).toBeUndefined();

  adapter.executeOrder.mockRejectedValueOnce(new Error('socket hang up'));
  await expect(engine.closePosition('protection')).rejects.toThrow('socket hang up');
  expect(protection.status).toBe('active');
  expect(protection.takeProfitOrderId).toBeUndefined();

  // Subsequent retry succeeds and transitions protection to triggered.
  adapter.executeOrder.mockResolvedValueOnce({
    success: true, mode: 'A', brokerOrderId: 'broker-exit-retry', orderStatus: 'submitted',
  });
  await engine.closePosition('protection');
  expect(protection.status).toBe('triggered');
  expect(protection.takeProfitOrderId).toBeDefined();
});
