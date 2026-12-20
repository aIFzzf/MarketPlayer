import { SlTpEngine } from '../src/services/sl-tp/engine';
import * as db from '../src/db/queries';
import { query, queryOne, transaction } from '../src/db/postgres';
import { getLongbridgeOrderMode } from '../src/services/longbridge/connection';
import { applyOrderUpdate } from '../src/services/trading/order-state';
import { pollOrder } from '../src/services/trading/order-poll';
import { reconcileExitProtection } from '../src/services/trading/exit-reconciliation';
import { getBrokerAdapter } from '../src/services/broker';
import * as marketData from '../src/services/market-data';
import { Order, PositionProtection } from '../src/models/order';
import { User } from '../src/models/user';
import { Signal } from '../src/models/signal';
import { notifyProtectionUpdate } from '../src/services/notification/pusher';
import { logger } from '../src/utils/logger';

jest.mock('../src/config', () => ({ config: { LONGBRIDGE_ORDER_MODE: 'A' } }));
jest.mock('../src/db/queries', () => ({
  createOrder: jest.fn(), getOrder: jest.fn(), getBrokerAccount: jest.fn(), getUserById: jest.fn(), updateDeliveryStatus: jest.fn(),
  createPositionProtection: jest.fn(), getPositionProtection: jest.fn(), getPositionProtectionByEntryOrder: jest.fn(), updatePositionProtection: jest.fn(),
}));
jest.mock('../src/db/postgres', () => ({ query: jest.fn(), queryOne: jest.fn(),
  transaction: jest.fn(), withSessionLock: jest.fn(async (_key: string, run: () => Promise<unknown>) => run()),
}));
jest.mock('../src/services/broker', () => ({ getBrokerAdapter: jest.fn() }));
jest.mock('../src/services/longbridge/connection', () => ({
  getLongbridgeCredentials: jest.fn(async () => ({ orderMode: 'A' })), getLongbridgeOrderMode: jest.fn(),
}));
jest.mock('../src/services/trading/order-state', () => ({ applyOrderUpdate: jest.fn() }));
jest.mock('../src/services/trading/order-poll', () => ({ pollOrder: jest.fn() }));
jest.mock('../src/services/trading/reservations', () => ({
  ...jest.requireActual('../src/services/trading/reservations'),
  reserveOrder: jest.fn(), reservationSnapshotStart: jest.fn(async () => new Date()),
}));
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
  orderRole: 'entry', executionMode: 'A', filledQuantity: 0, version: 0, sendState: 'settled',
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
  jest.mocked(getLongbridgeOrderMode).mockResolvedValue('A');
  jest.mocked(db.getBrokerAccount).mockResolvedValue({
    id: 'account', broker: 'longbridge', userId: 'user', isActive: true, createdAt: new Date(), encryptedCredentials: 'test',
  });
  adapter.getAccountSnapshotForOrder.mockImplementation(async () => ({
    source: 'live', broker: 'longbridge', fetchedAt: new Date(), totalAssets: 10000, availableCash: 10000,
    positions: [{ symbol: '00700.HK', market: 'hk', quantity: protection.direction === 'long' ? 100 : -100 }],
  }));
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
  jest.mocked(db.getUserById).mockResolvedValue({ id: 'user', isActive: true } as User);
  jest.mocked(transaction).mockImplementation(async fn => fn({
    query: async (sql: string, args: unknown[]) => {
      if (sql.includes('UPDATE position_protections')) {
        Object.assign(protection, { takeProfitOrderId: args[0], quantity: args[1], status: 'triggered' });
      }
      return { rowCount: 1 };
    },
  } as never));
  let attempt = 0;
  jest.mocked(db.createOrder).mockImplementation(async data => {
    const order = { ...entry, ...data, id: `local-${data.orderRole}-${++attempt}`, brokerOrderId: undefined, status: 'pending' } as Order;
    orders.set(order.id, order);
    return { ...order };
  });
  // Real SQL, ownership, pause and claim races are covered separately in exit-db.test.ts.
  jest.mocked(query).mockImplementation(async sql => sql.includes('FROM orders o')
    ? [...orders.values()].map(row => ({ ...row })) : [{ ...protection }]);
  jest.mocked(queryOne).mockImplementation(async (sql, params) => {
    if (sql.includes("SET send_state='sending'")) {
      const initial = orders.get(String(params?.[0]));
      if (initial?.sendState !== 'prepared') return null;
      const claiming = { ...initial, sendState: 'sending' as const, version: 1 };
      orders.set(initial.id, claiming);
      return claiming;
    }
    if (sql.includes('position_protections')) {
      if (sql.includes('UPDATE position_protections')) {
        Object.assign(protection, { quantity: params?.[0], status: params?.[1] });
      }
      return { ...protection };
    }
    return [...orders.values()].find(order => order.brokerOrderId === params?.[1]) ?? null;
  });
  jest.mocked(applyOrderUpdate).mockImplementation(async (order, status, fields) => {
    const saved: Order = { ...order, ...fields, status, sendState: status === 'reconciliation' ? 'unknown' : 'settled' };
    orders.set(order.id, saved);
    if (order.orderRole === 'exit') await transaction(client => reconcileExitProtection(client, saved));
    return saved;
  });
  jest.mocked(pollOrder).mockImplementation(async order => {
    const detail = await adapter.orderDetail(order.brokerOrderId, order.userId);
    if (detail.orderId === order.brokerOrderId) await engine.handleOrderUpdate(detail, order.userId);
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
    return { orderId: 'broker-stop_loss', status: 'cancelled', filledQuantity: 0 };
  });
});

