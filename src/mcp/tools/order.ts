import { confirmDeliveryOrder, TradeError } from '../../services/trading';
import { z } from 'zod';
import { getDelivery } from '../../db/queries';
import { query } from '../../db/postgres';
import { SignalDelivery } from '../../models/signal';
import { logger } from '../../utils/logger';

/**
 * get_deliveries — 查询信号交付记录
 */
export async function get_deliveries(params: {
  userId?: string;
  status?: string;
  limit?: number;
}) {
  const { userId, status, limit = 50 } = params;
  logger.info(`[MCP] get_deliveries userId=${userId} status=${status}`);

  const conditions: string[] = [];
  const values: (string | number)[] = [];
  let idx = 1;

  if (userId) { conditions.push(`user_id = $${idx++}`); values.push(userId); }
  if (status) { conditions.push(`status = $${idx++}`); values.push(status); }
  values.push(limit);

  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const rows = await query<SignalDelivery>(`
    SELECT * FROM signal_deliveries
    ${where}
    ORDER BY sent_at DESC
    LIMIT $${idx}
  `, values);

  return { deliveries: rows, total: rows.length };
}

/**
 * get_delivery — 查询单条信号交付记录
 */
export async function get_delivery(params: { deliveryId: string }) {
  const { deliveryId } = params;
  logger.info(`[MCP] get_delivery deliveryId=${deliveryId}`);

  const delivery = await getDelivery(deliveryId);
  if (!delivery) throw new Error(`Delivery not found: ${deliveryId}`);
  return delivery;
}

/**
 * confirm_order — 确认下单（将 delivery 加入下单队列）
 */
const confirmationSchema = z.object({
  deliveryId: z.string().uuid(), orderToken: z.string().min(1),
  userId: z.string().uuid().optional(), overrideWarning: z.boolean().default(false),
}).strict();

export async function confirm_order(params: z.input<typeof confirmationSchema>) {
  const { deliveryId, orderToken, userId, overrideWarning } = confirmationSchema.parse(params);
  const delivery = await getDelivery(deliveryId);
  if (!delivery || (userId !== undefined && delivery.userId !== userId)) throw new TradeError(404, 'Delivery not found');
  // Keep the existing queued confirmation contract and order-token check.
  const claimed = await confirmDeliveryOrder(delivery.userId, deliveryId, { overrideWarning }, {
    orderToken,
    enqueue: async current => {
      const { orderQueue } = await import('../../queues/order-queue');
      await orderQueue.add('place-order', { deliveryId, orderToken: current.orderToken }, { jobId: current.orderToken });
    },
  });
  return { kind: 'queued' as const, orderToken: claimed.orderToken };
}
