import { randomUUID } from 'crypto';
import { createClient } from 'redis';
import { config } from '../src/config';
import { query, queryOne, transaction, withSessionLock } from '../src/db/postgres';
import * as db from '../src/db/queries';
import type { Order } from '../src/models/order';
import type { AccountSnapshot } from '../src/models/position';
import type { SignalDelivery, RiskCheckResult } from '../src/models/signal';
import { orderQueue, orderWorker } from '../src/queues/order-queue';
import { getBrokerAdapter } from '../src/services/broker';
import { previewOrder } from '../src/services/trading/order-preview';
import { orderAccountBinding } from '../src/services/trading/order-mode';
import { applyOrderUpdate } from '../src/services/trading/order-state';
import { sendOrderOnce } from '../src/services/trading/submission';
import { reserveOrder } from '../src/services/trading/reservations';
import { confirmDeliveryOrder, placeDirectOrder, resolveReconciliationOrder, cancelEntryOrder } from '../src/services/trading/orders';
import { recoverOrders } from '../src/services/scheduler/order-recovery';
import { publishTradingEvent } from '../src/services/notification/events';
import { notifyOrderSucceeded, pushOrderNotification } from '../src/services/notification/pusher';
import { getLatestPrice } from '../src/services/market-data';
import { checkRisk } from '../src/services/risk/engine';
import { slTpEngine } from '../src/services/sl-tp/engine';
import { getLongbridgeOrderMode } from '../src/services/longbridge/connection';
import { applyOrderMigration, describeOrderDb } from './helpers/order-test-db';