afterEach(async () => { await engine.stop(); });

async function activate(legacyStop = true): Promise<void> {
  await engine.handleOrderUpdate({ orderId: 'broker-entry', status: 'filled', executedPrice: 100, filledQuantity: 100 }, 'user');
  // Model a pre-existing broker stop from a legacy account, never a new automatic submission.
  if (legacyStop) {
    protection.stopLossOrderId = 'local-stop_loss';
    orders.set('local-stop_loss', { ...entry, id: 'local-stop_loss', orderRole: 'stop_loss', brokerOrderId: 'broker-stop_loss',
      direction: protection.direction === 'long' ? 'sell' : 'buy', parentOrderId: 'entry', status: 'submitted' });
  }
}

it('creates pending entry protection without submitting an SL before the entry fills', async () => {
  const created = await engine.createProtection(entry, { stopLossPct: 10, takeProfitPct: 20, trailingStopPct: 5 } as Signal);
  expect(created).toMatchObject({ status: 'pending_entry', stopLossPrice: 90, takeProfitPrice: 120, trailingStopPct: 5 });
  expect(adapter.executeOrder).not.toHaveBeenCalled();
  await engine.handleOrderUpdate({ orderId: 'broker-entry', status: 'partial_filled', executedPrice: 100, filledQuantity: 20 }, 'user');
  expect(adapter.executeOrder).not.toHaveBeenCalled();
});

it('warns once per push failure state while OAuth MCP accounts continue polling', async () => {
  const unavailable = new Error('Longbridge API credentials not configured');
  adapter.subscribeOrderUpdates.mockRejectedValue(unavailable);
  for (let i = 0; i < 4; i++) await engine.poll();
  // Never create an unscoped environment subscription.
  expect(adapter.subscribeOrderUpdates.mock.calls.every(([, userId]) => userId === 'user')).toBe(true);
  expect(logger.warn).toHaveBeenCalledTimes(1);
  expect(logger.warn).toHaveBeenCalledWith('SL/TP push unavailable; polling remains enabled', unavailable);
  expect(query).toHaveBeenCalledTimes(4);
  expect(adapter.orderDetail).toHaveBeenCalled();

  const changed = new Error('Push connection timed out');
  adapter.subscribeOrderUpdates.mockRejectedValue(changed);
  await engine.poll();
  await engine.poll();
  expect(logger.warn).toHaveBeenCalledTimes(2);

  // A recovered subscription allows a later failure to be reported again.
  adapter.subscribeOrderUpdates.mockResolvedValue(async () => {});
  await engine.poll();
  await engine.disconnectUserOrderUpdates('user');
  adapter.subscribeOrderUpdates.mockRejectedValue(unavailable);
  await engine.poll();
  await engine.poll();
  expect(logger.warn).toHaveBeenCalledTimes(3);
});

