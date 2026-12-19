import { Queue, Worker, Job } from 'bullmq';
import { logger } from '../utils/logger';
import { config } from '../config';

function parseRedisConnection(url: string) {
  const u = new URL(url);
  return { host: u.hostname, port: parseInt(u.port || '6379', 10), password: u.password || undefined };
}

const connection = parseRedisConnection(config.REDIS_URL);

export interface RemindJobData {
  deliveryId: string;
  discordUserId?: string | null;
  feishuOpenId?: string | null;
}

export const remindQueue = new Queue('remind', {
  connection,
  defaultJobOptions: {
    removeOnComplete: 200,
    removeOnFail: 200,
  },
});

export async function processReminder(job: Job<RemindJobData>): Promise<void> {
  const { deliveryId, discordUserId, feishuOpenId } = job.data;

  // 动态 import 打破循环依赖：bot.ts → remind-queue.ts → bot.ts
  const { getDelivery } = await import('../db/queries');
  const delivery = await getDelivery(deliveryId);

  if (!delivery || delivery.status !== 'pending') {
    logger.info(`Remind skipped: delivery=${deliveryId} status=${delivery?.status ?? 'not_found'}`);
    return;
  }

  const text = '⏰ 30分钟提醒\n您之前设置了对信号的提醒，该信号仍待您处理。\n请点击原始消息中的按钮操作，或忽略。';
  const sends: Promise<unknown>[] = [];
  if (discordUserId) {
    sends.push((async () => {
      const { sendSignalToUser } = await import('../services/discord/bot');
      if (!await sendSignalToUser(discordUserId, text)) throw new Error('Discord reminder failed');
    })());
  }
  if (feishuOpenId) {
    sends.push((async () => {
      const { sendMessageToUser } = await import('../services/feishu/bot');
      if (!await sendMessageToUser(feishuOpenId, { text })) throw new Error('Feishu reminder failed');
    })());
  }
  const results = await Promise.allSettled(sends);
  const failure = results.find(result => result.status === 'rejected');
  if (failure?.status === 'rejected') throw failure.reason;

  logger.info(`Remind sent: delivery=${deliveryId}`);
}

export const remindWorker = new Worker<RemindJobData>(
  'remind',
  processReminder,
  { connection, concurrency: 5, autorun: false }
);

remindWorker.on('failed', (job, err) => {
  logger.error(`Remind job ${job?.id} failed:`, err);
});
