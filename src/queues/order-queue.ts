import { Queue, Worker, Job, UnrecoverableError } from 'bullmq';
import { logger } from '../utils/logger';
import { config } from '../config';
import { getDelivery } from '../db/queries';
import { setDeliveryStatus, withUserTradingLock } from '../services/trading/lifecycle';
import { TradeError } from '../services/trading/validation';
import { queryOne } from '../db/postgres';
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

export const orderWorker = new Worker<OrderJobData>(
  'order-placement',
  async (job: Job<OrderJobData>) => {
    const { deliveryId, orderToken } = job.data;
    logger.info(`Processing order: delivery=${deliveryId}, token=${orderToken}`);

    // Step 1: 幂等性检查
    const canProcess = await markOrderTokenProcessing(orderToken);
    if (!canProcess) {
      logger.info(`OrderToken ${orderToken} already processed, skipping`);
      return;
    }

    let finalizeOrderToken = true;
    try {
      // Step 2: 验证 delivery / signal / user
      const { delivery } = await stepValidateDelivery(deliveryId);

      await withUserTradingLock(delivery.userId, async () => {
        // Reload after acquiring the lock; expiry/ignore may have won before us.
        const current = await stepValidateDelivery(deliveryId);
        if (current.delivery.orderToken !== orderToken) throw new UnrecoverableError('Order token mismatch');
        // Step 4-5: 风控验证（已含持仓拉取）
        const { liveSnapshot, riskCheck } = await stepPreOrderRisk(current.user, current.signal, current.delivery);

        // Step 6-11: 下单执行（含重试、通知、状态更新）
        await stepExecuteOrder(current.user, current.signal, current.delivery, liveSnapshot, riskCheck, {
          attempt: job.attemptsMade + 1, maxAttempts: job.opts.attempts ?? 1,
        });

      });

    } catch (error) {
      const exhausted = error instanceof UnrecoverableError || (error instanceof TradeError && error.status !== 503 && error.message !== 'Another order is being processed') || job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
      finalizeOrderToken = exhausted;
      let accepted: Order | null = null;
      try {
        accepted = await queryOne<Order>(`SELECT * FROM orders WHERE delivery_id = $1 AND order_role = 'entry'
        AND broker_order_id IS NOT NULL AND status IN ('submitted', 'partial_filled', 'filled')
        ORDER BY created_at DESC LIMIT 1`, [deliveryId]);
      } catch (recoveryError) {
        logger.warn(`Could not reconcile order for ${deliveryId}`, recoveryError);
      }
      if (accepted) {
        const current = await getDelivery(deliveryId);
        if (current) await setDeliveryStatus(current, accepted.status === 'filled' ? 'completed' : 'order_placed');
        finalizeOrderToken = true;
        logger.warn(`Order already accepted for ${deliveryId}; skipping retry after worker error`, error);
        return;
      }
      if (exhausted) {
        const current = await getDelivery(deliveryId);
        if (current?.status === 'confirmed' && current.orderToken === orderToken) await setDeliveryStatus(current, 'order_failed');
      }
      throw error;
    } finally {
      if (finalizeOrderToken) {
        await markOrderTokenProcessed(orderToken);
      } else {
        await resetOrderTokenProcessing(orderToken);
      }
    }
  },
  { connection, concurrency: 5, autorun: false }
);

orderWorker.on('completed', (job) => {
  logger.info(`Order job ${job.id} completed`);
});

orderWorker.on('failed', (job, err) => {
  logger.error(`Order job ${job?.id} failed:`, err);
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
