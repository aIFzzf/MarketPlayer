import cron from 'node-cron';
import { config } from '../../config';
import { query } from '../../db/postgres';
import { logger } from '../../utils/logger';
import { orderQueue } from '../../queues/order-queue';
import type { Order } from '../../models/order';
import { recoverPendingNotices } from '../trading/order-notice';
import { applyOrderUpdate } from '../trading/order-state';
import { syncSubmittedOrders } from '../trading/order-poll';

export { normalizeBrokerOrderStatus, syncSubmittedOrders } from '../trading/order-poll';

let running: Promise<void> | undefined;

export async function recoverOrders(): Promise<void> {
  const stale = await query<Order>(`SELECT * FROM orders
    WHERE status='pending' AND order_role IN ('entry','exit') AND broker_order_id IS NULL
      AND updated_at < NOW() - INTERVAL '10 minutes' ORDER BY updated_at LIMIT 100`);
  for (const order of stale) {
    const unsent = order.sendState === 'prepared';
    try {
      await applyOrderUpdate(order, unsent ? 'failed' : 'reconciliation', {
        failureMessage: unsent ? 'Not submitted. Request a fresh confirmation.' : 'Submission outcome unknown; verify before retrying',
      });
    } catch { logger.warn('Interrupted order requires review', { orderId: order.id }); }
  }
  await syncSubmittedOrders();

  await query(`UPDATE signal_deliveries d SET status = CASE
      WHEN o.status = 'filled' THEN 'completed'
      WHEN o.status IN ('submitted','partial_filled') THEN 'order_placed'
      WHEN o.status IN ('reconciliation','handoff','notify_only') THEN o.status
      ELSE 'order_failed' END
    FROM orders o WHERE o.delivery_id = d.id AND o.order_role = 'entry'
      AND d.status = 'confirmed' AND o.status <> 'pending'`);
  await query(`WITH expired AS (
    UPDATE signal_deliveries d SET status='order_failed'
      WHERE d.status='confirmed' AND d.queued_intent IS NOT NULL
        AND EXISTS (SELECT 1 FROM signals s WHERE s.id=d.signal_id AND s.expires_at<=NOW())
        AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.delivery_id=d.id AND o.order_role='entry')
      RETURNING d.order_token
  ) UPDATE order_reservations SET released_at=NOW(),release_reason='expired'
    WHERE intent_id IN (SELECT order_token FROM expired) AND released_at IS NULL`);
  if (process.env.MP_PAUSE_ORDER_SUBMISSIONS === 'true') return;
  // The database owns the recovery lease. A retained terminal BullMQ job
  // cannot accept another add with its old ID, even when no order exists.
  const pending = await query<{ deliveryId: string; orderToken: string; dispatchLease: string }>(`
    WITH due AS (
      SELECT d.id FROM signal_deliveries d JOIN signals s ON s.id = d.signal_id
      WHERE d.status = 'confirmed' AND d.queued_intent IS NOT NULL AND s.expires_at > NOW()
        AND COALESCE(d.next_dispatch_at, d.confirmed_at + INTERVAL '20 seconds') <= NOW()
        AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.delivery_id = d.id AND o.order_role = 'entry')
        AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.intent_id = d.order_token)
      ORDER BY d.confirmed_at LIMIT 50 FOR UPDATE OF d SKIP LOCKED
    )
    UPDATE signal_deliveries d SET next_dispatch_at = NOW() + INTERVAL '1 minute'
    FROM due WHERE due.id = d.id RETURNING d.id AS delivery_id, d.order_token,
      EXTRACT(EPOCH FROM d.next_dispatch_at)::bigint::text AS dispatch_lease`);
  for (const { deliveryId, orderToken, dispatchLease } of pending) {
    try {
      const original = await orderQueue.getJob(orderToken);
      let jobId = orderToken;
      if (original) {
        const state = await original.getState();
        if (state !== 'completed' && state !== 'failed') continue;
        jobId = `recovery-${deliveryId}-${dispatchLease}`;
      }
      await orderQueue.add('place-order', { deliveryId, orderToken }, { jobId });
    } catch {
      logger.warn(`Order dispatch deferred for delivery ${deliveryId}`);
    }
  }
  await recoverPendingNotices();
}

export function startOrderRecovery(): cron.ScheduledTask | undefined {
  if (config.COLD_START_MODE) return;
  return cron.schedule('*/20 * * * * *', () => {
    if (running) return;
    running = recoverOrders().catch(error => { logger.error('Order recovery failed', error); })
      .finally(() => { running = undefined; });
  });
}

export async function drainOrderRecovery(): Promise<void> { await running; }
