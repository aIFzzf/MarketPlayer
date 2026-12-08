import { transaction } from '../../db/postgres';
import * as db from '../../db/queries';
import { Order } from '../../models/order';
import { Signal, SignalDelivery, DeliveryStatus, RiskCheckResult } from '../../models/signal';
import { getLongbridgeCredentials, getLongbridgeOrderMode } from '../longbridge/connection';
import { acquireDistributedLock, releaseDistributedLock } from '../../utils/idempotency';
import { logger } from '../../utils/logger';
import { slTpEngine } from '../sl-tp/engine';
import { publishTradingEvent } from '../notification/events';
import { TradeError } from './validation';

// Business writes use their normal connections so a broker acceptance remains durable
// even if a later reconciliation fails and this lock transaction rolls back.
export async function withUserTradingLock<T>(userId: string, run: () => Promise<T>): Promise<T> {
  return transaction(async client => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`trading:${userId}`]);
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

export async function setDeliveryStatus(delivery: Pick<SignalDelivery, 'id' | 'userId'>, status: DeliveryStatus): Promise<void> {
  await db.updateDeliveryStatus(delivery.id, status);
  publishTradingEvent('delivery', { ...delivery, status }, delivery.userId);
}

export async function createEntryProtection(order: Order, signal: Signal): Promise<boolean> {
  const credentials = order.broker === 'longbridge' ? await getLongbridgeCredentials(order.userId) : null;
  const oauth = credentials && 'authType' in credentials && credentials.authType === 'oauth_mcp';
  const automatic = order.broker === 'longbridge' && !oauth && await getLongbridgeOrderMode(order.userId) === 'A';
  if (automatic) await slTpEngine.createProtection(order, signal);
  return automatic;
}
