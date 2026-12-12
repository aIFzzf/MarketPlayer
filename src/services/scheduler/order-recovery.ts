import cron from 'node-cron';
import { config } from '../../config';
import { query } from '../../db/postgres';
import { logger } from '../../utils/logger';
import { orderQueue } from '../../queues/order-queue';

let running: Promise<void> | undefined;

export async function recoverOrders(): Promise<void> {
  // Repair interrupted status writes without resubmitting an existing entry.
  await query(`UPDATE orders SET status = 'reconciliation', updated_at = NOW(),
    failure_message = 'Submission outcome unknown; verify with broker before retrying'
    WHERE order_role = 'entry' AND status = 'pending' AND broker_order_id IS NULL
      AND updated_at < NOW() - INTERVAL '10 minutes'`);
  await query(`UPDATE signal_deliveries d SET status = CASE
      WHEN o.status = 'filled' THEN 'completed'
      WHEN o.status IN ('submitted','partial_filled') THEN 'order_placed'
      WHEN o.status = 'reconciliation' THEN 'reconciliation'
      ELSE 'order_failed' END
    FROM orders o WHERE o.delivery_id = d.id AND o.order_role = 'entry'
      AND d.status IN ('confirmed','reconciliation','order_failed')
      AND o.status IN ('submitted','partial_filled','filled','reconciliation','failed','cancelled')
      AND (d.status = 'confirmed' OR (d.status = 'order_failed' AND o.status = 'reconciliation')
        OR (d.status = 'reconciliation' AND o.status <> 'reconciliation'))`);
  await query(`UPDATE signal_deliveries d SET status = 'order_failed'
    WHERE d.status = 'confirmed' AND d.queued_intent IS NOT NULL
      AND EXISTS (SELECT 1 FROM signals s WHERE s.id = d.signal_id AND s.expires_at <= NOW())
      AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.delivery_id = d.id AND o.order_role = 'entry')`);
  // A short lease bounds retries across processes. BullMQ jobId deduplicates
  // the fast path and recovery even if Redis accepted a write but lost its reply.
  const pending = await query<{ deliveryId: string; orderToken: string }>(`
    WITH due AS (
      SELECT d.id FROM signal_deliveries d JOIN signals s ON s.id = d.signal_id
      WHERE d.status = 'confirmed' AND d.queued_intent IS NOT NULL AND s.expires_at > NOW()
        AND COALESCE(d.next_dispatch_at, d.confirmed_at + INTERVAL '20 seconds') <= NOW()
        AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.delivery_id = d.id AND o.order_role = 'entry')
      ORDER BY d.confirmed_at LIMIT 50 FOR UPDATE OF d SKIP LOCKED
    )
    UPDATE signal_deliveries d SET next_dispatch_at = NOW() + INTERVAL '1 minute'
    FROM due WHERE due.id = d.id RETURNING d.id AS delivery_id, d.order_token`);
  for (const row of pending) {
    try {
      await orderQueue.add('place-order', row, { jobId: row.orderToken });
    } catch {
      logger.warn(`Order dispatch deferred for delivery ${row.deliveryId}`);
    }
  }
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
