import { randomUUID } from 'crypto';
import { config } from '../src/config';
import { describeOrderDb } from './helpers/order-test-db';
import { orderQueue } from '../src/queues/order-queue';
import { recoverOrders } from '../src/services/scheduler/order-recovery';
import { SlTpEngine } from '../src/services/sl-tp/engine';
import { getBrokerAdapter } from '../src/services/broker';
import { query, queryOne } from '../src/db/postgres';
import { getOrder, getPositionProtection, getPositionProtections } from '../src/db/queries';
import type { Order, PositionProtection } from '../src/models/order';
import type { AccountSnapshot } from '../src/models/position';
import { prepareExit, remainingExitQuantity } from '../src/services/trading/exit-reconciliation';
import { orderAccountBinding } from '../src/services/trading/order-mode';
import { sendOrderOnce } from '../src/services/trading/submission';
import { applyOrderUpdate } from '../src/services/trading/order-state';
import { publishTradingEvent } from '../src/services/notification/events';

jest.mock('../src/utils/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock('../src/services/notification/events', () => ({ publishTradingEvent: jest.fn() }));
jest.mock('../src/queues/order-queue', () => ({ orderQueue: { add: jest.fn(), getJob: jest.fn() } }));
jest.mock('../src/services/broker', () => ({ getBrokerAdapter: jest.fn() }));
jest.mock('../src/services/longbridge/connection', () => ({
  getLongbridgeCredentials: jest.fn(async () => ({ orderMode: 'A' })), getLongbridgeOrderMode: jest.fn(async () => 'A'),
}));
jest.mock('../src/services/market-data', () => ({ subscribeQuotes: jest.fn(), getLatestPrice: jest.fn() }));
jest.mock('../src/services/notification/pusher', () => ({ notifyProtectionUpdate: jest.fn() }));
jest.mock('../src/services/news/event', () => ({}));
jest.mock('../src/services/news/utils/rss', () => ({}));

describeOrderDb('O01–O05 committed protective exits', () => {
  const oldColdStart = config.COLD_START_MODE;
  afterAll(() => { config.COLD_START_MODE = oldColdStart; });
  let protection: PositionProtection;
  let entry: Order;
  let binding: string;
  const adapter = {
    broker: 'longbridge' as const,
    getAccountSnapshotForOrder: jest.fn(async () => snapshot()),
    executeOrder: jest.fn(), cancelOrder: jest.fn(), orderDetail: jest.fn(),
    invalidatePositionCache: jest.fn(async () => {}), getAccountSnapshot: jest.fn(),
  };

  function snapshot(quantity = 100): AccountSnapshot {
    return {
      broker: 'longbridge', source: 'live', fetchedAt: new Date(), currency: 'USD',
      availableCash: 10000, totalAssets: 20000, totalPositionPct: 50,
      positions: [{ symbol: 'DEMO.US', market: 'us', quantity, marketValue: quantity * 100, positionPct: 50 }],
    };
  }

  beforeEach(async () => {
    config.COLD_START_MODE = false;
    jest.mocked(getBrokerAdapter).mockReturnValue(adapter);
    adapter.executeOrder.mockReset();
    const userId = randomUUID();
    const signal = randomUUID();
    const delivery = randomUUID();
    await query('INSERT INTO users (id,discord_user_id,discord_username) VALUES ($1,$2,$3)',
      [userId, userId.slice(0, 30), 'isolated']);
    await query(`INSERT INTO signals (id,symbol,market,direction,confidence,reasoning,expires_at)
      VALUES ($1,'DEMO.US','us','long',90,'fixture',NOW()+INTERVAL '1 hour')`, [signal]);
    await query(`INSERT INTO signal_deliveries (id,signal_id,user_id,risk_check_result,status)
      VALUES ($1,$2,$3,'{}','completed')`, [delivery, signal, userId]);
    await query(`INSERT INTO broker_accounts(user_id,broker,encrypted_credentials) VALUES ($1,'longbridge','fixture')`,
      [userId]);
    binding = await orderAccountBinding(userId, 'longbridge', true);
    entry = (await queryOne<Order>(`INSERT INTO orders (delivery_id,user_id,broker,symbol,market,direction,
      quantity,filled_quantity,status,broker_order_id,execution_mode,send_state,account_binding)
      VALUES ($1,$2,'longbridge','DEMO.US','us','buy',100,100,'filled',$3,'A','settled',$4) RETURNING *`,
    [delivery, userId, randomUUID(), binding]))!;
    protection = (await queryOne<PositionProtection>(`INSERT INTO position_protections
      (user_id,entry_order_id,symbol,market,direction,quantity,status,entry_price)
      VALUES ($1,$2,'DEMO.US','us','long',100,'active',100) RETURNING *`, [userId, entry.id]))!;
    jest.clearAllMocks();
  });

  it('keeps overview filters owner-scoped for single statuses, multiple statuses and an empty list', async () => {
    const statuses = ['pending_entry', 'active', 'triggered'] as const;
    expect(await getPositionProtections(entry.userId, 'active')).toHaveLength(1);
    for (const status of [...statuses, 'completed', 'cancelled']) {
      await query('UPDATE position_protections SET status=$2 WHERE id=$1', [protection.id, status]);
      const rows = await getPositionProtections(entry.userId, statuses);
      expect(rows.map(p => p.status)).toEqual(['completed', 'cancelled'].includes(status) ? [] : [status]);
    }
    expect(await getPositionProtections(entry.userId, [])).toHaveLength(0);
    expect(await getPositionProtections(entry.userId)).toHaveLength(1);
    expect(await getPositionProtections(randomUUID())).toHaveLength(0);
  });

  it('atomically binds one exit and allows one sender when two workers race', async () => {
    const attempt = () => prepareExit(protection, entry, 100, binding, snapshot());
    const results = await Promise.allSettled([attempt(), attempt()]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    const [exit] = await query<Order>(`SELECT * FROM orders WHERE protection_id = $1`, [protection.id]);
    expect(exit).toMatchObject({ status: 'pending', sendState: 'prepared', executionMode: 'A' });
    expect(await getPositionProtection(protection.id)).toMatchObject({ status: 'triggered', takeProfitOrderId: exit.id });
    const send = jest.fn(async () => {
      expect(await getOrder(exit.id)).toMatchObject({ sendState: 'sending' });
      return { success: true, mode: 'A' as const, brokerOrderId: 'broker-exit' };
    });
    const outcomes = await Promise.allSettled([sendOrderOnce(exit, send), sendOrderOnce(exit, send)]);
    expect(outcomes.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(await getOrder(exit.id)).toMatchObject({ status: 'submitted', sendState: 'settled' });
  });

  it('commits the pointer before sending and blocks repeated close requests across engines and restarts', async () => {
    const engines = [new SlTpEngine(), new SlTpEngine(), new SlTpEngine()];
    let pointer: PositionProtection | null = null;
    adapter.executeOrder.mockImplementation(async () => {
      pointer = await getPositionProtection(protection.id);
      throw new Error('simulated broker timeout');
    });
    try {
      const results = await Promise.allSettled(engines.slice(0, 2).map(engine => engine.closePositionNow(protection.id)));
      const [exit] = await query<Order>('SELECT * FROM orders WHERE protection_id=$1', [protection.id]);
      expect(exit).toMatchObject({ status: 'reconciliation', sendState: 'unknown' });
      expect(pointer).toMatchObject({ status: 'triggered', takeProfitOrderId: exit.id });
      // A simultaneous caller can observe either the busy lock or the already-committed pending review.
      expect(results.some(result => result.status === 'rejected')).toBe(true);
      for (const result of results) {
        if (result.status === 'rejected') expect(result.reason).toMatchObject({ status: 409 });
        else expect(result.value).toMatchObject({ id: exit.id });
      }
      expect(adapter.executeOrder).toHaveBeenCalledWith(
        expect.anything(), expect.objectContaining({ id: exit.id, quantity: 100, symbol: 'DEMO.US' }), expect.anything(),
      );
      expect(await engines[2].closePositionNow(protection.id)).toMatchObject({ id: exit.id, status: 'reconciliation' });
      expect(await query('SELECT id FROM orders WHERE protection_id=$1', [protection.id])).toHaveLength(1);
      expect(adapter.executeOrder).toHaveBeenCalledTimes(1);
    } finally {
      await Promise.all(engines.map(engine => engine.stop()));
    }
  });

  it('ignores environment and wrong-account push, and projects a matching broker fill once', async () => {
    const engine = new SlTpEngine();
    const exit = await prepareExit(protection, entry, 100, binding, snapshot());
    const orderId = randomUUID();
    await sendOrderOnce(exit, async () => ({ success: true, mode: 'A', brokerOrderId: orderId }));
    jest.clearAllMocks();
    const report = { orderId, status: 'filled' as const, filledQuantity: 100 };
    try {
      await engine.handleOrderUpdate(report);
      await engine.handleOrderUpdate(report, randomUUID());
      expect(await getOrder(exit.id)).toMatchObject({ status: 'submitted' });
      expect(publishTradingEvent).not.toHaveBeenCalled();
      await engine.handleOrderUpdate(report, entry.userId);
      await engine.handleOrderUpdate(report, entry.userId);
      expect(await getPositionProtection(protection.id)).toMatchObject({ status: 'completed', quantity: '0.000000' });
      expect(adapter.invalidatePositionCache).toHaveBeenCalledTimes(1);
      expect(publishTradingEvent).toHaveBeenCalledTimes(2);
      expect(publishTradingEvent).toHaveBeenCalledWith('order', expect.objectContaining({ id: exit.id }), entry.userId);
      expect(publishTradingEvent).toHaveBeenCalledWith('protection', expect.objectContaining({ id: protection.id }), entry.userId);
    } finally { await engine.stop(); }
  });

  it('withholds an unbound legacy close before any adapter access', async () => {
    const engine = new SlTpEngine();
    await query('UPDATE orders SET account_binding=NULL WHERE id=$1', [entry.id]);
    await query('UPDATE broker_accounts SET is_active=false WHERE user_id=$1', [entry.userId]);
    try {
      await expect(engine.closePositionNow(protection.id)).rejects.toMatchObject({ status: 409 });
      expect(getBrokerAdapter).not.toHaveBeenCalled();
      expect(await query('SELECT id FROM orders WHERE protection_id=$1', [protection.id])).toHaveLength(0);
    } finally { await engine.stop(); }
  });

  it('counts fills released after the balance was read but before the adapter finished its snapshot', async () => {
    const engine = new SlTpEngine();
    const intent = randomUUID();
    await query(`INSERT INTO order_reservations (intent_id,delivery_id,user_id,broker,currency,market,
      symbol,direction,reserved_cash,reserved_units) VALUES ($1,$2,$3,'longbridge','USD','us','DEMO.US','sell',0,60)`,
    [intent, entry.deliveryId, entry.userId]);
    adapter.getAccountSnapshotForOrder.mockImplementationOnce(async () => {
      const balance = snapshot(100);
      await query(`UPDATE order_reservations SET released_at=clock_timestamp(),release_reason='filled'
        WHERE intent_id=$1`, [intent]);
      const completion = await queryOne<{ at: Date }>("SELECT clock_timestamp()+INTERVAL '1 second' AS at");
      return { ...balance, fetchedAt: completion!.at };
    });
    try {
      await expect(engine.closePositionNow(protection.id)).rejects.toThrow('Position already reserved');
      expect(adapter.executeOrder).not.toHaveBeenCalled();
      expect(await query('SELECT id FROM orders WHERE protection_id=$1', [protection.id])).toHaveLength(0);
      expect(await getPositionProtection(protection.id)).toMatchObject({ status: 'active', takeProfitOrderId: null });
    } finally { await engine.stop(); }
  });

  it('rolls the exit back if its position cannot be reserved', async () => {
    await expect(prepareExit(protection, entry, 100, binding, snapshot(90))).rejects.toMatchObject({ status: 409 });
    expect(await query('SELECT id FROM orders WHERE protection_id = $1', [protection.id])).toHaveLength(0);
    expect(await query('SELECT intent_id FROM order_reservations WHERE user_id = $1', [entry.userId])).toHaveLength(0);
    expect(await getPositionProtection(protection.id)).toMatchObject({ status: 'active', takeProfitOrderId: null });
  });

  it('retains the binding and reservation on timeout, then settles once against manual evidence', async () => {
    const exit = await prepareExit(protection, entry, 100, binding, snapshot());
    const send = jest.fn(async () => { throw new Error('simulated transport timeout'); });
    await expect(sendOrderOnce(exit, send)).rejects.toMatchObject({ status: 409 });
    const unknown = (await getOrder(exit.id))!;
    expect(unknown).toMatchObject({ status: 'reconciliation', sendState: 'unknown' });
    expect(await getPositionProtection(protection.id)).toMatchObject({ status: 'triggered', takeProfitOrderId: exit.id });
    await expect(prepareExit(protection, entry, 100, binding, snapshot())).rejects.toMatchObject({ status: 409 });
    await expect(sendOrderOnce(exit, send)).rejects.toMatchObject({ status: 409 });
    expect(send).toHaveBeenCalledTimes(1);
    expect(await query('SELECT intent_id FROM order_reservations WHERE intent_id=$1 AND released_at IS NULL',
      [exit.intentId])).toHaveLength(1);
    const options = { evidence: { actorId: entry.userId, reference: 'fixture-receipt' } };
    const settle = () => applyOrderUpdate(unknown, 'cancelled', { filledQuantity: 20 }, options);
    expect(await settle()).toMatchObject({ status: 'cancelled', filledQuantity: '20.000000' });
    jest.clearAllMocks();
    expect(await settle()).toBeNull();
    expect(publishTradingEvent).not.toHaveBeenCalled();
    expect(await query('SELECT * FROM order_reconciliation_log WHERE order_id=$1', [exit.id])).toHaveLength(1);
    expect(await query('SELECT intent_id FROM order_reservations WHERE intent_id=$1 AND released_at IS NOT NULL',
      [exit.intentId])).toHaveLength(1);
    expect(await getPositionProtection(protection.id)).toMatchObject({ status: 'active', quantity: '80.000000' });
    expect(await queryOne('SELECT status FROM signal_deliveries WHERE id=$1', [entry.deliveryId]))
      .toEqual({ status: 'completed' });
  });

  it('keeps an accepted broker ID if the first write fails and reconciles it without sending again', async () => {
    const exit = await prepareExit(protection, entry, 100, binding, snapshot());
    await query(`CREATE FUNCTION fail_acceptance() RETURNS trigger LANGUAGE plpgsql AS $trigger$
      BEGIN
        IF NEW.broker_order_id='accepted-before-db-error' AND NEW.status='submitted' THEN
          RAISE EXCEPTION 'simulated local persistence failure';
        END IF;
        RETURN NEW;
      END; $trigger$`);
    await query('CREATE TRIGGER fail_acceptance BEFORE UPDATE ON orders FOR EACH ROW EXECUTE FUNCTION fail_acceptance()');
    const send = jest.fn(async () => ({ success: true, mode: 'A' as const, brokerOrderId: 'accepted-before-db-error' }));
    try {
      await expect(sendOrderOnce(exit, send)).rejects.toMatchObject({ status: 409 });
      expect(await getOrder(exit.id)).toMatchObject({
        status: 'reconciliation', sendState: 'unknown', brokerOrderId: 'accepted-before-db-error',
      });
      expect(await getPositionProtection(protection.id)).toMatchObject({ status: 'triggered', takeProfitOrderId: exit.id });
    } finally {
      await query('DROP TRIGGER fail_acceptance ON orders');
      await query('DROP FUNCTION fail_acceptance()');
    }
    adapter.orderDetail.mockResolvedValueOnce({ orderId: 'accepted-before-db-error', status: 'filled', filledQuantity: 100 });
    await query('UPDATE orders SET next_poll_at=NOW() WHERE id=$1', [exit.id]);
    await recoverOrders();
    await expect(sendOrderOnce(exit, send)).rejects.toMatchObject({ status: 409 });
    expect(send).toHaveBeenCalledTimes(1);
    expect(await getOrder(exit.id)).toMatchObject({ status: 'filled', filledQuantity: '100.000000' });
    expect(await getPositionProtection(protection.id)).toMatchObject({ status: 'completed', quantity: '0.000000' });
  });

  it('blocks a fresh close when a late fill conflicts with a confirmed cancellation', async () => {
    const exit = await prepareExit(protection, entry, 100, binding, snapshot());
    const accepted = await sendOrderOnce(exit, async () => ({ success: true, mode: 'A', brokerOrderId: 'disputed' }));
    const cancelled = await applyOrderUpdate(accepted, 'cancelled', { filledQuantity: 0 });
    expect(cancelled).toMatchObject({ status: 'cancelled' });
    await applyOrderUpdate(cancelled!, 'filled', { filledQuantity: 100 });
    const active = (await getPositionProtection(protection.id))!;
    await expect(prepareExit(active, entry, 100, binding, snapshot())).rejects.toMatchObject({ status: 409 });
    expect(await query('SELECT id FROM orders WHERE protection_id=$1', [protection.id])).toHaveLength(1);
    expect(await query('SELECT reason FROM order_review_issues WHERE order_id=$1', [exit.id]))
      .toEqual([{ reason: 'conflicting_fill' }]);
    const disputed = (await getOrder(exit.id))!;
    expect(disputed).toMatchObject({ status: 'cancelled', reviewRequired: true, filledQuantity: '0.000000' });
    const resolved = await applyOrderUpdate(disputed, 'cancelled', { filledQuantity: 20 }, {
      evidence: { actorId: entry.userId, reference: 'verified-partial-cancel' },
    });
    expect(resolved).toMatchObject({ status: 'cancelled', reviewRequired: false, filledQuantity: '20.000000' });
    expect(await query('SELECT order_id FROM order_review_issues WHERE order_id=$1 AND resolved_at IS NULL',
      [exit.id])).toHaveLength(0);
    expect(await getPositionProtection(protection.id)).toMatchObject({ status: 'active', quantity: '80.000000' });
  });

  it('never reuses stale prepared or sending intents after recovery', async () => {
    const prepared = await prepareExit(protection, entry, 100, binding, snapshot());
    await query("UPDATE orders SET updated_at=NOW()-INTERVAL '11 minutes' WHERE id=$1", [prepared.id]);
    await recoverOrders();
    expect(await getOrder(prepared.id)).toMatchObject({ status: 'failed', sendState: 'settled' });
    expect(await query("SELECT intent_id FROM order_reservations WHERE intent_id=$1 AND release_reason='failed'",
      [prepared.intentId])).toHaveLength(1);
    const active = (await getPositionProtection(protection.id))!;
    expect(active).toMatchObject({ status: 'active', quantity: '100.000000' });
    const next = await prepareExit(active, entry, 100, binding, snapshot());
    await query(`UPDATE orders SET send_state='sending',version=version+1,
      updated_at=NOW()-INTERVAL '11 minutes' WHERE id=$1`, [next.id]);
    await recoverOrders();
    await recoverOrders();
    expect(await getOrder(next.id)).toMatchObject({ status: 'reconciliation', sendState: 'unknown' });
    expect(await query('SELECT intent_id FROM order_reservations WHERE intent_id=$1 AND released_at IS NULL',
      [next.intentId])).toHaveLength(1);
    expect(orderQueue.add).not.toHaveBeenCalled();
    expect(adapter.executeOrder).not.toHaveBeenCalled();
    const resend = jest.fn();
    await expect(sendOrderOnce(prepared, resend)).rejects.toMatchObject({ status: 409 });
    await expect(sendOrderOnce(next, resend)).rejects.toMatchObject({ status: 409 });
    expect(resend).not.toHaveBeenCalled();
    expect(await getPositionProtection(protection.id)).toMatchObject({ status: 'triggered', takeProfitOrderId: next.id });
  });

  it('sums a confirmed stop and previous exits exactly once, then closes only the residual', async () => {
    const stop = (await queryOne<Order>(`INSERT INTO orders
      (delivery_id,user_id,broker,symbol,market,direction,quantity,filled_quantity,status,broker_order_id,
       order_role,parent_order_id,execution_mode,send_state)
      VALUES ($1,$2,'longbridge','DEMO.US','us','sell',100,30,'cancelled',$3,'stop_loss',$4,'A','settled') RETURNING *`,
    [entry.deliveryId, entry.userId, randomUUID(), entry.id]))!;
    await query('UPDATE position_protections SET stop_loss_order_id=$2 WHERE id=$1', [protection.id, stop.id]);
    protection = (await getPositionProtection(protection.id))!;
    expect(await remainingExitQuantity(protection)).toBe(70);
    const first = await prepareExit(protection, entry, 70, binding, snapshot(70));
    const accepted = await sendOrderOnce(first, async () => ({ success: true, mode: 'A', brokerOrderId: 'broker-1' }));
    const partial = await applyOrderUpdate(accepted, 'partial_filled', { filledQuantity: 20 });
    await applyOrderUpdate(partial!, 'cancelled', { filledQuantity: 20 });
    const active = (await getPositionProtection(protection.id))!;
    expect(active).toMatchObject({ status: 'active', quantity: '50.000000' });
    expect(await remainingExitQuantity(active)).toBe(50);
    // Model snapshots before and after the release explicitly. PostgreSQL uses microsecond timestamps.
    const released = (await queryOne<{ releasedAt: Date; reservedUnits: string }>(
      'SELECT released_at,reserved_units FROM order_reservations WHERE intent_id=$1', [first.intentId]))!;
    expect(Number(released.reservedUnits)).toBe(20);
    // The older position cannot cover both the 20-unit fill and the 50-unit residual.
    const oldSnapshot = { ...snapshot(60), fetchedAt: new Date(released.releasedAt.getTime() - 1000) };
    await expect(prepareExit(active, entry, 50, binding, oldSnapshot)).rejects.toMatchObject({ status: 409 });
    const freshSnapshot = { ...snapshot(50), fetchedAt: new Date(released.releasedAt.getTime() + 1000) };
    const next = await prepareExit(active, entry, 50, binding, freshSnapshot);
    await sendOrderOnce(next, async () => ({
      success: true, mode: 'A', brokerOrderId: 'broker-2', orderStatus: 'filled', executedQty: 50,
    }));
    expect(await getPositionProtection(protection.id)).toMatchObject({ status: 'completed', quantity: '0.000000' });
  });
});
