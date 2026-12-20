import { randomUUID } from 'crypto';
import { getUserById } from '../../db/queries';
import { NotificationChannelName, preMarketNotificationsEnabled, User } from '../../models/user';
import { publishTradingEvent } from '../notification/events';
import { createNotificationPayload } from '../notification/payload';
import type { DeliveryResult, NotificationPayload } from '../notification/types';
import { TradeError } from '../trading/errors';
import type { PreMarketReport } from './pre-market-report';
import { getPreMarketSettings, PreMarketMarket, preMarketQuery } from './pre-market-store';

type PushRequest = { market: PreMarketMarket; build: () => Promise<PreMarketReport> } & (
  | { source: 'scheduled'; reportDate: string }
  | { source: 'manual'; requestId?: string; strategyPrompt: string }
);
type ChannelResult = DeliveryResult | { status: 'unknown' | 'pending'; error?: string };
type Results = Partial<Record<NotificationChannelName, ChannelResult>>;
interface StoredReport {
  id: string;
  payload: PreMarketReport;
  source: 'scheduled' | 'manual' | 'legacy';
  requestKey: string | null;
  results: Results;
}
export type PreMarketHistoryEntry = PreMarketReport &
  Pick<StoredReport, 'id' | 'source' | 'results'> & { requestId?: string };

// A stale "sending" row means the transport may already have accepted the
// message. It is deliberately not made eligible again on timeout or restart.
const reportFields = `r.id, r.payload, r.source, r.request_key, COALESCE((
    SELECT jsonb_object_agg(d.channel, jsonb_strip_nulls(jsonb_build_object(
      'status', CASE WHEN d.status = 'sending' THEN 'unknown' ELSE d.status END,
      'error', d.error, 'messageId', d.message_id, 'channelId', d.channel_id
    ))) FROM pre_market_deliveries d WHERE d.report_id = r.id
  ), '{}'::jsonb) AS results`;

export async function listPreMarketReports(
  userId: string, options: { market?: PreMarketMarket; limit?: number } = {},
): Promise<PreMarketHistoryEntry[]> {
  const limit = Math.min(50, Math.max(1, Math.trunc(options.limit ?? 15)));
  const rows = await preMarketQuery<StoredReport>(
    `SELECT ${reportFields} FROM pre_market_reports r
     WHERE r.user_id = $1 AND ($2::text IS NULL OR r.market = $2)
     ORDER BY r.created_at DESC, r.id LIMIT $3`, [userId, options.market, limit]);
  return rows.map(row => ({
    ...row.payload, id: row.id, source: row.source, results: row.results,
    ...(row.source === 'manual' && row.requestKey ? { requestId: row.requestKey.slice('manual:'.length) } : {}),
  }));
}

async function findReport(userId: string, key: string): Promise<StoredReport | undefined> {
  const rows = await preMarketQuery<StoredReport>(
    `SELECT ${reportFields} FROM pre_market_reports r WHERE r.user_id = $1 AND r.request_key = $2`,
    [userId, key]);
  return rows[0];
}

async function recordReport(user: User, report: PreMarketReport, key: string, source: PushRequest['source']): Promise<void> {
  // The immutable report and its exact recipient channels commit together.
  // Replaying a request cannot add a newly enabled channel to an old report.
  await preMarketQuery(
    `WITH saved AS (
       INSERT INTO pre_market_reports
         (user_id, market, report_date, title, strategy_prompt, ai_status, ai_model, summary_text, payload, source, request_key)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (user_id, request_key) DO NOTHING RETURNING id
     )
     INSERT INTO pre_market_deliveries (report_id, channel)
     SELECT saved.id, channel FROM saved CROSS JOIN unnest($12::text[]) AS channel`,
    [user.id, report.market, report.reportDate, report.title, report.strategyPrompt, report.aiStatus,
      report.aiModel, report.summaryText, JSON.stringify(report), source, key,
      [...new Set(user.notificationChannels ?? ['discord'])]]);
}

