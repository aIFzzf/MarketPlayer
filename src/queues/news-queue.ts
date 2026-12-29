import { Queue, Worker, Job } from 'bullmq';
import {
  getNewsItem,
  updateNewsItem,
  getSignal,
  getAllUsers,
} from '../db/queries';
import { analyzeNewsItem, AnalysisResult } from '../services/ai/analyzer';
import { createSignalFromAnalysis } from '../services/trading/signals';
import { logger } from '../utils/logger';
import { config } from '../config';
import { redisClient } from '../db/redis';
import { enqueueSignalDeliveries, enqueueNewsOnlyDeliveries } from './delivery-queue';
import { publishTradingEvent } from '../services/notification/events';
import type { NewsItem } from '../models/signal';
import { isSyntheticUser, User } from '../models/user';
import { isDemoNews, isHighSignalNews, scoreNewsImportance } from '../services/news/quality-filter';
import { claimSemanticEvent } from '../services/news/event';
import { pushRawNewsToSubscribers } from '../services/notification/pusher';

function parseRedisConnection(url: string) {
  const u = new URL(url);
  return { host: u.hostname, port: parseInt(u.port || '6379', 10), password: u.password || undefined };
}

const connection = parseRedisConnection(config.REDIS_URL);

export const newsQueue = new Queue('news-processing', {
  connection,
  defaultJobOptions: {
    attempts: 3,
    backoff: { type: 'exponential', delay: 5000 },
    removeOnComplete: 100,
    removeOnFail: 200,
  },
});

// ─── 幂等入队：1小时内同一 newsItemId 只入队一次 ──────────────────────────────

export async function enqueueNewsItem(newsItemId: string): Promise<void> {
  // Live news needs neither a Redis queue nor an AI budget when recommendations are off.
  if (!config.ENABLE_AI_SIGNAL) {
    await processNewsItem(newsItemId);
    return;
  }
  const lockKey = `news:queued:${newsItemId}`;
  const result = await redisClient.set(lockKey, '1', { NX: true, EX: 3600 });
  if (!result) {
    logger.debug(`News item ${newsItemId} already queued within 1h, skipping`);
    return;
  }
  await newsQueue.add('process-news', { newsItemId });
  logger.info(`Queued news item: ${newsItemId}`);
}

interface NewsJobData {
  newsItemId: string;
}

export async function processNewsItem(newsItemId: string): Promise<void> {
  const newsItem = await getNewsItem(newsItemId);
  if (!newsItem) throw new Error(`News item ${newsItemId} not found`);
  if (isDemoNews(newsItem)) return;

  const importance = scoreNewsImportance(newsItem);

  if (!config.ENABLE_AI_SIGNAL) {
    if (isHighSignalNews(newsItem).pass) {
      publishTradingEvent('news', { newsItem });
    }
    if (!importance.pushEligible) {
      logger.debug(`News item ${newsItemId} blocked by push gate (score=${importance.score}, reason=${importance.rejectReason})`);
      return;
    }
    if (newsItem.firstRevision === false || !await claimSemanticEvent('queue', newsItem)) {
      logger.debug(`News item ${newsItemId} deduplicated within 12h semantic window`);
      return;
    }
    await pushRawNewsToSubscribers(newsItem).catch(err => logger.warn('News push failed', err));
    return;
  }

  if (newsItem.firstRevision === false || !await claimSemanticEvent('queue', newsItem)) {
    logger.debug(`News item ${newsItemId} deduplicated within 12h semantic window`);
    return;
  }

  const analysis = await processAnalysis(newsItemId, newsItem);
  const signalId = await processSignal(newsItemId, analysis);
  if (signalId) {
    await processDelivery(signalId);
  } else if (importance.pushEligible) {
    await processNewsOnly(newsItemId, analysis);
  } else {
    logger.debug(`News item ${newsItemId} blocked from news-only push (score=${importance.score}, reason=${importance.rejectReason})`);
  }
}

// ─── 步骤1：AI 分析并写库 ───────────────────────────────────────────────────────

export async function processAnalysis(newsItemId: string, captured?: NewsItem): Promise<AnalysisResult> {
  try {
    const newsItem = captured ?? await getNewsItem(newsItemId);

    if (!newsItem) {
      throw new Error(`News item ${newsItemId} not found`);
    }

    const analysis = await analyzeNewsItem(newsItem);

    await updateNewsItem(newsItemId, {
      aiSummary: analysis.summary,
      aiImpactAnalysis: analysis.impact,
      aiProcessed: true,
      aiProcessedAt: new Date(),
    });

    logger.info(`News item ${newsItemId} analyzed`);
    return analysis;
  } catch (error) {
    logger.error(`processAnalysis failed for newsItemId=${newsItemId}:`, error);
    throw error;
  }
}

// ─── 步骤2：生成信号并写库，返回 signalId 或 null ────────────────────────────────

export async function processSignal(
  newsItemId: string,
  analysis: AnalysisResult,
): Promise<string | null> {
  try {
    const newsItem = await getNewsItem(newsItemId);

    if (!newsItem) {
      throw new Error(`News item ${newsItemId} not found`);
    }

    const signal = await createSignalFromAnalysis(newsItem, analysis);
    return signal?.id ?? null;
  } catch (error) {
    logger.error(`processSignal failed for newsItemId=${newsItemId}:`, error);
    throw error;
  }
}

async function getDeliveryRecipients(): Promise<User[]> {
  const users = await getAllUsers();
  return users.filter(user => user.isActive && !isSyntheticUser(user));
}

// ─── 步骤3：推送信号给所有用户（拆分为独立 delivery job，互不干扰）────────────

export async function processDelivery(signalId: string): Promise<void> {
  try {
    const signal = await getSignal(signalId);
    if (!signal) throw new Error(`Signal ${signalId} not found`);

    const users = await getDeliveryRecipients();
    if (users.length === 0) {
      logger.warn('No users found, skipping signal delivery');
      return;
    }

    await enqueueSignalDeliveries(signalId, users.map((u) => u.id));
  } catch (error) {
    logger.error(`processDelivery failed for signalId=${signalId}:`, error);
    throw error;
  }
}

// ─── 步骤4（可选路径）：推送纯资讯解读给所有用户（拆分为独立 delivery job）────

export async function processNewsOnly(
  newsItemId: string,
  analysis: AnalysisResult,
): Promise<void> {
  try {
    const users = await getDeliveryRecipients();
    if (users.length === 0) {
      logger.warn('No users found, skipping news-only delivery');
      return;
    }

    await enqueueNewsOnlyDeliveries(newsItemId, users.map((u) => u.id), analysis);
  } catch (error) {
    logger.error(`processNewsOnly failed for newsItemId=${newsItemId}:`, error);
    throw error;
  }
}

// ─── BullMQ Worker（薄层调度，不含业务逻辑）──────────────────────────────────────

export const newsWorker = new Worker<NewsJobData>(
  'news-processing',
  async (job: Job<NewsJobData>) => {
    const { newsItemId } = job.data;

    logger.info(`Processing news item: ${newsItemId}`);

    await processNewsItem(newsItemId);
  },
  { connection, concurrency: 3, autorun: false },
);

// 推送逻辑已迁移到 delivery-queue.ts（每用户独立 job，互不干扰）

newsWorker.on('completed', (job) => {
  logger.info(`Job ${job.id} completed`);
});

newsWorker.on('failed', (job, err) => {
  logger.error(`Job ${job?.id} failed:`, err);
});
