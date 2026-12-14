import cron from 'node-cron';
import { config } from '../../config';
import { query } from '../../db/postgres';
import { logger } from '../../utils/logger';
import { orderQueue } from '../../queues/order-queue';
import { getBrokerAdapter, Broker, BrokerAdapter, BrokerOrderUpdate } from '../broker';
import { OrderStatus } from '../../models/order';
import { publishTradingEvent } from '../notification/events';

let running: Promise<void> | undefined;

interface SubmittedOrderRow {
  id: string;
  deliveryId: string;
  userId: string;
  broker: Broker;
  symbol: string;
  market: string;
  status: OrderStatus;
  brokerOrderId: string;
  filledQuantity?: number | string | null;
  executedPrice?: number | string | null;
}

interface OrderDetailContext {
  symbol?: string;
  market?: string;
}

interface BrokerOrderDetailResponse {
  orderId?: string;
  status?: string;
  executedPrice?: number;
  filledQuantity?: number;
  failureMessage?: string;
}

type BrokerAdapterWithOrderDetail = BrokerAdapter & {
  getOrderDetail?: (
    userId: string,
    brokerOrderId: string,
    context?: OrderDetailContext,
  ) => Promise<BrokerOrderDetailResponse | BrokerOrderUpdate | null | undefined>;
};

export function normalizeBrokerOrderStatus(rawStatus: unknown): OrderStatus | null {
  const normalized = String(rawStatus ?? '').trim().toLowerCase();
  switch (normalized) {
    case 'filled':
      return 'filled';
    case 'partial_filled':
    case 'partially_filled':
      return 'partial_filled';
    case 'cancelled':
    case 'canceled':
    case 'expired':
      return 'cancelled';
    case 'rejected':
    case 'failed':
      return 'failed';
    case 'submitted':
      return 'submitted';
    default:
      return null;
  }
}

export async function syncSubmittedOrders(): Promise<void> {
  const activeOrders = await query<SubmittedOrderRow>(`
    SELECT id, delivery_id, user_id, broker, symbol, market, status,
           broker_order_id, filled_quantity, executed_price
    FROM orders
    WHERE status IN ('submitted', 'partial_filled')
      AND broker_order_id IS NOT NULL
      AND updated_at < NOW() - INTERVAL '15 seconds'
    ORDER BY updated_at ASC
    LIMIT 50
  `);

  for (const order of activeOrders) {
    if (!order.brokerOrderId) continue;
    try {
      const adapter = getBrokerAdapter(order.broker) as BrokerAdapterWithOrderDetail;
      let detail: BrokerOrderDetailResponse | BrokerOrderUpdate | null | undefined;
      if (typeof adapter.getOrderDetail === 'function') {
        detail = await adapter.getOrderDetail(order.userId, order.brokerOrderId, {
          symbol: order.symbol,
          market: order.market,
        });
      } else if (typeof adapter.orderDetail === 'function') {
        detail = await adapter.orderDetail(order.brokerOrderId, order.userId);
      } else {
        continue;
      }
      if (!detail) continue;

      const rawStatus = String(detail.status ?? '').trim().toLowerCase();
      const nextStatus = normalizeBrokerOrderStatus(detail.status);
      if (!nextStatus) continue;

      const prevFilledQty = Number(order.filledQuantity ?? 0);
      const incomingFilledQty = Number(detail.filledQuantity);
      const nextFilledQty = Number.isFinite(incomingFilledQty) && incomingFilledQty >= 0
        ? Math.max(prevFilledQty, incomingFilledQty)
        : prevFilledQty;

      const prevExecutedPrice = order.executedPrice == null ? undefined : Number(order.executedPrice);
      const incomingPrice = Number(detail.executedPrice);
      const nextExecutedPrice = Number.isFinite(incomingPrice) && incomingPrice > 0
        ? incomingPrice
        : prevExecutedPrice;

      const statusChanged = nextStatus !== order.status;
      const qtyChanged = nextFilledQty > prevFilledQty;
      const priceChanged = nextExecutedPrice !== undefined && nextExecutedPrice !== prevExecutedPrice;
      if (!statusChanged && !qtyChanged && !priceChanged) continue;

      const failureMessage = nextStatus === 'failed'
        ? (('failureMessage' in detail && typeof detail.failureMessage === 'string' && detail.failureMessage.trim())
            ? detail.failureMessage
            : `Order ${rawStatus || 'failed'} by broker`)
        : undefined;

      const fields = ['status = $1', 'filled_quantity = $2', 'updated_at = NOW()'];
      const params: unknown[] = [nextStatus, nextFilledQty];
      if (nextExecutedPrice !== undefined) {
        params.push(nextExecutedPrice);
        fields.push(`executed_price = $${params.length}`);
      }
      if (failureMessage !== undefined) {
        params.push(failureMessage);
        fields.push(`failure_message = $${params.length}`);
      }
      params.push(order.id);
      await query(
        `UPDATE orders SET ${fields.join(', ')} WHERE id = $${params.length} AND status IN ('submitted', 'partial_filled')`,
        params,
      );

      try {
        publishTradingEvent('order', {
          id: order.id,
          deliveryId: order.deliveryId,
          userId: order.userId,
          broker: order.broker,
          symbol: order.symbol,
          market: order.market,
          brokerOrderId: order.brokerOrderId,
          status: nextStatus,
          filledQuantity: nextFilledQty,
          ...(nextExecutedPrice !== undefined ? { executedPrice: nextExecutedPrice } : {}),
          ...(failureMessage !== undefined ? { failureMessage } : {}),
        }, order.userId);
      } catch (eventError) {
        logger.warn(`Order status sync event deferred for ${order.id}`, eventError);
      }

      if (nextStatus === 'filled' || nextStatus === 'partial_filled') {
        await Promise.resolve(adapter.invalidatePositionCache?.(order.userId))
          .catch(cacheError => logger.warn(`Position cache invalidation deferred for ${order.broker}:${order.userId}`, cacheError));
      }
    } catch (error) {
      logger.warn(`Order status sync failed for ${order.broker} order ${order.id}`, error);
    }
  }
}

export async function recoverOrders(): Promise<void> {
  // Repair interrupted status writes without resubmitting an existing entry.
  await query(`UPDATE orders SET status = 'reconciliation', updated_at = NOW(),
    failure_message = 'Submission outcome unknown; verify with broker before retrying'
    WHERE order_role = 'entry' AND status = 'pending' AND broker_order_id IS NULL
      AND updated_at < NOW() - INTERVAL '10 minutes'`);

  // Poll active submitted/partial_filled orders older than 15s across all brokers.
  await syncSubmittedOrders();

  await query(`UPDATE signal_deliveries d SET status = CASE
      WHEN o.status = 'filled' THEN 'completed'
      WHEN o.status IN ('submitted','partial_filled') THEN 'order_placed'
      WHEN o.status = 'reconciliation' THEN 'reconciliation'
      ELSE 'order_failed' END
    FROM orders o WHERE o.delivery_id = d.id AND o.order_role = 'entry'
      AND d.status IN ('confirmed','order_placed','reconciliation','order_failed')
      AND o.status IN ('submitted','partial_filled','filled','reconciliation','failed','cancelled')
      AND (d.status = 'confirmed'
        OR (d.status = 'order_placed' AND o.status IN ('filled','failed','cancelled'))
        OR (d.status = 'order_failed' AND o.status = 'reconciliation')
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
