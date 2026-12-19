import cron, { ScheduledTask } from 'node-cron';
import { config } from '../../config';
import { getAllUsers } from '../../db/queries';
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

/** Redis failure skips delivery: a process-local fallback cannot prevent duplicates. */
export async function runPreMarketReports(market: PreMarketMarket, now = new Date()): Promise<void> {
  const users = (await getAllUsers()).filter(
    user =>
      user.isActive &&
      (user.notificationChannels ?? ['discord']).length > 0 &&
      user.notificationPreferences?.events?.pre_market !== false,
  );
  if (!users.length) return;

  const snapshot = await collectPreMarketSnapshot(now);
  const reportDate = preMarketReportDate(market, now);
  const reportByPrompt = new Map<string, PreMarketReport>();

  for (const user of users) {
    try {
      const settings = await getPreMarketSettings(user.id);
      if (!settings.enabledMarkets.includes(market)) continue;

      const claimed = await redisClient.set(
        `pre_market:report:${user.id}:${market}:${reportDate}`,
        '1',
        { NX: true, EX: 172800 },
      );
      if (!claimed) continue;

      const effectivePrompt = resolveEffectiveStrategyPrompt(settings, market);
      let report = reportByPrompt.get(effectivePrompt);
      if (!report) {
        report = await buildPreMarketReport({
          market,
          strategyPrompt: effectivePrompt,
          now,
          snapshot,
        });
        reportByPrompt.set(effectivePrompt, report);
      }

      await pushPreMarketReport(user, report);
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
