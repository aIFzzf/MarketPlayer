import { z } from 'zod';
import { placeDirectOrder, cancelEntryOrder, orderOptionsSchema, TradeError } from '../../services/trading';
import { queryOne } from '../../db/postgres';
import { Order, publicOrder } from '../../models/order';
import { config } from '../../config';

const executeSchema = orderOptionsSchema.extend({
  userId: z.string().uuid(), symbol: z.string().trim().min(1).max(32),
  market: z.enum(['us', 'hk', 'a']), direction: z.enum(['buy', 'sell']),
  referencePrice: z.number().finite().positive().optional(),
});

/** Legacy tool name; submission now persists and checks risk through the trading service. */
export async function execute_longbridge_order(params: z.infer<typeof executeSchema>) {
  const { userId, referencePrice, ...input } = executeSchema.parse(params);
  if (config.PREFERRED_BROKER !== 'longbridge') throw new TradeError(409, 'Longbridge must be the preferred broker');
  return publicOrder(await placeDirectOrder(userId, input.orderType === 'MO' ? input : { ...input, entryPrice: input.entryPrice ?? referencePrice }));
}

const cancelSchema = z.object({
  userId: z.string().uuid(), orderId: z.string().uuid().optional(),
  brokerOrderId: z.string().trim().min(1).optional(),
}).strict().refine(input => input.orderId !== undefined || input.brokerOrderId !== undefined, {
  message: 'orderId or brokerOrderId is required',
});

/** Resolve legacy broker IDs to owned local orders; never cancel an untracked broker order. */
export async function cancel_longbridge_order(params: z.infer<typeof cancelSchema>) {
  const { userId, orderId, brokerOrderId } = cancelSchema.parse(params);
  const order = await queryOne<Order>(`SELECT * FROM orders WHERE user_id = $1 AND broker = 'longbridge'
    AND ${orderId ? 'id' : 'broker_order_id'} = $2`, [userId, orderId ?? brokerOrderId]);
  if (!order) throw new TradeError(404, 'Order not found');
  return cancelEntryOrder(userId, order.id);
}