export async function preMarketRecipient(userId: string): Promise<User> {
  const user = await getUserById(userId).catch(() => {
    throw new TradeError(503, '无法读取盘前通知设置，请稍后重试');
  });
  if (!user || !user.isActive) throw new TradeError(404, 'User not found');
  if (!preMarketNotificationsEnabled(user)) throw new TradeError(409, '盘前通知已关闭，请先在通知设置中启用');
  return user;
}

async function sendChannel(
  user: User, reportId: string, channel: NotificationChannelName, payload: NotificationPayload,
): Promise<void> {
  const { pushNotification } = await import('../notification/pusher');
  // Once the channel is called, losing its response cannot prove non-delivery.
  const response = await pushNotification(user, payload, { channels: [channel] }).catch(() => undefined);
  const receipt = response?.[channel];
  const status = !receipt || receipt.outcomeUnknown ? 'unknown' : receipt.status;
  const error = status === 'unknown' ? 'Delivery outcome unknown' :
    status === 'failed' ? 'Delivery failed' : status === 'skipped' ? 'Channel filtered' : null;
  await preMarketQuery(
    `UPDATE pre_market_deliveries SET status = $3, error = $4, message_id = $5, channel_id = $6, updated_at = NOW()
     WHERE report_id = $1 AND channel = $2 AND status = 'sending'`,
    [reportId, channel, status, error, receipt?.messageId, receipt?.channelId]);
}

export async function pushPreMarketReport(
  user: User, request: PushRequest,
): Promise<{ report: PreMarketReport; results: Results; requestId?: string }> {
  if (!user.isActive || !preMarketNotificationsEnabled(user)) throw new TradeError(409, '盘前通知已关闭');
  const manualId = request.source === 'manual' ? request.requestId ?? randomUUID() : undefined;
  const key = request.source === 'scheduled' ? `scheduled:${request.market}:${request.reportDate}` : `manual:${manualId}`;
  let stored = await findReport(user.id, key);
  if (!stored) {
    const report = await request.build();
    if (report.market !== request.market || (request.source === 'scheduled' && report.reportDate !== request.reportDate)) {
      throw new TradeError(409, '盘前报告与推送任务不匹配');
    }
    await recordReport(user, report, key, request.source);
    stored = await findReport(user.id, key);
  }
  if (!stored?.id) throw new TradeError(503, '盘前报告保存结果未确认');
  if (stored.payload.market !== request.market ||
      (request.source === 'manual' && stored.payload.strategyPrompt !== request.strategyPrompt)) {
    throw new TradeError(409, '该推送请求已用于其他报告');
  }

  // Report generation can be slow. Check the current opt-out again immediately
  // before dispatch, including the automatic market switch for scheduled runs.
  const recipient = await preMarketRecipient(user.id);
  if (request.source === 'scheduled' && !(await getPreMarketSettings(user.id)).enabledMarkets.includes(request.market)) {
    throw new TradeError(409, '该市场的自动推送已关闭');
  }
  const report = { ...stored.payload, id: stored.id };
  const payload = createNotificationPayload('pre_market', report.title, report.summaryText, {
    market: report.market, reportDate: report.reportDate, generatedAt: report.generatedAt,
    benchmarksCount: report.benchmarksCount, aiStatus: report.aiStatus, url: '/trade.html',
  });
  const claimed = await preMarketQuery<{ channel: NotificationChannelName }>(
    `UPDATE pre_market_deliveries SET status = 'sending', updated_at = NOW()
     WHERE report_id = $1 AND status = 'pending' RETURNING channel`, [report.id]);
  if (claimed.length) {
    const deliveries = await Promise.allSettled(claimed.map(({ channel }) => sendChannel(recipient, report.id, channel, payload)));
    const failed = deliveries.find(result => result.status === 'rejected');
    if (failed?.status === 'rejected') throw failed.reason;
  }
  const current = await findReport(user.id, key);
  if (!current) throw new TradeError(503, '盘前报告推送结果未确认');
  if (claimed.length) publishTradingEvent('pre_market', { report, results: current.results }, user.id);
  return { report, results: current.results, ...(manualId ? { requestId: manualId } : {}) };
}
