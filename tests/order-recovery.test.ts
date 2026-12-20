import { config } from '../src/config';
import { query } from '../src/db/postgres';
import { getBrokerAccount } from '../src/db/queries';
import { orderQueue } from '../src/queues/order-queue';
import { getBrokerAdapter } from '../src/services/broker';
import type { Order } from '../src/models/order';
import { applyOrderUpdate } from '../src/services/trading/order-state';
import { orderAccountBinding } from '../src/services/trading/order-mode';
import { recoverOrders, syncSubmittedOrders } from '../src/services/scheduler/order-recovery';

jest.mock('../src/db/postgres', () => ({ query: jest.fn() }));
jest.mock('../src/db/queries', () => ({ getBrokerAccount: jest.fn() }));
jest.mock('../src/queues/order-queue', () => ({ orderQueue: { add: jest.fn(), getJob: jest.fn() } }));
jest.mock('../src/services/broker', () => ({ getBrokerAdapter: jest.fn() }));
jest.mock('../src/services/trading/order-state', () => ({ applyOrderUpdate: jest.fn() }));
jest.mock('../src/utils/logger', () => ({ logger: { warn: jest.fn(), error: jest.fn() } }));

function claimed(broker: Order['broker'], id: string, symbol: string, market: Order['market'], quantity = 100): Order {
  return {
    id, userId: 'user-' + id, deliveryId: 'delivery-' + id, broker, symbol, market, quantity,
    status: 'submitted', brokerOrderId: 'broker-' + id, filledQuantity: 0, direction: 'buy',
    executionMode: 'A', sendState: 'settled', version: 3, pollLeaseToken: 'lease-' + id,
    createdAt: new Date(), updatedAt: new Date(), retryCount: 0,
  };
}

function mockPoll(rows: Order[]): void {
  jest.mocked(query).mockImplementation(async sql => sql.includes('WITH poll_due') ? rows : []);
}

function mockAdapter(broker: Order['broker']) {
  return {
    broker, getOrderDetail: jest.fn(), invalidatePositionCache: jest.fn(async () => {}),
    getAccountSnapshot: jest.fn(), getAccountSnapshotForOrder: jest.fn(), executeOrder: jest.fn(), cancelOrder: jest.fn(),
  };
}

const oldColdStart = config.COLD_START_MODE;
afterAll(() => { config.COLD_START_MODE = oldColdStart; });

beforeEach(() => {
  config.COLD_START_MODE = false;
  jest.clearAllMocks();
  jest.mocked(getBrokerAccount).mockImplementation(async (userId, broker) => ({
    userId, broker: broker as Order['broker'], isActive: true, id: userId, bindingId: 'binding',
    encryptedCredentials: 'fixture', createdAt: new Date(),
  }));
  jest.mocked(applyOrderUpdate).mockImplementation(async (order, status, fields) => ({ ...order, ...fields, status }));
});

it('leases only undelivered intents and reuses their tokens across Redis failure', async () => {
  const row = { deliveryId: 'id', orderToken: 'token' };
  jest.mocked(query).mockImplementation(async sql => sql.includes('WITH due') ? [row] : []);
  jest.mocked(orderQueue.add).mockRejectedValueOnce(new Error('offline'));
  await recoverOrders();
  await recoverOrders();
  expect(orderQueue.add).toHaveBeenCalledTimes(2);
  for (const call of jest.mocked(orderQueue.add).mock.calls) expect(call).toEqual(['place-order', row, { jobId: 'token' }]);
  expect(query).toHaveBeenCalledWith(expect.stringMatching(/NOT EXISTS .*FROM orders .*order_role = 'entry'[\s\S]*SKIP LOCKED/));
});

function retained(state: string) {
  return { getState: jest.fn().mockResolvedValue(state) } as unknown as Awaited<ReturnType<typeof orderQueue.getJob>>;
}

it.each(['completed', 'failed'])('uses a new lease ID for a retained %s job while preserving the confirmed token', async state => {
  const data = { deliveryId: 'id', orderToken: 'token' };
  let lease = 0;
  jest.mocked(query).mockImplementation(async sql => sql.includes('WITH due') ?
    [{ ...data, dispatchLease: String(++lease) }] : []);
  jest.mocked(orderQueue.getJob).mockResolvedValueOnce(retained(state)).mockResolvedValueOnce(retained(state));
  await recoverOrders();
  await recoverOrders();
  expect(orderQueue.getJob).toHaveBeenCalledWith('token');
  expect(orderQueue.add).toHaveBeenNthCalledWith(1, 'place-order', data, { jobId: 'recovery-id-1' });
  expect(orderQueue.add).toHaveBeenNthCalledWith(2, 'place-order', data, { jobId: 'recovery-id-2' });
  expect(query).toHaveBeenCalledWith(expect.stringMatching(/o.intent_id = d.order_token[\s\S]*SKIP LOCKED[\s\S]*AS dispatch_lease/));
});

