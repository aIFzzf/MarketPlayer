import cron from 'node-cron';
import { config } from '../../config';
import { getAllUsers } from '../../db/queries';
import { redisClient } from '../../db/redis';
import { buildDailyMarketReview, dailyReviewDate, pushDailyMarketReview } from '../market-data/daily-review';
import { logger } from '../../utils/logger';

const pending = new Set<Promise<void>>();

/** Redis failure skips delivery: a process-local fallback cannot prevent duplicates. */
export async function runDailyReview(now = new Date()): Promise<void> {
  const users = (await getAllUsers()).filter(user => user.isActive
    && (user.notificationChannels ?? ['discord']).length > 0
    && user.notificationPreferences?.events?.daily_review !== false);
  if (!users.length) return;
  const review = await buildDailyMarketReview();
  const date = dailyReviewDate(now);
  for (const user of users) {
    try {
      const claimed = await redisClient.set(`daily:review:${user.id}:${date}`, '1', { NX: true, EX: 172800 });
      if (!claimed) continue;
      // Keep the claim even after partial/ambiguous transport failures, to avoid resending
      // to channels that already accepted it. Manual pushes remain available for retries.
      await pushDailyMarketReview(user, review);
    } catch (error) {
      logger.error(`Daily review failed for user ${user.id}`, error);
    }
  }
}

export function startDailyReviewScheduler(): cron.ScheduledTask {
  const task = cron.schedule(config.DAILY_REVIEW_CRON, () => {
    const running = runDailyReview().catch(error => { logger.error('Daily review scheduler failed', error); });
    pending.add(running);
    void running.finally(() => pending.delete(running));
  }, { timezone: 'Asia/Shanghai' });
  logger.info('Daily market review scheduler started');
  return task;
}

export async function drainDailyReviewScheduler(): Promise<void> {
  await Promise.allSettled([...pending]);
}
