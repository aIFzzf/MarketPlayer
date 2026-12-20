import { withSessionLock, queryOne } from '../../db/postgres';
import { Order } from '../../models/order';
import { Signal, SignalDelivery, DeliveryStatus, RiskCheckResult } from '../../models/signal';
import { getLongbridgeCredentials, getLongbridgeOrderMode } from '../longbridge/connection';
import { acquireDistributedLock, releaseDistributedLock } from '../../utils/idempotency';
import { logger } from '../../utils/logger';
import { slTpEngine } from '../sl-tp/engine';
import { publishTradingEvent } from '../notification/events';
import { TradeError } from './validation';

export async function withUserTradingLock<T>(userId: string, run: () => Promise<T>): Promise<T> {
  return withSessionLock(`trading:${userId}`, async () => {
    const lockKey = `lock:order:${userId}`;
    if (!await acquireDistributedLock(lockKey, 600)) throw new TradeError(409, 'Another order is being processed');
    try { return await run(); }
    finally { await releaseDistributedLock(lockKey).catch(error => logger.warn('Trading lock release deferred', error)); }
  });
}

export function requireAcceptedRisk(risk: RiskCheckResult, overrideWarning = false): void {
  if (risk.status === 'blocked' || (risk.status === 'warning' && !overrideWarning)) {
    throw new TradeError(409, 'Risk check requires attention', risk);
  }
}

// A worker that lost its response may only restore a still-confirmed delivery
// for the same intent. A newer fill or manual reconciliation wins.
export async function restoreDeliveryStatus(delivery: SignalDelivery, order: Order, status: DeliveryStatus): Promise<void> {
  const saved = await queryOne<SignalDelivery>(`UPDATE signal_deliveries d SET status=$2
    WHERE id=$1 AND user_id=$3 AND status='confirmed' AND order_token=$4
    AND EXISTS (SELECT 1 FROM orders o WHERE o.id=$5 AND o.delivery_id=d.id AND o.user_id=d.user_id
      AND o.order_role='entry' AND o.status=$6 AND (o.intent_id IS NULL OR o.intent_id=d.order_token))
    RETURNING *`, [delivery.id,status,delivery.userId,delivery.orderToken,order.id,order.status]);
  if (saved) publishTradingEvent('delivery', saved, delivery.userId);
}

export async function createEntryProtection(order: Order, signal: Signal): Promise<boolean> {
  const credentials = order.broker === 'longbridge' ? await getLongbridgeCredentials(order.userId) : null;
  const oauth = credentials && 'authType' in credentials && credentials.authType === 'oauth_mcp';
  const automatic = order.broker === 'longbridge' && !oauth && await getLongbridgeOrderMode(order.userId) === 'A';
  if (automatic) await slTpEngine.createProtection(order, signal);
  return automatic;
}
