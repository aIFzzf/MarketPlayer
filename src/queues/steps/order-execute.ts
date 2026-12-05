import { UnrecoverableError } from 'bullmq';
import { SignalDelivery, Signal, RiskCheckResult } from '../../models/signal';
import { User } from '../../models/user';
import { Order } from '../../models/order';
import { AccountSnapshot } from '../../models/position';
import { createOrder, updateOrderStatus, updateOrderRetryCount } from '../../db/queries';
import { queryOne } from '../../db/postgres';
import { getBrokerAdapter } from '../../services/broker';
import { sizeOrder, validateTradingContext } from '../../services/trading/validation';
import { createEntryProtection, requireAcceptedRisk, setDeliveryStatus } from '../../services/trading/lifecycle';
import { publishTradingEvent } from '../../services/notification/events';
import { slTpEngine } from '../../services/sl-tp/engine';
import { config } from '../../config';
import { notifyOrderRetry, notifyOrderFailed, notifyOrderSucceeded } from '../../services/notification/pusher';
import { logger } from '../../utils/logger';

export { notifyOrderRetry, notifyOrderFailed, notifyOrderSucceeded } from '../../services/notification/pusher';

export interface OrderAttempt { attempt: number; maxAttempts: number }

export async function stepExecuteOrder(
  user: User, signal: Signal, delivery: SignalDelivery,
  liveSnapshot: AccountSnapshot, riskCheck: RiskCheckResult,
  { attempt, maxAttempts }: OrderAttempt = { attempt: 1, maxAttempts: 1 },
): Promise<void> {
  const adapter = getBrokerAdapter(config.PREFERRED_BROKER);
  // BullMQ retries reuse the same local entry instead of creating another order.
  let order = await queryOne<Order>(`SELECT * FROM orders WHERE delivery_id = $1 AND order_role = 'entry'
    ORDER BY created_at DESC LIMIT 1`, [delivery.id]);
  if (!order?.brokerOrderId) {
    validateTradingContext(user, signal, Number(delivery.adjustedPositionPct ?? signal.suggestedPositionPct), liveSnapshot);
    requireAcceptedRisk(riskCheck, delivery.overrideRiskWarning);
  }
  if (order && (order.status === 'cancelled' || (order.status === 'failed' && order.failureType !== 'retryable'))) {
    throw new UnrecoverableError('Entry requires reconciliation before another submission');
  }
  if (!order) {
    const { referencePrice, quantity } = await sizeOrder(signal.symbol, signal.market, liveSnapshot, {
      positionPct: Number(delivery.adjustedPositionPct ?? signal.suggestedPositionPct),
    });
    order = await createOrder({
      deliveryId: delivery.id, userId: user.id, broker: config.PREFERRED_BROKER,
      symbol: signal.symbol, market: signal.market, direction: signal.direction === 'long' ? 'buy' : 'sell',
      quantity, referencePrice, preOrderRiskCheck: riskCheck, orderRole: 'entry', orderType: 'LO',
    });
  }
  if (order.broker !== adapter.broker) throw new UnrecoverableError('Preferred broker changed during order retry');
  const automaticProtection = await createEntryProtection(order, signal);
  // Reconcile an already accepted entry after an interrupted worker; never resubmit it.
  if (!order.brokerOrderId) {
    await updateOrderRetryCount(order.id, attempt - 1);
    const result = await adapter.executeOrder(user, order);
    if (!result.success) {
      const retryable = result.failureType === 'retryable';
      await updateOrderStatus(order.id, 'failed', { failureType: result.failureType, failureMessage: result.failureMessage });
      publishTradingEvent('order', { ...order, status: 'failed', failureType: result.failureType, failureMessage: result.failureMessage }, user.id);
      if (retryable && attempt < maxAttempts) {
        await notifyOrderRetry(delivery, order.id, attempt, maxAttempts - 1, result.failureMessage);
        throw new Error(result.failureMessage ?? 'Retryable broker failure');
      }
      await setDeliveryStatus(delivery, 'order_failed');
      await notifyOrderFailed(delivery, order.id, result.failureType, result.failureMessage);
      throw new UnrecoverableError(result.failureMessage ?? 'Broker order failed');
    }
    const status = result.orderStatus ?? 'submitted';
    await updateOrderStatus(order.id, status, {
      executedPrice: result.executedPrice, brokerOrderId: result.brokerOrderId,
      deepLink: result.deepLink, filledQuantity: result.executedQty,
    });
    order = { ...order, status, brokerOrderId: result.brokerOrderId, executedPrice: result.executedPrice, filledQuantity: result.executedQty, deepLink: result.deepLink };
  }
  publishTradingEvent('order', order, user.id);
  await setDeliveryStatus(delivery, order.status === 'filled' ? 'completed' : 'order_placed');
  // Broker acceptance is durable. Cache, notification and protection reconciliation failures
  // must not cause BullMQ to submit the entry again.
  await adapter.invalidatePositionCache(user.id).catch(error => logger.warn('Order cache invalidation failed', error));
  if (automaticProtection) await slTpEngine.poll().catch(error => logger.error('Protection reconciliation deferred', error));
  await notifyOrderSucceeded(delivery, order.id, order.status, order.executedPrice, order.deepLink ?? undefined);
}
