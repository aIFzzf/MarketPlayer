import cron, { ScheduledTask } from 'node-cron';
import { getAllUsers, getUserById } from '../../db/queries';
import { User } from '../../models/user';
import { logger } from '../../utils/logger';
import { getForwardMacroTimeline, MacroTimelineEvent } from '../market-data/macro-timeline';
import { createNotificationPayload } from '../notification/payload';
import { pushNotification } from '../notification/pusher';

const DEFAULT_WEEKLY_CRON = process.env.WEEKLY_EVENTS_CRON || '0 20 * * 0'; // Every Sunday 20:00
const DEFAULT_WEEKLY_TIMEZONE = process.env.WEEKLY_EVENTS_TIMEZONE || 'Asia/Shanghai';

export interface WeeklyEventsDigest {
  title: string;
  body: string;
  events: MacroTimelineEvent[];
  windowStart: string;
  windowEnd: string;
}

function categoryEmoji(cat: MacroTimelineEvent['category']): string {
  if (cat === 'macro_data') return '📊';
  if (cat === 'earnings') return '💼';
  return '🏛️';
}

function addDaysIso(baseDate: Date, days: number): string {
  const d = new Date(baseDate.getTime() + days * 86400000);
  return d.toISOString().slice(0, 10);
}

export async function buildWeeklyEventsDigest(
  referenceDate = new Date(),
  lookaheadDays = 10,
): Promise<WeeklyEventsDigest> {
  const all = await getForwardMacroTimeline(referenceDate);
  let upcoming = all.filter(ev => ev.daysUntil >= 0 && ev.daysUntil <= lookaheadDays);
  if (upcoming.length === 0) {
    upcoming = all.slice(0, 5);
  }

  const windowStart = referenceDate.toISOString().slice(5, 10);
  const windowEnd = addDaysIso(referenceDate, lookaheadDays).slice(5, 10);
  const title = `📅 下周重大财经与政治事件前瞻（${windowStart} ~ ${windowEnd} · 共 ${upcoming.length} 项）`;

  const lines: string[] = [];
  if (upcoming.length === 0) {
    lines.push('未来一周暂无高影响宏观数据、财报或政治排期事件。');
  } else {
    for (const ev of upcoming) {
      const impTag = ev.importance === 'high' ? '【高影响】' : '';
      const syms = ev.symbols.length ? `｜标的: ${ev.symbols.slice(0, 3).join(', ')}` : '';
      lines.push(`${ev.date} ${categoryEmoji(ev.category)} ${impTag}${ev.title}`);
      lines.push(`  └ ${ev.detail}${syms}`);
    }
  }

  return {
    title,
    body: lines.join('\n'),
    events: upcoming,
    windowStart: referenceDate.toISOString().slice(0, 10),
    windowEnd: addDaysIso(referenceDate, lookaheadDays),
  };
}

let inflightPush: Promise<unknown> | null = null;

export async function runWeeklyEventsPush(options: {
  userId?: string;
  lookaheadDays?: number;
} = {}): Promise<{ sentUsers: number; eventCount: number; title: string; body: string }> {
  const digest = await buildWeeklyEventsDigest(new Date(), options.lookaheadDays ?? 10);
  const payload = createNotificationPayload('daily_review', digest.title, digest.body, {
    url: '/dashboard/macro.html#lei',
  });

  let targets: User[] = [];
  if ('userId' in options) {
    if (options.userId) {
      const user = await getUserById(options.userId).catch(() => null);
      if (user && user.isActive && Array.isArray(user.notificationChannels) && user.notificationChannels.length > 0) {
        targets = [user];
      }
    }
  } else {
    const users = await getAllUsers().catch(() => [] as User[]);
    targets = users.filter(
      user =>
        user.isActive &&
        Array.isArray(user.notificationChannels) &&
        user.notificationChannels.length > 0 &&
        user.notificationPreferences?.events?.daily_review !== false,
    );
  }

  let sentUsers = 0;
  await Promise.allSettled(
    targets.map(async user => {
      const res = await pushNotification(user, payload);
      const anySent = Object.values(res).some(r => r?.status === 'sent');
      if (anySent) sentUsers++;
    }),
  );

  logger.info('Weekly upcoming events push completed', {
    sentUsers,
    targetUsers: targets.length,
    eventCount: digest.events.length,
  });

  return {
    sentUsers,
    eventCount: digest.events.length,
    title: digest.title,
    body: digest.body,
  };
}

export function startWeeklyEventsScheduler(): ScheduledTask {
  const task = cron.schedule(
    DEFAULT_WEEKLY_CRON,
    () => {
      if (inflightPush) return;
      inflightPush = runWeeklyEventsPush()
        .catch(error => {
          logger.error('Weekly upcoming events scheduler failed:', error);
        })
        .finally(() => {
          inflightPush = null;
        });
    },
    { timezone: DEFAULT_WEEKLY_TIMEZONE },
  );
  logger.info(
    `Weekly upcoming events scheduler started (cron=${DEFAULT_WEEKLY_CRON}, tz=${DEFAULT_WEEKLY_TIMEZONE})`,
  );
  return task;
}

export async function drainWeeklyEventsScheduler(): Promise<void> {
  if (inflightPush) {
    await inflightPush.catch(() => {});
  }
}