it('defers live jobs and ambiguous queue lookups without creating a second job', async () => {
  jest.mocked(query).mockImplementation(async sql => sql.includes('WITH due') ?
    [{ deliveryId: 'id', orderToken: 'token', dispatchLease: '1' }] : []);
  for (const state of ['active', 'waiting', 'delayed', 'unknown']) {
    jest.mocked(orderQueue.getJob).mockResolvedValueOnce(retained(state));
    await recoverOrders();
  }
  jest.mocked(orderQueue.getJob).mockRejectedValueOnce(new Error('Redis unavailable'));
  await recoverOrders();
  expect(orderQueue.add).not.toHaveBeenCalled();
});

it('still reconciles interrupted sends while submissions are paused, without queueing anything', async () => {
  const previous = process.env.MP_PAUSE_ORDER_SUBMISSIONS;
  process.env.MP_PAUSE_ORDER_SUBMISSIONS = 'true';
  try {
    const rows = [
      { ...claimed('longbridge', 'one', '700.HK', 'hk'), status: 'pending', sendState: 'prepared' },
      { ...claimed('longbridge', 'two', '700.HK', 'hk'), status: 'pending', sendState: 'sending' },
    ];
    jest.mocked(query).mockImplementation(async sql => sql.includes("INTERVAL '10 minutes'") ? rows : []);
    await recoverOrders();
    expect(applyOrderUpdate).toHaveBeenCalledWith(rows[0], 'failed', expect.any(Object));
    expect(applyOrderUpdate).toHaveBeenCalledWith(rows[1], 'reconciliation', expect.any(Object));
    expect(query).toHaveBeenCalledWith(expect.stringContaining('WITH poll_due'), [null]);
    expect(query).not.toHaveBeenCalledWith(expect.stringContaining('WITH due'));
    expect(orderQueue.add).not.toHaveBeenCalled();
  } finally {
    if (previous == null) delete process.env.MP_PAUSE_ORDER_SUBMISSIONS;
    else process.env.MP_PAUSE_ORDER_SUBMISSIONS = previous;
  }
});

it('uses the same leased writer across Longbridge, Futu and Binance and invalidates changed positions only', async () => {
  const rows = [
    claimed('longbridge', 'one', '700.HK', 'hk'), claimed('futu', 'two', 'AAPL', 'us'),
    claimed('binance', 'three', 'BTCUSDT', 'btc'), claimed('binance', 'four', 'ETHUSDT', 'btc'),
    claimed('futu', 'five', 'TSLA', 'us'),
  ];
  mockPoll(rows);
  const { getOrderDetail: orderDetail, ...lb } = mockAdapter('longbridge');
  const futu = mockAdapter('futu');
  const binance = mockAdapter('binance');
  orderDetail.mockResolvedValue({ orderId: 'broker-one', status: 'filled', filledQuantity: 100, executedPrice: 380.5 });
  futu.getOrderDetail
    .mockResolvedValueOnce({ orderId: 'broker-two', status: 'partially_filled', filledQuantity: 5, executedPrice: 210 })
    .mockResolvedValueOnce({ orderId: 'broker-five', status: 'rejected', filledQuantity: 0 });
  binance.getOrderDetail
    .mockResolvedValueOnce({ orderId: 'broker-three', status: 'cancelled', filledQuantity: 0 })
    .mockResolvedValueOnce({ orderId: 'broker-four', status: 'expired', filledQuantity: 0 });
  jest.mocked(getBrokerAdapter).mockImplementation(broker => {
    if (broker === 'longbridge') return { ...lb, orderDetail };
    return broker === 'futu' ? futu : binance;
  });
  await recoverOrders();
  expect(orderDetail).toHaveBeenCalledWith('broker-one', 'user-one', { symbol: '700.HK', market: 'hk' });
  expect(futu.getOrderDetail).toHaveBeenCalledWith('user-two', 'broker-two', { symbol: 'AAPL', market: 'us' });
  expect(binance.getOrderDetail).toHaveBeenCalledWith('user-three', 'broker-three', { symbol: 'BTCUSDT', market: 'btc' });
  ['filled', 'partial_filled', 'cancelled', 'cancelled', 'failed'].forEach((status, i) => {
    expect(applyOrderUpdate).toHaveBeenCalledWith(rows[i], status, expect.objectContaining({
      filledQuantity: [100, 5, 0, 0, 0][i],
    }), { leaseToken: rows[i].pollLeaseToken });
  });
  expect(applyOrderUpdate).toHaveBeenCalledTimes(5);
  expect(lb.invalidatePositionCache).toHaveBeenCalledWith('user-one');
  expect(futu.invalidatePositionCache).toHaveBeenCalledWith('user-two');
  expect(futu.invalidatePositionCache).toHaveBeenCalledTimes(1);
  expect(binance.invalidatePositionCache).not.toHaveBeenCalled();
});

