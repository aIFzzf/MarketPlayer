import { sendOrderOnce } from '../../services/trading/submission';
import { assertSubmissionsEnabled, entryDeliveryStatus, orderAccountBinding } from '../../services/trading/order-mode';
import { boundSnapshot, reserveOrder } from '../../services/trading/reservations';
import { deliverOrderNotice } from '../../services/trading/order-notice';
import { verifyQueuedIntent } from '../../services/trading/queued-intent';
import { UnrecoverableError } from 'bullmq';
import { SignalDelivery, Signal, RiskCheckResult } from '../../models/signal';
import { User } from '../../models/user';
import { Order } from '../../models/order';
import { AccountSnapshot } from '../../models/position';
import { createOrder } from '../../db/queries';
import { queryOne, transaction } from '../../db/postgres';
import { getBrokerAdapter } from '../../services/broker';
import { sizeOrder, validateTradingContext } from '../../services/trading/validation';
import { createEntryProtection, requireAcceptedRisk, restoreDeliveryStatus } from '../../services/trading/lifecycle';
import { slTpEngine } from '../../services/sl-tp/engine';
import { notifyOrderFailed, notifyOrderSucceeded } from '../../services/notification/pusher';
import { logger } from '../../utils/logger';

export { notifyOrderRetry, notifyOrderFailed, notifyOrderSucceeded } from '../../services/notification/pusher';

export interface OrderAttempt {
  attempt: number;
  maxAttempts: number;
  snapshotStartedAt?: Date;
  marketReferencePrice?: number;
}

export async function stepExecuteOrder(
  user: User, signal: Signal, delivery: SignalDelivery,
  liveSnapshot: AccountSnapshot, riskCheck: RiskCheckResult,
  attempt: OrderAttempt = { attempt: 1, maxAttempts: 1 },
): Promise<void> {
  if (delivery.status !== 'confirmed') throw new UnrecoverableError('Explicit user confirmation is required');
  const intent = await verifyQueuedIntent(delivery, signal);
  const broker = intent.broker;
  if (liveSnapshot.broker !== broker || liveSnapshot.source !== 'live') throw new UnrecoverableError('Broker snapshot mismatch');
  const adapter = getBrokerAdapter(broker);
  // Resumed workers may reconcile accepted entries, but may not resubmit an order.
  let order = await queryOne<Order>(`SELECT * FROM orders WHERE delivery_id = $1 AND order_role = 'entry'
    ORDER BY created_at DESC LIMIT 1`, [delivery.id]);
  if (order) {
    if (['submitted','partial_filled','filled','handoff','notify_only'].includes(order.status)) {
      await restoreDeliveryStatus(delivery, order, entryDeliveryStatus(order));
      return;
    }
    throw new UnrecoverableError('A fresh user confirmation is required after reconciliation');
  }
  assertSubmissionsEnabled();
  validateTradingContext(user, signal, Number(delivery.adjustedPositionPct ?? signal.suggestedPositionPct), liveSnapshot);
  requireAcceptedRisk(riskCheck, delivery.overrideRiskWarning);
  if (broker !== adapter.broker) throw new UnrecoverableError('Preferred broker changed during order retry');
  const orderType = intent.orderType ?? 'LO';
  const price = orderType === 'MO' ? attempt.marketReferencePrice : intent.price;
  if (!price || !Number.isFinite(price) || price <= 0) throw new UnrecoverableError('Missing verified market price');
  const { referencePrice, quantity, positionPct } = await sizeOrder(signal.symbol, signal.market, liveSnapshot, {
    broker, quantity: intent.quantity, price, positionPct: Number(delivery.adjustedPositionPct ?? signal.suggestedPositionPct),
  }, user.id);
  if (quantity !== intent.quantity) throw new UnrecoverableError('Lot rules changed; request fresh confirmation');
  const accountBinding = await orderAccountBinding(user.id, broker, true);
  await verifyQueuedIntent(delivery, signal);
  const entry = await transaction(async client => {
    const locked = await client.query(`SELECT 1 FROM signal_deliveries d JOIN signals s ON s.id=d.signal_id
      WHERE d.id=$1 AND d.user_id=$2 AND d.order_token=$3 AND d.status='confirmed'
        AND d.queued_intent=$5::jsonb AND s.id=$4 AND s.expires_at>clock_timestamp()
        AND s.status IN ('generated','sent') AND s.symbol=$6 AND s.market=$7 AND s.direction=$8
        AND floor(extract(epoch FROM s.expires_at)*1000)=$9
        AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.delivery_id=d.id AND o.order_role='entry')
      FOR UPDATE OF d, s`, [delivery.id, user.id, delivery.orderToken, signal.id, JSON.stringify(intent),
      signal.symbol,signal.market,signal.direction,intent.expires]);
    if (!locked.rowCount) throw new UnrecoverableError('Confirmed order expired or already handled');
    const terms = { deliveryId: delivery.id, userId: user.id, broker, limitPrice: orderType === 'MO' ? undefined : intent.price,
      symbol: signal.symbol, market: signal.market, direction: intent.direction, quantity, referencePrice,
      preOrderRiskCheck: riskCheck, orderRole: 'entry' as const, orderType, intentId: delivery.orderToken, accountBinding };
    await reserveOrder(client, terms, boundSnapshot(liveSnapshot, attempt.snapshotStartedAt ?? liveSnapshot.fetchedAt), positionPct);
    return createOrder(terms, client);
  });
  const automaticProtection = await createEntryProtection(entry, signal);
  await verifyQueuedIntent(delivery, signal);
  order = await sendOrderOnce(entry, () => adapter.executeOrder(user, entry));
  if (order.status === 'failed') {
    await notifyOrderFailed(delivery, order.id, order.failureType, order.failureMessage);
    throw new UnrecoverableError(order.failureMessage ?? 'Broker order failed');
  }
  if (order.status === 'notify_only') {
    await deliverOrderNotice(delivery, order);
    return;
  }
  // Cache, notification and protection failures cannot replay the order.
  await adapter.invalidatePositionCache(user.id).catch(error => logger.warn('Order cache invalidation failed', error));
  if (automaticProtection) await slTpEngine.poll().catch(error => logger.error('Protection reconciliation deferred', error));
  await notifyOrderSucceeded(delivery, order.id, order.status, order.executedPrice, order.deepLink ?? undefined);
}
