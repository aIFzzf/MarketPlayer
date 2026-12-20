import { createHash } from 'crypto';
import { config } from '../../config';
import { getBrokerAccount } from '../../db/queries';
import type { Order } from '../../models/order';
import type { DeliveryStatus } from '../../models/signal';
import { TradeError } from './errors';

export function assertSubmissionsEnabled(): void {
  if (process.env.MP_PAUSE_ORDER_SUBMISSIONS === 'true') {
    throw new TradeError(503, 'Order submission is paused. Existing orders remain available for review.');
  }
}

export function isBrokerId(id?: string | null): id is string {
  return !!id?.trim() && !/^(?:LB-)?(?:MANUAL|DEEPLINK)-/i.test(id.trim());
}

export function isBrokerOrder(order: Partial<Order>): order is Partial<Order> & { brokerOrderId: string } {
  return !order.reviewRequired && order.executionMode === 'A' && !order.deepLink && !order.localReference && isBrokerId(order.brokerOrderId);
}

/** The same account identity is checked at preview, confirmation and reconciliation. */
export async function orderAccountBinding(userId: string, broker: Order['broker'], requireActive = false): Promise<string> {
  const account = await getBrokerAccount(userId, broker);
  if (requireActive && (config.COLD_START_MODE || !account?.isActive || !account.id || account.broker !== broker ||
      (account.userId && account.userId !== userId))) {
    throw new TradeError(409, 'Active broker binding required for this account');
  }
  return createHash('sha256').update(JSON.stringify([userId, broker, account?.id, account?.bindingId ?? account?.encryptedCredentials])).digest('hex');
}

export function entryDeliveryStatus(order: Pick<Order,'status'>): DeliveryStatus {
  switch (order.status) {
    case 'filled': return 'completed';
    case 'submitted':
    case 'partial_filled': return 'order_placed';
    case 'reconciliation':
    case 'handoff':
    case 'notify_only': return order.status;
    case 'pending': return 'confirmed';
    default: return 'order_failed';
  }
}