it('activates advisory protection anchored to the fill price without submitting a stop', async () => {
  await engine.handleOrderUpdate({ orderId: 'broker-entry', status: 'filled', executedPrice: 110, filledQuantity: 100 }, 'user');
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
  await engine.handleOrderUpdate({ orderId: 'broker-stop_loss', status: 'filled', executedPrice: 89, filledQuantity: 100 }, 'user');
  expect(protection).toMatchObject({ status: 'triggered', quantity: 0 });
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

it('retains the live stop residual when a subsequent exit cannot be sent', async () => {
  await activate();
  await engine.handleOrderUpdate({ orderId: 'broker-stop_loss', status: 'partial_filled', filledQuantity: 25 }, 'user');
  expect(protection).toMatchObject({ status: 'active', quantity: 75 });
  adapter.orderDetail.mockResolvedValueOnce({ orderId: 'broker-stop_loss', status: 'cancelled', filledQuantity: 30 });
  adapter.getAccountSnapshotForOrder.mockResolvedValueOnce({ source: 'live', broker: 'longbridge', positions: [] });
  await expect(engine.closePosition(protection.id)).rejects.toMatchObject({ status: 409 });
  expect(protection).toMatchObject({ status: 'active', quantity: 70 });
  await engine.handleOrderUpdate({ orderId: 'broker-entry', status: 'filled', filledQuantity: 100 }, 'user');
  expect(protection.quantity).toBe(70);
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

it('refuses a conflicting stop fill, a mismatched broker id, and a previous local overfill', async () => {
  await activate();
  orders.get('local-stop_loss')!.filledQuantity = 30;
  for (const detail of [
    null,
    { orderId: 'broker-stop_loss', status: 'filled', filledQuantity: 90 },
    { orderId: 'broker-stop_loss', status: 'failed', filledQuantity: 30 },
    { orderId: 'broker-stop_loss', status: 'cancelled', filledQuantity: 20 },
    { orderId: 'another-account', status: 'cancelled', filledQuantity: 30 },
    { orderId: 'broker-stop_loss', status: 'cancelled', filledQuantity: 130 },
  ]) {
    adapter.orderDetail.mockResolvedValueOnce(detail);
    await expect(engine.closePosition(protection.id)).rejects.toMatchObject({ status: 409 });
  }
  expect(adapter.executeOrder).not.toHaveBeenCalled();
  expect(db.createOrder).not.toHaveBeenCalled();
});

it('subtracts the stop and a cancelled partial exit only once, even after a duplicate entry fill', async () => {
  await activate();
  adapter.orderDetail.mockResolvedValue({ orderId: 'broker-stop_loss', status: 'cancelled', filledQuantity: 30 });
  await engine.closePosition(protection.id);
  expect(protection.quantity).toBe(70);
  await engine.handleOrderUpdate({ orderId: 'broker-exit', status: 'cancelled', filledQuantity: 20 }, 'user');
  expect(protection).toMatchObject({ status: 'active', quantity: 50 });
  await engine.handleOrderUpdate({ orderId: 'broker-entry', status: 'filled', filledQuantity: 100 }, 'user');
  expect(protection.quantity).toBe(50);
  await engine.closePosition(protection.id);
  expect(adapter.executeOrder).toHaveBeenLastCalledWith(
    expect.anything(), expect.objectContaining({ quantity: 50 }), expect.anything(),
  );
});

it.each(['B', 'C'] as const)('refuses mode %s or a changed account before cancelling stops', async mode => {
  await activate();
  jest.mocked(getLongbridgeOrderMode).mockResolvedValueOnce(mode);
  await expect(engine.closePosition(protection.id)).rejects.toMatchObject({ status: 409 });
  orders.get('entry')!.accountBinding = 'previous-binding';
  await expect(engine.closePosition(protection.id)).rejects.toMatchObject({ status: 409 });
  expect(adapter.orderDetail).not.toHaveBeenCalled();
  expect(adapter.cancelOrder).not.toHaveBeenCalled();
  expect(adapter.executeOrder).not.toHaveBeenCalled();
});

it('does not cancel a stop or submit an exit if the binding disappears during the detail read', async () => {
  await activate();
  adapter.orderDetail.mockImplementationOnce(async () => {
    jest.mocked(db.getBrokerAccount).mockResolvedValue(null);
    return { orderId: 'broker-stop_loss', status: 'submitted', filledQuantity: 0 };
  });
  await expect(engine.closePosition(protection.id)).rejects.toMatchObject({ status: 409 });
  expect(adapter.cancelOrder).not.toHaveBeenCalled();
  expect(adapter.getAccountSnapshotForOrder).not.toHaveBeenCalled();
  expect(adapter.executeOrder).not.toHaveBeenCalled();
});

it('rejects unbound accounts before creating protection, cancelling stops or fetching a system snapshot', async () => {
  await activate();
  jest.mocked(getBrokerAdapter).mockClear();
  jest.mocked(db.getBrokerAccount).mockResolvedValue(null);
  await expect(engine.createProtection(entry, { stopLossPct: 10 } as Signal)).rejects.toMatchObject({ status: 409 });
  await expect(engine.closePosition(protection.id)).rejects.toMatchObject({ status: 409 });
  expect(db.createPositionProtection).not.toHaveBeenCalled();
  expect(getBrokerAdapter).not.toHaveBeenCalled();
  expect(adapter.cancelOrder).not.toHaveBeenCalled();
  expect(adapter.getAccountSnapshotForOrder).not.toHaveBeenCalled();
  expect(adapter.executeOrder).not.toHaveBeenCalled();
});

it('rejects live position mismatch and stale snapshots before creating an exit', async () => {
  await activate(false);
  for (const [source, quantity] of [['live', 90], ['cache', 100], ['live', -100]] as const) {
    adapter.getAccountSnapshotForOrder.mockResolvedValueOnce({
      broker: 'longbridge', source, fetchedAt: new Date(), positions: [{ symbol: '700.HK', market: 'hk', quantity }],
    });
    await expect(engine.closePosition(protection.id)).rejects.toMatchObject({ status: 409 });
  }
  expect(adapter.executeOrder).not.toHaveBeenCalled();
  expect(db.createOrder).not.toHaveBeenCalled();
});

it('prevents a close while a partially filled entry can still grow', async () => {
  await engine.handleOrderUpdate({ orderId: 'broker-entry', status: 'partial_filled', filledQuantity: 20 }, 'user');
  await expect(engine.closePosition(protection.id)).rejects.toMatchObject({ status: 409 });
  expect(adapter.executeOrder).not.toHaveBeenCalled();
});

it('ignores local identifiers for polling, push and automatic protection', async () => {
  const local = { ...entry, brokerOrderId: 'LB-MANUAL-23', executionMode: 'C' as const };
  orders.set('entry', local);
  await expect(engine.createProtection(local, { stopLossPct: 10 } as Signal)).resolves.toBeNull();
  await engine.poll();
  await engine.handleOrderUpdate({ orderId: local.brokerOrderId, status: 'filled', filledQuantity: 100 }, 'user');
  expect(pollOrder).not.toHaveBeenCalled();
  expect(applyOrderUpdate).not.toHaveBeenCalled();
  expect(protection.status).toBe('pending_entry');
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
  await engine.handleOrderUpdate({ orderId: 'broker-exit', status: 'filled', executedPrice: 120, filledQuantity: 100 }, 'user');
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
  await engine.handleOrderUpdate({ orderId: 'broker-entry', status: 'cancelled', executedPrice: 100, filledQuantity: 40 }, 'user');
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

it.each(['timeout', 'disconnect'])('keeps the first exit linked after %s across a restart', async fault => {
  await activate(false);
  if (fault === 'timeout') {
    adapter.executeOrder.mockResolvedValueOnce({
      success: false, mode: 'A', failureType: 'retryable', failureMessage: 'temporary network timeout',
    });
  } else {
    adapter.executeOrder.mockRejectedValueOnce(new Error('socket hang up'));
  }
  await expect(engine.closePosition(protection.id)).rejects.toThrow('待核对');
  expect(protection).toMatchObject({ status: 'triggered', takeProfitOrderId: 'local-exit-1' });
  expect(orders.get('local-exit-1')).toMatchObject({ status: 'reconciliation', sendState: 'unknown' });
  await engine.stop();
  engine = new SlTpEngine();
  await engine.poll();
  await expect(engine.closePosition(protection.id)).resolves.toMatchObject({ id: 'local-exit-1' });
  expect(adapter.executeOrder).toHaveBeenCalledTimes(1);
});

it.each([
  { success: false, mode: 'A', brokerOrderId: 'suspected-acceptance', failureType: 'insufficient_funds' },
  { success: true, mode: 'A' },
])('requires reconciliation when the broker response is ambiguous: %o', async result => {
  await activate(false);
  adapter.executeOrder.mockResolvedValueOnce(result);
  await expect(engine.closePosition(protection.id)).rejects.toMatchObject({ status: 409 });
  const previous = await engine.closePosition(protection.id);
  expect(previous).toMatchObject({ id: 'local-exit-1', status: 'reconciliation', sendState: 'unknown' });
  expect(previous?.brokerOrderId).toBe(result.brokerOrderId);
  expect(adapter.executeOrder).toHaveBeenCalledTimes(1);
  expect(db.updateDeliveryStatus).not.toHaveBeenCalled();
});

it('checks for a disputed earlier exit before attempting to cancel a live stop', async () => {
  await activate();
  orders.set('previous', {
    ...entry, id: 'previous', orderRole: 'exit', direction: 'sell', parentOrderId: entry.id,
    status: 'reconciliation', sendState: 'unknown',
  });
  await expect(engine.closePosition(protection.id)).rejects.toMatchObject({ status: 409 });
  expect(adapter.cancelOrder).not.toHaveBeenCalled();
  expect(adapter.orderDetail).not.toHaveBeenCalled();
  expect(adapter.executeOrder).not.toHaveBeenCalled();
});

it('returns an unsettled exit on repeated close even when an older protection still says active', async () => {
  await activate(false);
  const exit = await engine.closePosition(protection.id);
  protection.status = 'active';
  expect(await engine.closePosition(protection.id)).toMatchObject({ id: exit?.id, status: 'submitted' });
  expect(adapter.executeOrder).toHaveBeenCalledTimes(1);
});

it('allows a new manual close after explicit broker rejection but never retries on a quote', async () => {
  await activate(false);
  adapter.executeOrder.mockResolvedValueOnce({
    success: false, mode: 'A', failureType: 'insufficient_funds', failureMessage: 'rejected',
  });
  await expect(engine.closePosition(protection.id)).rejects.toThrow('rejected');
  expect(protection).toMatchObject({ status: 'active', takeProfitOrderId: 'local-exit-1' });
  await engine.handleQuote(protection.id, 80);
  expect(adapter.executeOrder).toHaveBeenCalledTimes(1);
  await engine.closePosition(protection.id);
  expect(protection).toMatchObject({ status: 'triggered', takeProfitOrderId: 'local-exit-2' });
  expect(adapter.executeOrder).toHaveBeenCalledTimes(2);
});

it('deduplicates repeated quote alerts within cooldown and allows re-alerting after expiry or clear', async () => {
  await activate(false);
  jest.mocked(notifyProtectionUpdate).mockClear();
  const nowSpy = jest.spyOn(Date, 'now');
  try {
    nowSpy.mockReturnValue(1_000_000);
    await engine.handleQuote('protection', 121);
    await engine.handleQuote('protection', 122);
    await engine.handleQuote('protection', 123);
    expect(notifyProtectionUpdate).toHaveBeenCalledTimes(1);
    expect(notifyProtectionUpdate).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'protection' }), 'take_profit', 121);

    // Different trigger kind on the same protection still notifies immediately.
    nowSpy.mockReturnValue(1_005_000);
    await engine.handleQuote('protection', 89);
    await engine.handleQuote('protection', 88);
    expect(notifyProtectionUpdate).toHaveBeenCalledTimes(2);
    expect(notifyProtectionUpdate).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'protection' }), 'stop_loss', 89);

    // After the 5-minute cooldown expires, the same trigger kind notifies again.
    nowSpy.mockReturnValue(1_000_000 + 5 * 60_000);
    await engine.handleQuote('protection', 124);
    expect(notifyProtectionUpdate).toHaveBeenCalledTimes(3);
    expect(notifyProtectionUpdate).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'protection' }), 'take_profit', 124);

    // Clearing cooldowns for this protection allows immediate re-notification.
    engine.clearAlertCooldowns('protection');
    await engine.handleQuote('protection', 125);
    expect(notifyProtectionUpdate).toHaveBeenCalledTimes(4);
  } finally {
    nowSpy.mockRestore();
  }
});