let mockRedis: ReturnType<typeof createClient>;
jest.mock('../src/db/redis', () => ({ get redisClient() { return mockRedis; } }));
jest.mock('bullmq', () => ({ ...jest.requireActual('bullmq'),
  Queue: class { add = jest.fn(); getJob = jest.fn(); },
  Worker: class { on = jest.fn(); constructor(public name: string, public process: (job: unknown) => Promise<void>) {} },
}));
jest.mock('../src/queues/steps/order-interact', () => ({}));
jest.mock('../src/utils/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock('../src/services/broker', () => ({ getBrokerAdapter: jest.fn() }));
jest.mock('../src/services/longbridge/connection', () => ({
  getLongbridgeCredentials: jest.fn(async () => null), getLongbridgeOrderMode: jest.fn(),
}));
jest.mock('../src/services/market-data', () => ({ getLatestPrice: jest.fn(async () => 10) }));
jest.mock('../src/services/sl-tp/engine', () => ({
  slTpEngine: { createProtection: jest.fn(), projectOrder: jest.fn(), poll: jest.fn(async () => {}) },
}));
jest.mock('../src/services/notification/events', () => ({ publishTradingEvent: jest.fn() }));
jest.mock('../src/services/notification/pusher', () => ({
  notifyOrderSucceeded: jest.fn(), notifyOrderFailed: jest.fn(), pushOrderNotification: jest.fn(),
}));
jest.mock('../src/services/risk/engine', () => ({ checkRisk: jest.fn() }));

const pass = { status: 'pass', blockReasons: [], warningMessages: [], dailyLossPassed: true,
  projectedSinglePositionPct: 1, projectedTotalPositionPct: 1 } as unknown as RiskCheckResult;
const processOrder = (orderWorker as unknown as { process: (job: unknown) => Promise<void> }).process;
const terms = { symbol: 'DEMO.US', market: 'us' as const, direction: 'buy' as const, quantity: 1, entryPrice: 10 };
const jobFor = (d: SignalDelivery) => ({ data: { deliveryId: d.id, orderToken: d.orderToken }, attemptsMade: 0, opts: { attempts: 3 } });
const snapshot = (): AccountSnapshot => ({ broker: 'longbridge', currency: 'USD', source: 'live', fetchedAt: new Date(),
  positions: [], totalAssets: 1000, availableCash: 100, totalPositionPct: 0 });

async function user() {
  const id = randomUUID();
  await query(`INSERT INTO users(id,discord_user_id,discord_username,risk_agreement_signed)
    VALUES($1,$2,'isolated',true)`, [id,id.slice(0,30)]);
  return id;
}
async function signalFor(userId: string) {
  const { id } = (await queryOne<{ id: string }>(`INSERT INTO signals(symbol,market,direction,confidence,
    suggested_position_pct,reasoning,expires_at,status) VALUES('DEMO.US','us','long',90,1,'test',NOW()+INTERVAL '1 hour','sent')
    RETURNING id`))!;
  return db.createSignalDelivery({ signalId: id, userId, orderToken: randomUUID(), sentAt: new Date() });
}
async function orderFor(delivery: SignalDelivery) {
  return (await queryOne<Order>('SELECT * FROM orders WHERE delivery_id=$1', [delivery.id]))!;
}
async function reservation(id: string) {
  return queryOne('SELECT * FROM order_reservations WHERE intent_id=$1', [id]);
}

describeOrderDb('O06–O17, O20 entry recovery with PostgreSQL and Redis', () => {
  let owner: string;
  let delivery: SignalDelivery;
  const original = { pause: process.env.MP_PAUSE_ORDER_SUBMISSIONS, preferred: config.PREFERRED_BROKER, cold: config.COLD_START_MODE };
  const adapter = { broker: 'longbridge' as const, getAccountSnapshotForOrder: jest.fn(), getAccountSnapshot: jest.fn(),
    executeOrder: jest.fn(), orderDetail: jest.fn(), cancelOrder: jest.fn(), invalidatePositionCache: jest.fn(async () => {}) };
  const submit = () => confirmDeliveryOrder(owner, delivery.id, { quantity: 1, entryPrice: 10 });
  const enqueue = () => confirmDeliveryOrder(owner, delivery.id, { quantity: 1, entryPrice: 10 },
    { orderToken: delivery.orderToken, enqueue: async () => { throw new Error('lost queue acknowledgement'); } });

  beforeAll(async () => {
    if (!process.env.MP_TEST_REDIS_SOCKET) throw new Error('Missing isolated Redis socket');
    mockRedis = createClient({ socket: { path: process.env.MP_TEST_REDIS_SOCKET, reconnectStrategy: false } });
    await mockRedis.connect();
    await applyOrderMigration('019_signal_tracking');
  });
  afterAll(async () => {
    if (mockRedis?.isOpen) await mockRedis.quit();
    config.PREFERRED_BROKER = original.preferred;
    config.COLD_START_MODE = original.cold;
  });
  beforeEach(async () => {
    owner = await user();
    await db.upsertBrokerAccount(owner, 'longbridge', randomUUID());
    delivery = await signalFor(owner);
    config.PREFERRED_BROKER = 'longbridge';
    config.COLD_START_MODE = false;
    delete process.env.MP_PAUSE_ORDER_SUBMISSIONS;
    jest.clearAllMocks();
    jest.mocked(getBrokerAdapter).mockReturnValue(adapter);
    jest.mocked(checkRisk).mockResolvedValue(pass);
    jest.mocked(getLongbridgeOrderMode).mockResolvedValue('A');
    adapter.getAccountSnapshotForOrder.mockImplementation(async () => snapshot());
    adapter.executeOrder.mockReset().mockResolvedValue({ success: true, mode: 'A', brokerOrderId: randomUUID(), orderStatus: 'submitted' });
  });
  afterEach(() => {
    if (original.pause === undefined) delete process.env.MP_PAUSE_ORDER_SUBMISSIONS;
    else process.env.MP_PAUSE_ORDER_SUBMISSIONS = original.pause;
  });

  it('O06 rolls back confirmation, reservation and synthetic signal on local failure, consuming the preview once', async () => {
    const preview = await previewOrder(owner, terms);
    const input = { ...terms, confirmed: true, previewToken: preview.previewToken };
    const signals = () => queryOne('SELECT COUNT(*) FROM signals');
    const before = await signals();
    await query("ALTER TABLE orders ADD CONSTRAINT fail_insert CHECK (quantity < 0) NOT VALID");
    try {
      await expect(placeDirectOrder(owner, input)).rejects.toThrow('fail_insert');
      await expect(submit()).rejects.toThrow('fail_insert');
    } finally { await query('ALTER TABLE orders DROP CONSTRAINT fail_insert'); }
    expect(await signals()).toEqual(before);
    expect(await db.getDelivery(delivery.id)).toMatchObject({ status: 'pending' });
    expect(await reservation(delivery.orderToken)).toBeNull();
    await expect(placeDirectOrder(owner, input)).rejects.toMatchObject({ status: 409 });
    expect(adapter.executeOrder).not.toHaveBeenCalled();
    expect(publishTradingEvent).not.toHaveBeenCalled();
  });

  it('O06 resolves a crash before send as unsent without restarting submission', async () => {
    jest.mocked(slTpEngine.createProtection).mockRejectedValueOnce(new Error('worker stopped'));
    await expect(submit()).rejects.toThrow('worker stopped');
    const order = await orderFor(delivery);
    expect(order).toMatchObject({ status: 'pending', sendState: 'prepared' });
    await query("UPDATE orders SET updated_at=NOW()-INTERVAL '11 minutes' WHERE id=$1", [order.id]);
    await Promise.all([recoverOrders(), recoverOrders()]);
    expect(await orderFor(delivery)).toMatchObject({ status: 'failed', version: 1 });
    expect(await reservation(delivery.orderToken)).toMatchObject({ releaseReason: 'failed' });
    expect(adapter.executeOrder).not.toHaveBeenCalled();
  });

  it('O07 quarantines a lost reply and requires current ownership, version and evidence to release the hold', async () => {
    adapter.executeOrder.mockRejectedValueOnce(new Error('reply lost'));
    await expect(submit()).rejects.toMatchObject({ status: 409 });
    const order = await orderFor(delivery);
    expect(order).toMatchObject({ status: 'reconciliation', sendState: 'unknown', version: 2 });
    await recoverOrders();
    await expect(submit()).rejects.toMatchObject({ status: 409 });
    expect(await reservation(delivery.orderToken)).toMatchObject({ releasedAt: null });
    const data = { resolution: 'cancelled' as const, version: 2, evidenceRef: 'receipt 23', filledQuantity: 0 };
    await expect(resolveReconciliationOrder(await user(), order.id, data)).rejects.toMatchObject({ status: 404 });
    await expect(resolveReconciliationOrder(owner, order.id, { ...data, evidenceRef: ' ' })).rejects.toMatchObject({ status: 400 });
    await expect(resolveReconciliationOrder(owner, order.id, { ...data, version: 1 })).rejects.toMatchObject({ status: 409 });
    await resolveReconciliationOrder(owner, order.id, data);
    await expect(resolveReconciliationOrder(owner, order.id, data)).rejects.toMatchObject({ status: 409 });
    expect(await reservation(delivery.orderToken)).toMatchObject({ releaseReason: 'cancelled' });
    expect(await query('SELECT * FROM order_reconciliation_log WHERE order_id=$1', [order.id]))
      .toEqual([expect.objectContaining({ actorId: owner, version: 3, evidenceRef: 'receipt 23' })]);
    expect(adapter.executeOrder).toHaveBeenCalledTimes(1);
  });

  it('O07 keeps an accepted reference when the first receipt transaction rolls back', async () => {
    await query("ALTER TABLE orders ADD CONSTRAINT fail_receipt CHECK (status <> 'submitted') NOT VALID");
    adapter.executeOrder.mockResolvedValueOnce({ success: true, mode: 'A', brokerOrderId: 'real-77' });
    try { await expect(submit()).rejects.toMatchObject({ status: 409 }); }
    finally { await query('ALTER TABLE orders DROP CONSTRAINT fail_receipt'); }
    expect(await orderFor(delivery)).toMatchObject({ status: 'reconciliation', brokerOrderId: 'real-77' });
    expect(await db.getDelivery(delivery.id)).toMatchObject({ status: 'reconciliation' });
    expect(adapter.executeOrder).toHaveBeenCalledTimes(1);
  });

  it('O08 O20 recovers lost enqueue, rejects a duplicate worker and preserves acceptance on a notification error', async () => {
    const confirmed = await enqueue();
    expect(confirmed.queuedIntent).not.toHaveProperty('confirmationCode');
    await recoverOrders();
    expect(orderQueue.add).not.toHaveBeenCalled();
    await query("UPDATE signal_deliveries SET confirmed_at=NOW()-INTERVAL '21 seconds' WHERE id=$1", [delivery.id]);
    await Promise.all([recoverOrders(),recoverOrders()]);
    expect(orderQueue.add).toHaveBeenCalledWith('place-order', jobFor(delivery).data, { jobId: delivery.orderToken });
    expect(orderQueue.add).toHaveBeenCalledTimes(1);
    jest.mocked(notifyOrderSucceeded).mockRejectedValueOnce(new Error('notify unavailable'));
    await Promise.all([processOrder(jobFor(delivery)),processOrder(jobFor(delivery))]);
    await mockRedis.del(`order:token:${delivery.orderToken}`);
    await processOrder(jobFor(delivery));
    await recoverOrders();
    expect(await query('SELECT * FROM orders WHERE delivery_id=$1', [delivery.id])).toHaveLength(1);
    expect(await orderFor(delivery)).toMatchObject({ status: 'submitted', executionMode: 'A' });
    expect(await db.getDelivery(delivery.id)).toMatchObject({ status: 'order_placed' });
    expect(adapter.executeOrder).toHaveBeenCalledTimes(1);
    expect(adapter.executeOrder.mock.calls[0][1]).toMatchObject({ quantity: 1, limitPrice: 10, referencePrice: 10 });
  });

  it('O09 releases only an unsubmitted intent when queue risk is denied', async () => {
    await enqueue();
    jest.mocked(checkRisk).mockResolvedValueOnce({ ...pass, status: 'blocked', blockReasons: ['limit'] });
    await expect(processOrder(jobFor(delivery))).rejects.toThrow('Risk check blocked');
    expect(await db.getDelivery(delivery.id)).toMatchObject({ status: 'order_failed' });
    expect(await reservation(delivery.orderToken)).toMatchObject({ releaseReason: 'not_submitted' });
    expect(adapter.executeOrder).not.toHaveBeenCalled();
  });

  it('O09 keeps binding through token rotation but rejects an account replacement before a send', async () => {
    const old = await orderAccountBinding(owner, 'longbridge');
    const account = (await db.getBrokerAccount(owner, 'longbridge'))!;
    expect(await db.replaceBrokerCredentials(owner,'longbridge',account.encryptedCredentials,randomUUID())).toBe(true);
    expect(await orderAccountBinding(owner, 'longbridge')).toBe(old);
    const preview = await previewOrder(owner, terms);
    await db.upsertBrokerAccount(owner, 'longbridge', randomUUID());
    expect(await orderAccountBinding(owner, 'longbridge')).not.toBe(old);
    await expect(placeDirectOrder(owner, { ...terms, previewToken: preview.previewToken, confirmed: true }))
      .rejects.toMatchObject({ status: 409 });
    expect(adapter.executeOrder).not.toHaveBeenCalled();
  });

  it('O08 reclaims a durable queue confirmation after a crashed worker left a Redis marker', async () => {
    await enqueue();
    await mockRedis.set(`order:token:${delivery.orderToken}`, 'processing', { EX: 600 });
    await processOrder(jobFor(delivery));
    expect(await orderFor(delivery)).toMatchObject({ status: 'submitted' });
    expect(adapter.executeOrder).toHaveBeenCalledTimes(1);
  });

  it('O09 refuses a cancelled signal even when cancellation occurs after the last queue risk check', async () => {
    await enqueue();
    jest.mocked(checkRisk).mockImplementationOnce(async () => {
      await query("UPDATE signals SET status='cancelled' WHERE id=$1", [delivery.signalId]);
      return pass;
    });
    await expect(processOrder(jobFor(delivery))).rejects.toThrow();
    expect(adapter.executeOrder).not.toHaveBeenCalled();
    expect(await orderFor(delivery)).toBeNull();
    expect(await reservation(delivery.orderToken)).toMatchObject({ releaseReason: 'not_submitted' });
  });

  it('O09 cannot access the environment account through an unbound delivery', async () => {
    await query('UPDATE broker_accounts SET is_active=false WHERE user_id=$1', [owner]);
    await expect(submit()).rejects.toMatchObject({ status: 409 });
    expect(adapter.getAccountSnapshotForOrder).not.toHaveBeenCalled();
    expect(adapter.executeOrder).not.toHaveBeenCalled();
  });

  it('O09 rejects MO price injection and revalues market exposure at consumption time', async () => {
    for (const field of ['price','entryPrice']) {
      const input = { orderType: 'MO' as const, [field]: 1, quantity: 50 };
      await expect(confirmDeliveryOrder(owner, delivery.id, input)).rejects.toMatchObject({ status: 400 });
      await expect(confirmDeliveryOrder(owner, delivery.id, input, { orderToken: delivery.orderToken, enqueue: jest.fn() }))
        .rejects.toMatchObject({ status: 400 });
    }
    await confirmDeliveryOrder(owner,delivery.id,{ orderType: 'MO', quantity: 6 },
      { orderToken: delivery.orderToken, enqueue: jest.fn() });
    jest.mocked(getLatestPrice).mockResolvedValueOnce(20);
    await expect(processOrder(jobFor(delivery))).rejects.toThrow('Available funds');
    expect(checkRisk).toHaveBeenLastCalledWith(expect.objectContaining({ suggestedPositionPct: 12 }));
    expect(adapter.executeOrder).not.toHaveBeenCalled();
  });

  it('O10 serializes reservations in PostgreSQL, excludes only its own hold or a verified reflected reference', async () => {
    const d2 = await signalFor(owner);
    const reserve = (d: SignalDelivery, symbol: string, balance = snapshot()) => transaction(client =>
      reserveOrder(client, { ...terms, quantity: 6, broker: 'longbridge', userId: owner, deliveryId: d.id,
        symbol, intentId: d.orderToken }, balance, 6));
    const first = await Promise.allSettled([reserve(delivery,'DEMO.US'), reserve(d2,'OTHER.US')]);
    expect(first.map(x => x.status).sort()).toEqual(['fulfilled','rejected']);
    const [winner, loser, a, b] = first[0].status === 'fulfilled'
      ? [delivery, d2, 'DEMO.US', 'OTHER.US'] as const : [d2, delivery, 'OTHER.US', 'DEMO.US'] as const;
    await reserve(winner, a);
    const row = await db.createOrder({ ...terms, symbol: a, userId: owner, deliveryId: winner.id, quantity: 6,
      broker: 'longbridge', intentId: winner.orderToken, referencePrice: 10 });
    const accepted = (await applyOrderUpdate(row,'submitted',{ brokerOrderId: 'broker-123', executionMode: 'A' }))!;
    await expect(reserve(loser,b,{ ...snapshot(),reflectedBrokerOrderIds:['wrong'] })).rejects.toMatchObject({ status: 409 });
    await expect(reserve(loser,b,{ ...snapshot(),availableCash: 40,reflectedBrokerOrderIds:['broker-123'] }))
      .rejects.toMatchObject({ status: 409 });
    await reserve(loser,b,{ ...snapshot(),availableCash: 60,reflectedBrokerOrderIds:['broker-123'] });
    expect(accepted.status).toBe('submitted');
    expect(await reservation(loser.orderToken)).toMatchObject({ releasedAt: null });
  });

  it('O10 a fill between balance read and snapshot completion cannot double-spend the original 100', async () => {
    const first = await confirmDeliveryOrder(owner,delivery.id,{ quantity: 6, entryPrice: 10 });
    const second = await signalFor(owner);
    adapter.getAccountSnapshotForOrder.mockImplementationOnce(async () => {
      const read = snapshot();
      await applyOrderUpdate(first, 'filled', { filledQuantity: 6 });
      return { ...read, fetchedAt: new Date() };
    });
    await expect(confirmDeliveryOrder(owner,second.id,{ quantity: 6, entryPrice: 10 }))
      .rejects.toThrow('Available funds');
    expect(await db.getDelivery(second.id)).toMatchObject({ status: 'pending' });
    expect(adapter.executeOrder).toHaveBeenCalledTimes(1);
    adapter.getAccountSnapshotForOrder.mockResolvedValueOnce({ ...snapshot(), availableCash: 40 });
    await confirmDeliveryOrder(owner,second.id,{ quantity: 4, entryPrice: 10 });
    expect(adapter.executeOrder).toHaveBeenCalledTimes(2);
  });

  it('O10 retains the unknown hold and releases it only on verified cancellation', async () => {
    adapter.executeOrder.mockRejectedValueOnce(new Error('timeout'));
    await expect(confirmDeliveryOrder(owner,delivery.id,{ quantity: 6, entryPrice: 10 })).rejects.toMatchObject({ status: 409 });
    const unknown = await orderFor(delivery);
    const second = await signalFor(owner);
    await expect(confirmDeliveryOrder(owner,second.id,{ quantity: 6, entryPrice: 10 })).rejects.toThrow('reserved');
    await resolveReconciliationOrder(owner, unknown.id, { resolution: 'cancelled', evidenceRef: 'C-1',
      filledQuantity: 0, version: unknown.version! });
    await confirmDeliveryOrder(owner,second.id,{ quantity: 6, entryPrice: 10 });
    expect(adapter.executeOrder).toHaveBeenCalledTimes(2);
  });

  it('O11 permits one sender for a double click, including concurrent use of one preview', async () => {
    const preview = await previewOrder(owner,terms);
    const confirmed = { ...terms, previewToken: preview.previewToken, confirmed: true };
    const results = await Promise.allSettled([placeDirectOrder(owner,confirmed),placeDirectOrder(owner,confirmed)]);
    expect(results.filter(x => x.status === 'fulfilled')).toHaveLength(1);
    expect(adapter.executeOrder).toHaveBeenCalledTimes(1);
    await expect(placeDirectOrder(owner,confirmed)).rejects.toMatchObject({ status: 409 });
    const entry = adapter.executeOrder.mock.calls[0][1];
    await expect(sendOrderOnce(entry,adapter.executeOrder)).rejects.toMatchObject({ status: 409 });
    expect(adapter.executeOrder).toHaveBeenCalledTimes(1);
    const deliveries = await Promise.allSettled([submit(), submit()]);
    expect(deliveries.filter(x => x.status === 'fulfilled')).toHaveLength(1);
    expect(adapter.executeOrder).toHaveBeenCalledTimes(2);
  });

  it('O11 releases a session lock after a rollback and never opens a long-running transaction', async () => {
    const key = `trading:${owner}`;
    await expect(withSessionLock(key,async () => {
      await expect(withSessionLock(key,async () => true)).rejects.toMatchObject({ status: 409 });
      const row = await queryOne(`SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE state='idle in transaction' AND query LIKE '%pg_try_advisory_lock%'`);
      expect(row.n).toBe(0);
      throw new Error('stopped');
    })).rejects.toThrow('stopped');
    await expect(withSessionLock(key,async () => 'ready')).resolves.toBe('ready');
  });

  it.each([1, 0.0000001])('O12 quarantines inconsistent partial quantity %s with the known broker number', async executedQty => {
    adapter.executeOrder.mockResolvedValueOnce({ success: true, mode: 'A', brokerOrderId: 'known-1',
      orderStatus: 'partial_filled', executedQty });
    await expect(submit()).rejects.toMatchObject({ status: 409 });
    expect(await orderFor(delivery)).toMatchObject({ status: 'reconciliation', brokerOrderId: 'known-1', version: 2 });
  });

  it.each(['B','C'] as const)('O12–O14 mode %s never creates an active brokerage order', async mode => {
    jest.mocked(getLongbridgeOrderMode).mockResolvedValue(mode);
    adapter.executeOrder.mockResolvedValueOnce({ success: true, mode,
      deepLink: mode === 'B' ? 'longbridge://trade/order?symbol=DEMO' : undefined });
    jest.mocked(pushOrderNotification).mockResolvedValue({ bark: { status: 'sent' }, email: { status: 'failed' } });
    const saved = await submit();
    const status = mode === 'B' ? 'handoff' : 'notify_only';
    expect(saved).toMatchObject({ status, executionMode: mode, localReference: saved.id, brokerOrderId: null });
    expect(await db.getDelivery(delivery.id)).toMatchObject({ status });
    if (mode === 'C') expect(saved).toMatchObject({ notificationState: 'sent', notificationChannels: { bark: 'sent', email: 'failed' } });
    expect(await reservation(delivery.orderToken)).toMatchObject({ releaseReason: status });
    await expect(cancelEntryOrder(owner,saved.id)).rejects.toMatchObject({ status: 409 });
    await query("UPDATE orders SET next_poll_at=NOW() WHERE id=$1",[saved.id]);
    await recoverOrders();
    expect(adapter.orderDetail).not.toHaveBeenCalledWith(expect.anything(),owner,expect.anything());
    expect(adapter.cancelOrder).not.toHaveBeenCalled();
    expect(slTpEngine.createProtection).not.toHaveBeenCalled();
  });

  it('O14 recovers a pending notification once and never resends an unknown outcome', async () => {
    const local = await db.createOrder({ ...terms, deliveryId: delivery.id, userId: owner,
      broker: 'longbridge', intentId: delivery.orderToken });
    await applyOrderUpdate(local,'notify_only',{ executionMode: 'C', notificationState: 'pending', localReference: local.id });
    await query("UPDATE orders SET updated_at=NOW()-INTERVAL '3 minutes' WHERE id=$1", [local.id]);
    jest.mocked(pushOrderNotification).mockRejectedValueOnce(new Error('notification acknowledgement lost'));
    await Promise.all([recoverOrders(),recoverOrders()]);
    await recoverOrders();
    expect(pushOrderNotification).toHaveBeenCalledTimes(1);
    expect(await orderFor(delivery)).toMatchObject({ notificationState: 'unknown', status: 'notify_only' });
    expect(adapter.executeOrder).not.toHaveBeenCalled();
  });

  it('O17 restores a full hold after a zero-fill cancellation is disputed', async () => {
    const first = await confirmDeliveryOrder(owner,delivery.id,{ quantity: 6, entryPrice: 10 });
    const cancelled = (await applyOrderUpdate(first,'cancelled',{ filledQuantity: 0 }))!;
    expect(await reservation(delivery.orderToken)).toMatchObject({ releaseReason: 'cancelled' });
    await applyOrderUpdate(cancelled,'filled',{ filledQuantity: 6 });
    const dispute = await orderFor(delivery);
    expect(dispute.reviewRequired).toBe(true);
    expect(await reservation(delivery.orderToken)).toMatchObject({ releasedAt: null });
    await resolveReconciliationOrder(owner,dispute.id,{ version: dispute.version!, filledQuantity: 0,
      resolution: 'cancelled', evidenceRef: 'verified-cancel' });
    expect(await reservation(delivery.orderToken)).toMatchObject({ releaseReason: 'cancelled', releasedAt: expect.any(Date) });
  });

  it('O16 pause blocks new submissions, keeps pending intent and permits a read and manual resolution', async () => {
    adapter.executeOrder.mockRejectedValueOnce(new Error('timeout'));
    await expect(submit()).rejects.toMatchObject({ status: 409 });
    const old = await orderFor(delivery);
    const queued = await signalFor(owner);
    delivery = queued;
    await enqueue();
    await query("UPDATE signal_deliveries SET confirmed_at=NOW()-INTERVAL '30 seconds' WHERE id=$1", [queued.id]);
    process.env.MP_PAUSE_ORDER_SUBMISSIONS = 'true';
    await expect(submit()).rejects.toMatchObject({ status: 503 });
    await recoverOrders();
    expect(orderQueue.add).not.toHaveBeenCalled();
    expect(await db.getDelivery(queued.id)).toMatchObject({ status: 'confirmed' });
    await resolveReconciliationOrder(owner,old.id,{ version: old.version!, resolution: 'cancelled',
      filledQuantity: 0, evidenceRef: 'receipt' });
    expect(adapter.executeOrder).toHaveBeenCalledTimes(1);
    delete process.env.MP_PAUSE_ORDER_SUBMISSIONS;
    await recoverOrders();
    expect(orderQueue.add).toHaveBeenCalledWith('place-order',jobFor(queued).data,{ jobId: queued.orderToken });
  });

  it('O17 suppresses stale and duplicate events, preserves fills and requires evidence to settle a dispute', async () => {
    const initial = await confirmDeliveryOrder(owner,delivery.id,{ quantity: 6, entryPrice: 10 });
    jest.clearAllMocks();
    const events = () => jest.mocked(publishTradingEvent).mock.calls.filter(([kind]) => kind === 'order');
    await Promise.all([applyOrderUpdate(initial,'partial_filled',{ filledQuantity: 2 }),
      applyOrderUpdate(initial,'partial_filled',{ filledQuantity: 2 })]);
    const partial = await orderFor(delivery);
    expect(events()).toHaveLength(1);
    expect(await applyOrderUpdate(partial,'submitted',{ filledQuantity: 0 })).toBeNull();
    expect(events()).toHaveLength(1);
    const cancelled = (await applyOrderUpdate(initial,'cancelled',{ filledQuantity: 1 }))!;
    expect(cancelled).toMatchObject({ status: 'cancelled', filledQuantity: '2.000000' });
    expect(Number((await reservation(delivery.orderToken)).reservedCash)).toBe(20);
    expect(events()).toHaveLength(2);
    await applyOrderUpdate(cancelled,'filled',{ filledQuantity: 6 });
    const disputed = await orderFor(delivery);
    expect(disputed).toMatchObject({ status: 'cancelled', reviewRequired: true, filledQuantity: '2.000000' });
    const restored = await reservation(delivery.orderToken);
    expect(restored.releasedAt).toBeNull();
    expect(Number(restored.reservedCash)).toBe(60);
    const another = await signalFor(owner);
    await expect(confirmDeliveryOrder(owner,another.id,{ quantity: 6, entryPrice: 10 })).rejects.toThrow('reserved');
    await expect(resolveReconciliationOrder(owner,disputed.id,{ version: cancelled.version!, resolution: 'filled',
      filledQuantity: 6, evidenceRef: 'stale' })).rejects.toMatchObject({ status: 409 });
    const settled = await resolveReconciliationOrder(owner,disputed.id,{ version: disputed.version!, resolution: 'filled',
      filledQuantity: 6, evidenceRef: 'verified' });
    expect(settled).toMatchObject({ status: 'filled', reviewRequired: false });
    expect(await reservation(delivery.orderToken)).toMatchObject({ releaseReason: 'filled', releasedAt: expect.any(Date) });
    expect(await applyOrderUpdate(partial,'submitted',{ filledQuantity: 0 })).toBeNull();
    expect((await orderFor(delivery)).status).toBe('filled');
    expect(await query('SELECT 1 FROM order_review_issues WHERE order_id=$1 AND resolved_at IS NULL',[settled.id])).toHaveLength(0);
  });
});
