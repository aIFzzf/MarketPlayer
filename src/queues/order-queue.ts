import { Queue, Worker, Job, UnrecoverableError } from 'bullmq';
import { logger } from '../utils/logger';
import { config } from '../config';
import { getDelivery } from '../db/queries';
import { restoreDeliveryStatus, withUserTradingLock } from '../services/trading/lifecycle';
import { TradeError } from '../services/trading/validation';
import { queryOne } from '../db/postgres';
import { entryDeliveryStatus } from '../services/trading/order-mode';
import { Order } from '../models/order';

function parseRedisConnection(url: string) {
  const u = new URL(url);
  return { host: u.hostname, port: parseInt(u.port || '6379', 10), password: u.password || undefined };
}
import {
  markOrderTokenProcessing,
  markOrderTokenProcessed,
  resetOrderTokenProcessing,
} from '../utils/idempotency';
import { stepValidateDelivery } from './steps/order-validate';
import { stepPreOrderRisk } from './steps/order-risk';
import { stepExecuteOrder } from './steps/order-execute';

const connection = parseRedisConnection(config.REDIS_URL);

export const orderQueue = new Queue('order-placement', {
  connection,
  defaultJobOptions: {
    attempts: 3,
    backoff: { type: 'exponential', delay: 5000 },
    removeOnComplete: 100,
    removeOnFail: 200,
  },
});

interface OrderJobData {
  deliveryId: string;
  orderToken: string;
}

// A Redis marker can survive a worker crash before any order was created.
// The confirmed PostgreSQL intent is authoritative. Even a pending, failed or
// ambiguous order makes this delivery ineligible for another submission.
async function pendingOwner(deliveryId: string, orderToken: string): Promise<string | undefined> {
  const row = await queryOne<{ userId: string }>(`SELECT d.user_id
    FROM signal_deliveries d JOIN signals s ON s.id = d.signal_id
    WHERE d.id = $1 AND d.order_token = $2 AND d.status = 'confirmed'
      AND d.queued_intent IS NOT NULL AND s.expires_at > NOW()
      AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.delivery_id = d.id AND o.order_role = 'entry')
      AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.intent_id = d.order_token)`, [deliveryId, orderToken]);
  return row?.userId;
}

export const orderWorker = new Worker<OrderJobData>(
  'order-placement',
  async (job: Job<OrderJobData>) => {
    const { deliveryId, orderToken } = job.data;
    const userId = await pendingOwner(deliveryId, orderToken);
    if (!userId) return;
    const ownsMarker = await markOrderTokenProcessing(orderToken);
    let finalizeOrderToken = false;
    try {
      await withUserTradingLock(userId, async () => {
        // Another worker may have won between Redis NX and the trading lock.
        if (await pendingOwner(deliveryId, orderToken) !== userId) return;
        const current = await stepValidateDelivery(deliveryId);
        if (current.delivery.orderToken !== orderToken || current.delivery.userId !== userId) {
          throw new UnrecoverableError('Order intent mismatch');
        }
        const { liveSnapshot, riskCheck, marketReferencePrice, snapshotStartedAt } =
          await stepPreOrderRisk(current.user, current.signal, current.delivery);
        await stepExecuteOrder(current.user, current.signal, current.delivery, liveSnapshot, riskCheck, {
          attempt: job.attemptsMade + 1, maxAttempts: job.opts.attempts ?? 1,
          marketReferencePrice, snapshotStartedAt,
        });
        finalizeOrderToken = true;
      });
    } catch (error) {
      if (error instanceof TradeError && error.message === 'Another order is being processed') {
        // A competing worker or an unexpired lock is not a terminal rejection.
        // Keep the confirmed intent and its reservation for the next lease.
        logger.info('Order dispatch waiting for trading lock', { deliveryId });
        return;
      }
      const exhausted = error instanceof UnrecoverableError ||
        (error instanceof TradeError && error.status !== 503) || job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
      finalizeOrderToken = exhausted;
      let accepted: Order | null = null;
      try {
        accepted = await queryOne<Order>(`SELECT * FROM orders WHERE delivery_id = $1 AND order_role = 'entry'
        AND (intent_id = $2 OR intent_id IS NULL)
        AND status IN ('submitted', 'partial_filled', 'filled', 'handoff', 'notify_only', 'reconciliation')
        ORDER BY created_at DESC LIMIT 1`, [deliveryId, orderToken]);
      } catch {
        logger.warn('Order reconciliation deferred', { deliveryId });
      }
      if (accepted) {
        const current = await getDelivery(deliveryId);
        if (current?.status === 'confirmed') await restoreDeliveryStatus(current, accepted, entryDeliveryStatus(accepted));
        finalizeOrderToken = true;
        logger.warn('Order already accepted, skipping retry after worker error', { deliveryId });
        return;
      }
      if (exhausted) {
        // Do not release a pending or uncertain broker submission on a queue error.
        await queryOne(`WITH closed AS (
          UPDATE signal_deliveries d SET status='order_failed'
          WHERE d.id=$1 AND d.status='confirmed' AND d.order_token=$2
            AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.delivery_id=d.id AND o.order_role='entry')
            AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.intent_id=d.order_token)
          RETURNING order_token
        ) UPDATE order_reservations SET released_at=NOW(), release_reason='not_submitted'
          WHERE intent_id IN (SELECT order_token FROM closed) AND released_at IS NULL RETURNING intent_id`,
        [deliveryId,orderToken]);
      }
      throw error;
    } finally {
      if (finalizeOrderToken) {
        await markOrderTokenProcessed(orderToken);
      } else if (ownsMarker) {
        await resetOrderTokenProcessing(orderToken);
      }
    }
  },
  { connection, concurrency: 5, autorun: false }
);

orderWorker.on('completed', (job) => {
  logger.info('Order job completed', { deliveryId: job.data.deliveryId });
});

orderWorker.on('failed', job => {
  logger.error('Order job failed', { deliveryId: job?.data.deliveryId, attempt: job?.attemptsMade });
});

export { stepValidateDelivery } from './steps/order-validate';
export { stepPreOrderRisk, RiskStepResult } from './steps/order-risk';
export { stepExecuteOrder, notifyOrderRetry, notifyOrderSucceeded, notifyOrderFailed } from './steps/order-execute';
export {
  stepConfirmOrder, stepIgnoreDelivery, stepAbandonDelivery,
  stepAdjustAndConfirm, stepGetCopyTradeInfo,
  type ConfirmOrderResult, type IgnoreDeliveryResult, type AbandonDeliveryResult,
  type AdjustAndConfirmResult, type CopyTradeResult, type CopyTradePayload,
} from './steps/order-interact';
