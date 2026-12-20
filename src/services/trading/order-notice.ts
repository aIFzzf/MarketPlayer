import { publicOrder } from '../../models/order';
import type { Order } from '../../models/order';
import type { SignalDelivery } from '../../models/signal';
import { getDelivery } from '../../db/queries';
import { query, queryOne } from '../../db/postgres';
import { publishTradingEvent } from '../notification/events';
import { logger } from '../../utils/logger';

/** Notification-only orders have no broker side effect. Never retry an unknown delivery. */
export async function deliverOrderNotice(delivery: SignalDelivery, order: Order): Promise<Order> {
  if (delivery.id !== order.deliveryId || delivery.userId !== order.userId || order.executionMode !== 'C' ||
      order.status !== 'notify_only' || order.notificationState !== 'pending') return order;
  const claimed = await queryOne<Order>(`UPDATE orders SET notification_state='unknown',version=version+1
    WHERE id=$1 AND status='notify_only' AND execution_mode='C' AND user_id=$2 AND delivery_id=$3
      AND notification_state='pending' RETURNING *`, [order.id,order.userId,order.deliveryId]);
  if (!claimed) return order;
  const channels: NonNullable<Order['notificationChannels']> = {};
  let status: Order['notificationState'] = 'unknown';
  try {
    const { pushOrderNotification } = await import('../notification/pusher');
    const results = await pushOrderNotification(delivery,
      `仅提醒，未向券商提交委托\n${order.symbol}  ${order.direction === 'buy' ? '买入' : '卖出'}  ${order.quantity}`);
    for (const [name, result] of Object.entries(results)) {
      if (result) channels[name] = result.outcomeUnknown ? 'unknown' : result.status;
    }
    if (Object.values(channels).includes('sent')) status = 'sent';
    else if (!Object.values(channels).includes('unknown')) status = 'failed';
  } catch { logger.warn('Notification outcome unknown', { orderId: order.id }); }
  const updated = await queryOne<Order>(`UPDATE orders SET notification_state=$2,notification_channels=$4::jsonb,version=version+1,updated_at=NOW()
    WHERE id=$1 AND version=$3 RETURNING *`, [order.id,status,claimed.version,JSON.stringify(channels)]);
  if (updated) publishTradingEvent('order', publicOrder(updated), order.userId);
  return updated ?? claimed;
}

// A crash before taking the notification claim is provably unsent. Any
// interruption after that claim stays unknown, even when the worker restarts.
export async function recoverPendingNotices(): Promise<void> {
  const pending = await query<Order>(`SELECT * FROM orders WHERE status='notify_only' AND execution_mode='C'
    AND notification_state='pending' AND updated_at<NOW()-INTERVAL '2 minutes'
    ORDER BY updated_at,id LIMIT 20`);
  for (const order of pending) {
    try {
      const delivery = await getDelivery(order.deliveryId);
      if (delivery) await deliverOrderNotice(delivery,order);
    } catch { logger.warn('Unable to reconcile order notification', { orderId: order.id }); }
  }
}