it('deduplicates trailing stop alerts within cooldown', async () => {
  await activate(false);
  protection.trailingStopPct = 10;
  protection.takeProfitPrice = null;
  jest.mocked(notifyProtectionUpdate).mockClear();
  const nowSpy = jest.spyOn(Date, 'now');
  try {
    nowSpy.mockReturnValue(2_000_000);
    await engine.handleQuote('protection', 110);
    await engine.handleQuote('protection', 98);
    nowSpy.mockReturnValue(2_010_000);
    await engine.handleQuote('protection', 97);
    expect(notifyProtectionUpdate).toHaveBeenCalledTimes(1);
    expect(notifyProtectionUpdate).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'protection' }), 'trailing_stop', 98);
  } finally {
    nowSpy.mockRestore();
  }
});

it('activates protection on partial_filled with filledQuantity > 0 and updates protected quantity on subsequent fills', async () => {
  // Partial fill with 0 filledQuantity should NOT activate protection.
  await engine.handleOrderUpdate({ orderId: 'broker-entry', status: 'partial_filled', executedPrice: 100, filledQuantity: 0 }, 'user');
  expect(protection.status).toBe('pending_entry');

  // First partial fill activates protection immediately for the filled quantity.
  await engine.handleOrderUpdate({ orderId: 'broker-entry', status: 'partial_filled', executedPrice: 100, filledQuantity: 30 }, 'user');
  expect(protection).toMatchObject({ status: 'active', quantity: 30, entryPrice: 100, stopLossPrice: 90, takeProfitPrice: 120 });
  expect(notifyProtectionUpdate).toHaveBeenCalledTimes(1);
  expect(notifyProtectionUpdate).toHaveBeenLastCalledWith(expect.objectContaining({ quantity: 30 }), 'activated', undefined);
  expect(db.updateDeliveryStatus).not.toHaveBeenCalledWith('delivery', 'completed');
  expect(marketData.subscribeQuotes).toHaveBeenCalledTimes(1);

  // Subsequent partial fill increases protected quantity without re-sending activated notification.
  await engine.handleOrderUpdate({ orderId: 'broker-entry', status: 'partial_filled', executedPrice: 100, filledQuantity: 70 }, 'user');
  expect(protection).toMatchObject({ status: 'active', quantity: 70, entryPrice: 100 });
  expect(notifyProtectionUpdate).toHaveBeenCalledTimes(1);
  expect(db.updateDeliveryStatus).not.toHaveBeenCalledWith('delivery', 'completed');

  // The order transaction owns delivery. Projection only updates protection quantity and price.
  await engine.handleOrderUpdate({ orderId: 'broker-entry', status: 'filled', executedPrice: 105, filledQuantity: 100 }, 'user');
  expect(protection).toMatchObject({ status: 'active', quantity: 100, entryPrice: 105, stopLossPrice: 94.5, takeProfitPrice: 126 });
  expect(notifyProtectionUpdate).toHaveBeenCalledTimes(1);
  expect(db.updateDeliveryStatus).not.toHaveBeenCalled();
});
