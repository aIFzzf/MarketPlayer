import { query } from '../../db/postgres';
import type { Order, OrderStatus } from '../../models/order';
import { getBrokerAdapter, type BrokerAdapter, type BrokerOrderUpdate } from '../broker';
import { logger } from '../../utils/logger';
import { isBrokerOrder, orderAccountBinding } from './order-mode';
import { applyOrderUpdate } from './order-state';
import { TradeError } from './errors';

export function normalizeBrokerOrderStatus(raw: unknown): OrderStatus | null {
  switch (String(raw ?? '').trim().toLowerCase()) {
    case 'filled': return 'filled';
    case 'partial_filled':
    case 'partially_filled': return 'partial_filled';
    case 'cancelled':
    case 'canceled':
    case 'expired': return 'cancelled';
    case 'rejected':
    case 'failed': return 'failed';
    case 'submitted': return 'submitted';
    default: return null;
  }
}

// The recovery loop and the protection engine share one lease. Poll metadata
// must not change updated_at, which records user-visible business changes.
export async function claimPollBatch(orderId?: string): Promise<Order[]> {
  return query<Order>(`WITH poll_due AS (
    SELECT id FROM orders
    WHERE execution_mode='A' AND status IN ('submitted','partial_filled','reconciliation')
      AND broker_order_id IS NOT NULL AND btrim(broker_order_id) <> ''
      AND btrim(broker_order_id) !~* '^(LB-)?(DEEPLINK|MANUAL)-'
      AND deep_link IS NULL AND local_reference IS NULL AND NOT review_required
      AND ($1::uuid IS NULL OR id=$1)
      AND COALESCE(next_poll_at,updated_at + INTERVAL '15 seconds') <= NOW()
      AND (poll_lease_until IS NULL OR poll_lease_until <= NOW())
      AND NOT EXISTS (SELECT 1 FROM order_review_issues i WHERE i.order_id=orders.id AND i.resolved_at IS NULL)
    ORDER BY COALESCE(next_poll_at, updated_at + INTERVAL '15 seconds'), id
    LIMIT 50 FOR UPDATE SKIP LOCKED
  ) UPDATE orders o SET poll_lease_token=gen_random_uuid(), poll_lease_until=NOW()+INTERVAL '75 seconds'
    FROM poll_due WHERE o.id=poll_due.id RETURNING o.*`, [orderId ?? null]);
}

type Observation = { adapter: BrokerAdapter; detail: BrokerOrderUpdate };

async function bindingMatches(order: Order): Promise<boolean> {
  try {
    const current = await orderAccountBinding(order.userId, order.broker, true);
    return !order.accountBinding || order.accountBinding === current;
  } catch (error) {
    if (error instanceof TradeError && error.status === 409) return false;
    throw error;
  }
}

// Only the read races the timeout. A slow broker cannot write a late response after losing this race.
async function inspectOrder(order: Order): Promise<Observation | string> {
  if (!isBrokerOrder(order)) return 'invalid_reference';
  if (!await bindingMatches(order)) return 'binding_changed';
  const adapter = getBrokerAdapter(order.broker);
  if (adapter.broker !== order.broker) return 'broker_mismatch';
  const context = { symbol: order.symbol, market: order.market };
  const detail = adapter.getOrderDetail
    ? await adapter.getOrderDetail(order.userId, order.brokerOrderId, context)
    : await adapter.orderDetail?.(order.brokerOrderId, order.userId, context);
  if (!detail) return 'empty_response';
  if (detail.orderId !== order.brokerOrderId) return 'reference_mismatch';
  return { adapter, detail };
}

async function recordObservation(order: Order, { adapter, detail }: Observation): Promise<string | null> {
  const status = normalizeBrokerOrderStatus(detail.status);
  if (!status) return 'unknown_status';
  const qty = detail.filledQuantity;
  const total = Number(order.quantity);
  const previous = Number(order.filledQuantity ?? 0);
  if (!Number.isFinite(qty) || !Number.isFinite(total) || total <= 0 ||
      (status === 'partial_filled' && qty === 0)) return 'invalid_fill';
  // Invalid totals are recorded as review issues by the common state writer.
  const conflict = qty < 0 || qty > total || (status === 'filled' && qty !== total) ||
    (status === 'partial_filled' && qty === total);
  // Cancellation may not repeat the cumulative fill. The writer retains the earlier quantity and price.
  if (!conflict && qty < previous && !['cancelled', 'failed'].includes(status)) return 'regressed_fill';
  const price = Number(detail.executedPrice);
  if (status === order.status && qty === previous &&
      (!Number.isFinite(price) || price <= 0 || price === Number(order.executedPrice))) return null;
  if (!await bindingMatches(order)) return 'binding_changed';
  const updated = await applyOrderUpdate(order, status, {
    filledQuantity: qty, executedPrice: detail.executedPrice,
    ...(status === 'failed' ? { failureMessage: 'Broker rejected order' } : {}),
  }, { leaseToken: order.pollLeaseToken! });
  if (updated && Number(updated.filledQuantity) > previous) {
    try { await adapter.invalidatePositionCache(updated.userId); }
    catch { logger.warn('Position cache refresh deferred', { orderId: updated.id }); }
  }
  return conflict ? 'conflicting_fill' : null;
}

async function pollClaimed(order: Order): Promise<void> {
  if (!order.pollLeaseToken) return;
  let timer: NodeJS.Timeout | undefined;
  let errorCode: string | null = null;
  try {
    const result = await Promise.race([inspectOrder(order), new Promise<string>(resolve => {
      timer = setTimeout(() => resolve('timeout'), 8000);
    })]);
    errorCode = typeof result === 'string' ? result : await recordObservation(order, result);
  } catch {
    errorCode = 'query_failed';
  } finally {
    if (timer) clearTimeout(timer);
    await query(`UPDATE orders SET last_polled_at=NOW(), poll_lease_until=NULL, poll_lease_token=NULL,
        poll_error=$3, poll_failures=CASE WHEN $3::text IS NULL THEN 0 ELSE LEAST(6,poll_failures+1) END,
        next_poll_at=NOW() + (CASE WHEN $3::text IS NULL THEN 20
          ELSE LEAST(600,30*(1<<poll_failures)) END)*INTERVAL '1 second'
      WHERE id=$1 AND poll_lease_token=$2 AND poll_lease_until>clock_timestamp()`, [order.id,order.pollLeaseToken,errorCode]);
  }
}

export async function pollOrder(order: Order): Promise<void> {
  if (!isBrokerOrder(order)) return;
  const [claimed] = await claimPollBatch(order.id);
  if (claimed) await pollClaimed(claimed);
}

export async function syncSubmittedOrders(): Promise<void> {
  const rows = await claimPollBatch();
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(rows.length, 8) }, async () => {
    while (cursor < rows.length) {
      const order = rows[cursor++];
      try { await pollClaimed(order); }
      catch { logger.warn('Polling lease will expire after database failure', { orderId: order.id }); }
    }
  }));
}
