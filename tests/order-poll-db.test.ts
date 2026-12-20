import { randomUUID } from 'crypto';
import { config } from '../src/config';
import { describeOrderDb } from './helpers/order-test-db';
import { query, queryOne } from '../src/db/postgres';
import type { Order } from '../src/models/order';
import { getBrokerAdapter } from '../src/services/broker';
import { publishTradingEvent } from '../src/services/notification/events';
import { pollOrder, syncSubmittedOrders } from '../src/services/trading/order-poll';
import { applyOrderUpdate } from '../src/services/trading/order-state';

jest.mock('../src/utils/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock('../src/services/notification/events', () => ({ publishTradingEvent: jest.fn() }));
jest.mock('../src/services/broker', () => ({ getBrokerAdapter: jest.fn() }));
jest.mock('../src/services/news/event', () => ({}));
jest.mock('../src/services/news/utils/rss', () => ({}));

describeOrderDb('shared order polling leases', () => {
  const oldColdStart = config.COLD_START_MODE;
  afterAll(() => { config.COLD_START_MODE = oldColdStart; });
  let userId: string;
  const adapter = {
    broker: 'futu' as const, getOrderDetail: jest.fn(), invalidatePositionCache: jest.fn(async () => {}),
    getAccountSnapshot: jest.fn(), getAccountSnapshotForOrder: jest.fn(), executeOrder: jest.fn(), cancelOrder: jest.fn(),
  };

  beforeEach(async () => {
    config.COLD_START_MODE = false;
    jest.clearAllMocks();
    jest.mocked(getBrokerAdapter).mockReturnValue(adapter);
    adapter.getOrderDetail.mockReset().mockImplementation(async (_user, orderId) => ({
      orderId, status: 'submitted', filledQuantity: 0,
    }));
    userId = randomUUID();
    await query('INSERT INTO users (id,discord_user_id,discord_username) VALUES ($1,$2,$3)',
      [userId, userId.slice(0, 30), 'poll-test']);
    await query("INSERT INTO broker_accounts(user_id,broker,encrypted_credentials) VALUES ($1,'futu','fixture')",
      [userId]);
  });

  afterEach(async () => {
    await query("UPDATE orders SET next_poll_at=NOW()+INTERVAL '1 day' WHERE user_id=$1", [userId]);
  });

  async function seed(count = 1): Promise<Order[]> {
    return query<Order>(`WITH fixtures AS (
      INSERT INTO signals (symbol,market,direction,confidence,reasoning,expires_at)
      SELECT 'DEMO.US','us','long',90,'fixture',NOW()+INTERVAL '1 hour' FROM generate_series(1,$2)
      RETURNING id
    ), deliveries AS (
      INSERT INTO signal_deliveries (signal_id,user_id,risk_check_result,status)
      SELECT id,$1,'{}','order_placed' FROM fixtures RETURNING id
    ), inserted AS (
      INSERT INTO orders (delivery_id,user_id,broker,symbol,market,direction,quantity,
        status,broker_order_id,execution_mode,send_state,updated_at,intent_id)
      SELECT id,$1,'futu','DEMO.US','us','buy',100,'submitted',gen_random_uuid()::text,'A','settled',
        NOW()-INTERVAL '1 hour',gen_random_uuid() FROM deliveries RETURNING *
    ) SELECT * FROM inserted ORDER BY updated_at,id`, [userId, count]);
  }

  async function state(order: Order) {
    return queryOne(`SELECT status, filled_quantity, review_required, version, updated_at, poll_error, poll_failures, poll_lease_token,
      EXTRACT(EPOCH FROM next_poll_at - last_polled_at)::int AS delay FROM orders WHERE id=$1`, [order.id]);
  }

  it.each([
    ['unchanged', 20], ['empty', 30], ['failed', 30],
  ] as const)('visits the 51st and later orders even when the first 50 are %s', async (response, delay) => {
    const rows = await seed(57);
    if (response === 'empty') adapter.getOrderDetail.mockResolvedValue(null);
    if (response === 'failed') adapter.getOrderDetail.mockRejectedValue(new Error('broker unavailable'));
    await syncSubmittedOrders();
    const seen = () => adapter.getOrderDetail.mock.calls.map(([, id]) => id);
    expect(seen().sort()).toEqual(rows.slice(0, 50).map(row => row.brokerOrderId).sort());
    await syncSubmittedOrders();
    await syncSubmittedOrders();
    expect(seen().sort()).toEqual(rows.map(row => row.brokerOrderId).sort());
    expect(await query(`SELECT id FROM orders WHERE user_id=$1 AND version=0 AND last_polled_at IS NOT NULL
      AND poll_lease_token IS NULL AND poll_lease_until IS NULL
      AND next_poll_at-last_polled_at=$2*INTERVAL '1 second'`, [userId, delay])).toHaveLength(57);
    expect(await state(rows[0])).toMatchObject({ updatedAt: rows[0].updatedAt, status: 'submitted', delay });
    expect(adapter.invalidatePositionCache).not.toHaveBeenCalled();
    expect(publishTradingEvent).not.toHaveBeenCalled();
  });

  it('shares claims between two recovery workers and a single protective poll', async () => {
    const rows = await seed(73);
    await Promise.all([syncSubmittedOrders(), syncSubmittedOrders(), pollOrder(rows[0])]);
    const seen = adapter.getOrderDetail.mock.calls.map(([, id]) => id);
    expect(seen.sort()).toEqual(rows.map(row => row.brokerOrderId).sort());
    expect(await query(`SELECT id FROM orders WHERE user_id=$1 AND
      (poll_lease_token IS NOT NULL OR last_polled_at IS NULL)`, [userId])).toHaveLength(0);
  });

  it('backs off empty, malformed and failed reads, caps the delay, then resets on valid data', async () => {
    const [order] = await seed();
    const orderId = order.brokerOrderId;
    await query("UPDATE orders SET status='partial_filled',filled_quantity=5 WHERE id=$1", [order.id]);
    adapter.getOrderDetail.mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error('private transport details'))
      .mockResolvedValueOnce({ orderId: 'not-this-order', status: 'filled', filledQuantity: 100 })
      .mockResolvedValueOnce({ orderId, status: 'unrecognized', filledQuantity: 10 })
      .mockResolvedValueOnce({ orderId, status: 'filled' })
      .mockResolvedValueOnce({ orderId, status: 'partial_filled', filledQuantity: 2 })
      .mockResolvedValueOnce({ orderId, status: 'partial_filled', filledQuantity: NaN })
      .mockResolvedValueOnce({ orderId, status: 'partial_filled', filledQuantity: 5 });
    const failures = ['empty_response', 'query_failed', 'reference_mismatch', 'unknown_status',
      'invalid_fill', 'regressed_fill', 'invalid_fill', null];
    for (const [attempt, pollError] of failures.entries()) {
      await query('UPDATE orders SET next_poll_at=NOW() WHERE id=$1', [order.id]);
      await syncSubmittedOrders();
      await syncSubmittedOrders();
      expect(await state(order)).toMatchObject({
        status: 'partial_filled', version: 0, updatedAt: order.updatedAt, pollLeaseToken: null,
        pollError, pollFailures: pollError ? Math.min(attempt + 1, 6) : 0,
        delay: pollError ? Math.min(30 * 2 ** attempt, 600) : 20,
      });
    }
    expect(adapter.getOrderDetail).toHaveBeenCalledTimes(failures.length);
    expect(publishTradingEvent).not.toHaveBeenCalled();
  });

  it('keeps cumulative fills and prices when a cancellation reports a lower quantity', async () => {
    const [order] = await seed();
    await query("UPDATE orders SET status='partial_filled',filled_quantity=30,executed_price=120 WHERE id=$1", [order.id]);
    adapter.getOrderDetail.mockResolvedValueOnce({
      orderId: order.brokerOrderId, status: 'cancelled', filledQuantity: 20, executedPrice: 95,
    });
    await syncSubmittedOrders();
    expect(await state(order)).toMatchObject({ status: 'cancelled', filledQuantity: '30.000000', version: 1 });
    expect(await queryOne('SELECT executed_price FROM orders WHERE id=$1', [order.id]))
      .toEqual({ executedPrice: '120.000000' });
    expect(adapter.invalidatePositionCache).not.toHaveBeenCalled();
  });

  it.each([100, 101])('discards late fill %i after its lease expires without changing or flagging the order', async qty => {
    const [order] = await seed();
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const wait = new Promise<void>(resolve => { release = resolve; });
    adapter.getOrderDetail.mockImplementationOnce(async () => {
      entered();
      await wait;
      return { orderId: order.brokerOrderId, status: 'filled', filledQuantity: qty };
    }).mockResolvedValueOnce(null);
    const late = pollOrder(order);
    await started;
    try {
      await query("UPDATE orders SET poll_lease_until=NOW()-INTERVAL '1 second' WHERE id=$1", [order.id]);
      await syncSubmittedOrders();
    } finally {
      release();
      await late;
    }
    expect(await state(order)).toMatchObject({
      status: 'submitted', version: 0, reviewRequired: false, pollLeaseToken: null, pollError: 'empty_response', delay: 30,
    });
    expect(await query('SELECT * FROM order_review_issues WHERE order_id=$1', [order.id])).toHaveLength(0);
    expect(adapter.getOrderDetail).toHaveBeenCalledTimes(2);
    expect(adapter.invalidatePositionCache).not.toHaveBeenCalled();
    expect(publishTradingEvent).not.toHaveBeenCalled();
  });

  it('cannot overwrite a newer push that commits while an order detail is in flight', async () => {
    const [order] = await seed();
    adapter.getOrderDetail.mockImplementationOnce(async () => {
      await applyOrderUpdate(order, 'partial_filled', { filledQuantity: 20 });
      return { orderId: order.brokerOrderId, status: 'cancelled', filledQuantity: 30 };
    });
    await pollOrder(order);
    expect(await state(order)).toMatchObject({ status: 'partial_filled', filledQuantity: '20.000000', version: 1 });
    expect(adapter.invalidatePositionCache).not.toHaveBeenCalled();
    expect(publishTradingEvent).toHaveBeenCalledTimes(1);
  });

  it('filters non-A, local, disputed, fresh and terminal orders before any adapter call', async () => {
    const rows = await seed(11);
    const ids = rows.map(row => row.id);
    await query(`UPDATE orders SET
      execution_mode=CASE id WHEN $1 THEN 'B' WHEN $2 THEN 'C' ELSE 'A' END,
      broker_order_id=CASE id WHEN $3 THEN ' LB-MANUAL-42 ' WHEN $4 THEN 'DEEPLINK-42'
        WHEN $5 THEN NULL ELSE broker_order_id END,
      local_reference=CASE WHEN id=$6 THEN 'local' END,
      updated_at=CASE WHEN id=$7 THEN NOW() ELSE updated_at END,
      status=CASE id WHEN $8 THEN 'filled' WHEN $9 THEN 'reconciliation' ELSE status END,
      account_binding=CASE WHEN id=$10 THEN 'previous-account' END
      WHERE user_id=$11`, [...ids.slice(0, 10), userId]);
    await query(`INSERT INTO order_review_issues (order_id,reason,previous_status)
      VALUES ($1,'conflicting_fill','submitted')`, [ids[10]]);
    await syncSubmittedOrders();
    expect(adapter.getOrderDetail).toHaveBeenCalledTimes(1);
    expect(adapter.getOrderDetail).toHaveBeenCalledWith(userId, rows[8].brokerOrderId, { symbol: 'DEMO.US', market: 'us' });
    expect(await state(rows[9])).toMatchObject({ pollError: 'binding_changed', version: 0 });
    expect(await query('SELECT id FROM orders WHERE user_id=$1 AND last_polled_at IS NULL', [userId])).toHaveLength(9);
  });

  it('records conflicting totals for review and stops polling them', async () => {
    const [order] = await seed();
    adapter.getOrderDetail.mockResolvedValueOnce({ orderId: order.brokerOrderId, status: 'filled', filledQuantity: 101 });
    await syncSubmittedOrders();
    await query('UPDATE orders SET next_poll_at=NOW() WHERE id=$1', [order.id]);
    await syncSubmittedOrders();
    expect(await state(order)).toMatchObject({
      status: 'submitted', filledQuantity: '0.000000', reviewRequired: true, version: 1, pollError: 'conflicting_fill',
    });
    expect(publishTradingEvent).toHaveBeenCalledTimes(1);
    expect(publishTradingEvent).toHaveBeenCalledWith('order', expect.objectContaining({
      id: order.id, status: 'submitted', reviewRequired: true, version: 1,
    }), userId);
    expect(await query('SELECT reason FROM order_review_issues WHERE order_id=$1', [order.id]))
      .toEqual([{ reason: 'conflicting_fill' }]);
    expect(adapter.getOrderDetail).toHaveBeenCalledTimes(1);
    expect(adapter.invalidatePositionCache).not.toHaveBeenCalled();
  });

  it('publishes only the committed fill, refreshes its position once and completes the matching delivery', async () => {
    const [order] = await seed();
    adapter.getOrderDetail.mockResolvedValueOnce({ orderId: order.brokerOrderId, status: 'filled', filledQuantity: 100 });
    await Promise.all([syncSubmittedOrders(), pollOrder(order)]);
    expect(await state(order)).toMatchObject({ status: 'filled', filledQuantity: '100.000000', version: 1 });
    expect(await queryOne('SELECT status FROM signal_deliveries WHERE id=$1', [order.deliveryId]))
      .toEqual({ status: 'completed' });
    expect(adapter.invalidatePositionCache).toHaveBeenCalledTimes(1);
    expect(publishTradingEvent).toHaveBeenCalledWith('order', expect.objectContaining({ id: order.id, status: 'filled' }), userId);
    expect(publishTradingEvent).toHaveBeenCalledWith('delivery', expect.objectContaining({ id: order.deliveryId }), userId);
  });
});
