import { randomUUID } from 'crypto';
import cron, { ScheduledTask } from 'node-cron';
import { config } from '../../config';
import { getAllUsers } from '../../db/queries';
import { preMarketNotificationsEnabled } from '../../models/user';
import { redisClient } from '../../db/redis';
import { logger } from '../../utils/logger';
import {
  buildPreMarketReport,
  collectPreMarketSnapshot,
  getPreMarketSettings,
  PreMarketMarket,
  PreMarketReport,
  preMarketReportDate,
  pushPreMarketReport,
  resolveEffectiveStrategyPrompt,
} from '../market-data/pre-market-report';

const pending = new Set<Promise<void>>();

// Only the lease owner may extend or release it. The durable report/channel
// records still prevent duplicates if Redis expires a lease mid-delivery.
const finishClaim = `
  if redis.call('get', KEYS[1]) ~= ARGV[1] then return 0 end
  if ARGV[2] == 'done' then return redis.call('expire', KEYS[1], 172800) end
  return redis.call('del', KEYS[1])`;

/** Redis failure skips delivery: a process-local fallback cannot prevent duplicates. */
export async function runPreMarketReports(market: PreMarketMarket, now = new Date()): Promise<void> {
  const users = (await getAllUsers()).filter(
    user =>
      user.isActive &&
      (user.notificationChannels ?? ['discord']).length > 0 &&
      preMarketNotificationsEnabled(user),
  );
  if (!users.length) return;

  let snapshot: Awaited<ReturnType<typeof collectPreMarketSnapshot>> | undefined;
  const reportDate = preMarketReportDate(market, now);
  const reportByPrompt = new Map<string, PreMarketReport>();

  for (const user of users) {
    try {
      const settings = await getPreMarketSettings(user.id);
      if (!settings.enabledMarkets.includes(market)) continue;

      const key = `pre_market:report:${user.id}:${market}:${reportDate}`;
      const owner = randomUUID();
      const claimed = await redisClient.set(key, owner, { NX: true, EX: 300 });
      if (!claimed) continue;

      const effectivePrompt = resolveEffectiveStrategyPrompt(settings, market);
      let done = false;
      try {
        await pushPreMarketReport(user, {
          source: 'scheduled', market, reportDate,
          build: async () => {
            let report = reportByPrompt.get(effectivePrompt);
            if (!report) {
              snapshot ??= await collectPreMarketSnapshot(now);
              report = await buildPreMarketReport({ market, strategyPrompt: effectivePrompt, now, snapshot });
              reportByPrompt.set(effectivePrompt, report);
            }
            return report;
          },
        });
        done = true;
      } finally {
        await redisClient.eval(finishClaim, {
          keys: [key], arguments: [owner, done ? 'done' : 'release'],
        });
      }
    } catch (error) {
      logger.error(`Pre-market report (${market}) failed for user ${user.id}`, error);
    }
  }
}

export function startPreMarketSchedulers(): ScheduledTask[] {
  const scheduleMarket = (market: PreMarketMarket, cronExpr: string, timezone: string): ScheduledTask => {
    const task = cron.schedule(
      cronExpr,
      () => {
        const running = runPreMarketReports(market).catch(error => {
          logger.error(`Pre-market scheduler (${market}) failed`, error);
        });
        pending.add(running);
        void running.finally(() => pending.delete(running));
      },
      { timezone },
    );
    logger.info(`Pre-market scheduler started (market=${market}, cron=${cronExpr}, tz=${timezone})`);
    return task;
  };

  return [
    scheduleMarket('hk', config.PRE_MARKET_HK_CRON, 'Asia/Hong_Kong'),
    scheduleMarket('us', config.PRE_MARKET_US_CRON, 'America/New_York'),
  ];
}

export async function drainPreMarketSchedulers(): Promise<void> {
  await Promise.allSettled([...pending]);
}