it('isolates an adapter outage and records a bounded error code without persisting broker messages', async () => {
  mockPoll([claimed('futu', 'outage', 'AAPL', 'us'), claimed('binance', 'ok', 'BTCUSDT', 'btc', 0.5)]);
  const futu = mockAdapter('futu');
  const binance = mockAdapter('binance');
  futu.getOrderDetail.mockRejectedValue(new Error('private broker message'));
  binance.getOrderDetail.mockResolvedValue({ orderId: 'broker-ok', status: 'filled', filledQuantity: 0.5, executedPrice: 65000 });
  jest.mocked(getBrokerAdapter).mockImplementation(broker => broker === 'futu' ? futu : binance);
  await syncSubmittedOrders();
  expect(query).toHaveBeenCalledWith(expect.stringContaining('SET last_polled_at'), ['outage', 'lease-outage', 'query_failed']);
  expect(applyOrderUpdate).toHaveBeenCalledTimes(1);
  expect(binance.invalidatePositionCache).toHaveBeenCalledWith('user-ok');
});

it('skips a disconnected legacy account while still querying the next active account', async () => {
  mockPoll([claimed('longbridge', 'unbound', 'AAPL', 'us'), claimed('futu', 'other', 'MSFT', 'us')]);
  jest.mocked(getBrokerAccount).mockResolvedValueOnce(null);
  const adapter = mockAdapter('futu');
  jest.mocked(getBrokerAdapter).mockReturnValue(adapter);
  await syncSubmittedOrders();
  expect(getBrokerAdapter).toHaveBeenCalledTimes(1);
  expect(getBrokerAdapter).toHaveBeenCalledWith('futu');
  expect(query).toHaveBeenCalledWith(expect.stringContaining('SET last_polled_at'), ['unbound', 'lease-unbound', 'binding_changed']);
});

it('ignores an account switch while the broker request is in flight', async () => {
  const order = claimed('futu', 'changed', 'AAPL', 'us');
  order.accountBinding = await orderAccountBinding(order.userId, order.broker);
  mockPoll([order]);
  const adapter = mockAdapter('futu');
  adapter.getOrderDetail.mockImplementationOnce(async () => {
    jest.mocked(getBrokerAccount).mockResolvedValueOnce({
      id: 'replacement', broker: order.broker, userId: order.userId, isActive: true,
      encryptedCredentials: 'replacement', createdAt: new Date(),
    });
    return { orderId: 'broker-changed', status: 'filled', filledQuantity: 100 };
  });
  jest.mocked(getBrokerAdapter).mockReturnValue(adapter);
  await syncSubmittedOrders();
  expect(query).toHaveBeenCalledWith(expect.stringContaining('SET last_polled_at'), ['changed', 'lease-changed', 'binding_changed']);
  expect(applyOrderUpdate).not.toHaveBeenCalled();
  expect(adapter.invalidatePositionCache).not.toHaveBeenCalled();
});

it('discards details that return after the timeout without asking the writer or the adapter again', async () => {
  jest.useFakeTimers();
  try {
    mockPoll([claimed('futu', 'slow', 'AAPL', 'us')]);
    let respond!: (value: unknown) => void;
    const adapter = mockAdapter('futu');
    adapter.getOrderDetail.mockImplementation(() => new Promise(resolve => { respond = resolve; }));
    jest.mocked(getBrokerAdapter).mockReturnValue(adapter);
    const pass = syncSubmittedOrders();
    await jest.advanceTimersByTimeAsync(8001);
    await pass;
    expect(query).toHaveBeenCalledWith(expect.stringContaining('SET last_polled_at'), ['slow', 'lease-slow', 'timeout']);
    respond({ orderId: 'broker-slow', status: 'filled', filledQuantity: 100 });
    await jest.advanceTimersByTimeAsync(1);
    expect(applyOrderUpdate).not.toHaveBeenCalled();
    expect(adapter.getOrderDetail).toHaveBeenCalledTimes(1);
  } finally { jest.useRealTimers(); }
});
