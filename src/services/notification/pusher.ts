import { createHash } from 'crypto';
import { headlineKey, isDemoNews, scoreNewsImportance, NewsImportanceScore } from '../news/quality-filter';
import { claimSemanticEvent, resetSemanticDedupCacheForTests } from '../news/event';
import { analyzeNewsImpact, formatNewsPushBody } from '../news/impact-analyzer';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import { getUserById, getOrder, getSignal, getAllUsers } from '../../db/queries';
import { redisClient } from '../../db/redis';
import { Order, PositionProtection } from '../../models/order';
import { NotificationChannelName, User } from '../../models/user';
import { Signal, SignalDelivery, RiskCheckResult, NewsItem } from '../../models/signal';
import { AccountSnapshot } from '../../models/position';
import { AnalysisResult } from '../ai/analyzer';
import { logger } from '../../utils/logger';
import { getLatestPrice } from '../market-data';
import { escapeHtml, protectionSummary } from './formatting';
import { discordBrokerLink } from './broker-link';
import { FeishuCard, FeishuCardAction } from '../feishu/types';

import { publishTradingEvent } from './events';
import { notificationRegistry } from './registry';
import { createNotificationPayload } from './payload';
import { DeliveryResults, NotificationPayload, NotificationReceipt, ChannelOverrides } from './types';
export type { NotificationPayload, NotificationChannel } from './types';
export { notificationRegistry } from './registry';

// Discord
import { editMessage, sendSignalToUser as sendDiscordMessage } from '../discord/bot';
import {
  buildNormalSignalMessage,
  buildWarningSignalMessage,
  buildNewsOnlyMessage,
} from '../discord/formatter';

// Feishu
import { sendMessageToUser as sendFeishuMessage, updateMessage } from '../feishu/bot';
import {
  buildNormalSignalCard,
  buildWarningSignalCard,
  buildNewsOnlyCard,
} from '../feishu/formatter';

// Email
import { sendEmail } from '../email/mailer';
import {
  buildSignalEmailHtml,
  buildWarningSignalEmailHtml,
  buildNewsOnlyEmailHtml,
} from '../email/formatter';

async function publishOrderUpdate(id: string, userId: string): Promise<Order | null> {
  try {
    const order = id ? await getOrder(id) : null;
    if (order) publishTradingEvent('order', order, userId);
    return order;
  } catch (error) { logger.warn('Order notification event deferred', error); }
  return null;
}

export type PushResult = Partial<Record<NotificationChannelName, NotificationReceipt | null>>;

/** Public dispatcher for trading events, daily reviews and the settings test API. */
export async function pushNotification(user: User, payload: NotificationPayload, options: {
  channels?: NotificationChannelName[]; overrides?: ChannelOverrides; test?: boolean;
} = {}): Promise<DeliveryResults> {
  return notificationRegistry.dispatch(user, payload, options);
}

async function pushLegacyCompatible(user: User, payload: NotificationPayload, overrides: ChannelOverrides = {}): Promise<PushResult> {
  const deliveries = await pushNotification(user, payload, { overrides });
  const result: PushResult = {};
  for (const name of Object.keys(deliveries) as NotificationChannelName[]) {
    const delivery = deliveries[name]!;
    if (delivery.status === 'skipped') continue;
    const receipt: NotificationReceipt = {};
    if (delivery.messageId !== undefined) receipt.messageId = delivery.messageId;
    if (delivery.channelId !== undefined) receipt.channelId = delivery.channelId;
    result[name] = delivery.status === 'sent' ? receipt : null;
  }
  return result;
}

export async function pushSignalToUser(
  user: User, signal: Signal, delivery: SignalDelivery, riskCheck: RiskCheckResult, accountSnapshot: AccountSnapshot,
): Promise<PushResult> {
  publishTradingEvent('signal', { signal, delivery, riskCheck }, user.id);
  let referencePrice: number | null = null;
  try { referencePrice = await getLatestPrice(signal.symbol, signal.market); }
  catch (error) { logger.warn(`Signal reference quote unavailable for ${signal.symbol}`, error); }
  const payload = createNotificationPayload('signal', `MarketPlayer 信号 ${signal.symbol}`, [
    `${signal.symbol} ${signal.direction} | 仓位: ${signal.suggestedPositionPct}%`, signal.reasoning,
    protectionSummary(signal), ...riskCheck.warningMessages,
    ...(referencePrice == null ? [] : [`参考价格: ${referencePrice}`]),
  ].join('\n'), { market: signal.market, symbol: signal.symbol, signalId: signal.id, deliveryId: delivery.id });
  return pushLegacyCompatible(user, payload, {
    discord: () => user.discordUserId ? sendDiscordMessage(user.discordUserId, riskCheck.status === 'warning'
      ? buildWarningSignalMessage(signal, delivery, riskCheck, referencePrice)
      : buildNormalSignalMessage(signal, delivery, riskCheck, accountSnapshot, referencePrice)) : Promise.resolve(null),
    feishu: () => sendFeishuMessage(user.feishuOpenId!, { card: riskCheck.status === 'warning'
      ? buildWarningSignalCard(signal, delivery, riskCheck, referencePrice)
      : buildNormalSignalCard(signal, delivery, riskCheck, accountSnapshot, referencePrice) }),
    email: () => sendEmail({ to: user.email!, ...(riskCheck.status === 'warning'
      ? buildWarningSignalEmailHtml(signal, delivery, riskCheck, referencePrice)
      : buildSignalEmailHtml(signal, delivery, riskCheck, accountSnapshot, referencePrice)) }),
  });
}

export const NEWS_PUSH_RATE_LIMITS = {
  maxPerHour: 3,
  maxPer24h: 12,
  criticalExtraSlots: 2,
  criticalMinScore: 90,
} as const;

const memoryPushTimestampsByUser = new Map<string, Array<{ ts: number; critical: boolean }>>();

export function resetNewsPushGateStateForTests(): void {
  memoryPushTimestampsByUser.clear();
  resetSemanticDedupCacheForTests();
}

// Collapse identical headlines across sources and markets, retaining numeric revisions.
async function claimHeadline(userId: string, item: NewsItem): Promise<boolean> {
  const title = headlineKey(item);
  const digest = createHash('sha256').update(title).digest('hex');
  try {
    if (typeof redisClient?.set === 'function') {
      return !!await redisClient.set(`news:headline:${userId}:${digest}`, '1', { NX: true, EX: 86400 });
    }
    return true;
  } catch { return true; } // Best effort when Redis is unavailable.
}

function getQuotaBuckets(userId: string, now = new Date()) {
  const hourBucket = now.toISOString().slice(0, 13); // YYYY-MM-DDTHH
  const dayBucket = now.toISOString().slice(0, 10);  // YYYY-MM-DD
  return {
    totalHourKey: `news:push:rate:1h:${userId}:${hourBucket}`,
    totalDayKey: `news:push:rate:24h:${userId}:${dayBucket}`,
    stdHourKey: `news:push:rate:std:1h:${userId}:${hourBucket}`,
    stdDayKey: `news:push:rate:std:24h:${userId}:${dayBucket}`,
  };
}

function hasRedisQuotaClient(): boolean {
  return typeof redisClient?.get === 'function'
    && typeof redisClient?.incr === 'function'
    && typeof redisClient?.expire === 'function';
}

async function hasNewsPushQuota(userId: string, importance: NewsImportanceScore): Promise<boolean> {
  const isCritical = importance.score >= NEWS_PUSH_RATE_LIMITS.criticalMinScore;
  const totalHourLimit = NEWS_PUSH_RATE_LIMITS.maxPerHour + NEWS_PUSH_RATE_LIMITS.criticalExtraSlots;
  const totalDayLimit = NEWS_PUSH_RATE_LIMITS.maxPer24h + NEWS_PUSH_RATE_LIMITS.criticalExtraSlots;

  if (hasRedisQuotaClient()) {
    try {
      const { totalHourKey, totalDayKey, stdHourKey, stdDayKey } = getQuotaBuckets(userId);
      const [totalHourRaw, totalDayRaw, stdHourRaw, stdDayRaw] = await Promise.all([
        redisClient.get(totalHourKey),
        redisClient.get(totalDayKey),
        redisClient.get(stdHourKey),
        redisClient.get(stdDayKey),
      ]);
      const totalHour = Number(totalHourRaw || 0);
      const totalDay = Number(totalDayRaw || 0);
      if (totalHour >= totalHourLimit || totalDay >= totalDayLimit) {
        return false;
      }
      if (!isCritical) {
        const stdHour = Number(stdHourRaw || 0);
        const stdDay = Number(stdDayRaw || 0);
        if (stdHour >= NEWS_PUSH_RATE_LIMITS.maxPerHour || stdDay >= NEWS_PUSH_RATE_LIMITS.maxPer24h) {
          return false;
        }
      }
      return true;
    } catch {
      // Fall back to in-memory sliding window
    }
  }

  const nowMs = Date.now();
  const oneHourAgo = nowMs - 3600 * 1000;
  const oneDayAgo = nowMs - 86400 * 1000;
  const existing = (memoryPushTimestampsByUser.get(userId) || []).filter(entry => entry.ts > oneDayAgo);
  memoryPushTimestampsByUser.set(userId, existing);

  const lastHour = existing.filter(entry => entry.ts > oneHourAgo);
  if (lastHour.length >= totalHourLimit || existing.length >= totalDayLimit) {
    return false;
  }
  if (!isCritical) {
    const stdHour = lastHour.filter(entry => !entry.critical).length;
    const stdDay = existing.filter(entry => !entry.critical).length;
    if (stdHour >= NEWS_PUSH_RATE_LIMITS.maxPerHour || stdDay >= NEWS_PUSH_RATE_LIMITS.maxPer24h) {
      return false;
    }
  }
  return true;
}

async function recordNewsPushQuota(userId: string, importance: NewsImportanceScore): Promise<void> {
  const isCritical = importance.score >= NEWS_PUSH_RATE_LIMITS.criticalMinScore;

  if (hasRedisQuotaClient()) {
    try {
      const { totalHourKey, totalDayKey, stdHourKey, stdDayKey } = getQuotaBuckets(userId);
      const incrWithTtl = async (key: string, ttlSeconds: number) => {
        const next = await redisClient.incr(key);
        if (next === 1) await redisClient.expire(key, ttlSeconds);
      };
      const updates: Array<Promise<void>> = [
        incrWithTtl(totalHourKey, 3600),
        incrWithTtl(totalDayKey, 86400),
      ];
      if (!isCritical) {
        updates.push(incrWithTtl(stdHourKey, 3600), incrWithTtl(stdDayKey, 86400));
      }
      await Promise.all(updates);
      return;
    } catch {
      // Fall back to in-memory sliding window
    }
  }

  const nowMs = Date.now();
  const oneDayAgo = nowMs - 86400 * 1000;
  const existing = (memoryPushTimestampsByUser.get(userId) || []).filter(entry => entry.ts > oneDayAgo);
  existing.push({ ts: nowMs, critical: isCritical });
  memoryPushTimestampsByUser.set(userId, existing);
}

async function authorizeNewsPushForUser(
  userId: string,
  newsItem: NewsItem,
  importance: NewsImportanceScore,
): Promise<boolean> {
  if (!await claimHeadline(userId, newsItem)) return false;
  if (!await claimSemanticEvent(`push:${userId}`, newsItem)) return false;
  if (!await hasNewsPushQuota(userId, importance)) {
    logger.info(`News push rate-limited for user=${userId} (score=${importance.score}, tier=${importance.tier})`);
    return false;
  }
  return true;
}

function didDeliverAnyChannel(results: DeliveryResults | undefined): boolean {
  return !!results && Object.values(results).some(delivery => delivery?.status === 'sent');
}

function didDeliverLegacyChannel(results: PushResult | undefined): boolean {
  return !!results && Object.values(results).some(receipt => receipt != null);
}

export async function pushNewsOnlyToUser(user: User, newsItem: NewsItem, analysis: AnalysisResult): Promise<PushResult> {
  if (isDemoNews(newsItem)) return {};
  const impact = analyzeNewsImpact(newsItem, analysis);
  publishTradingEvent('news', { newsItem: { ...newsItem, impactAnalysis: impact }, analysis }, user.id);
  const importance = scoreNewsImportance(newsItem);
  if (!importance.pushEligible || !await authorizeNewsPushForUser(user.id, newsItem, importance)) return {};
  const payload = createNotificationPayload('news', `[${impact.directionLabel}] ${newsItem.title}`, formatNewsPushBody(newsItem, analysis), {
    market: newsItem.market, symbol: impact.symbols[0] || newsItem.symbols?.[0], newsId: newsItem.id, url: newsItem.url,
    importanceScore: importance.score, importanceTier: importance.tier,
  });
  const result = await pushLegacyCompatible(user, payload, {
    discord: () => user.discordUserId ? sendDiscordMessage(user.discordUserId, buildNewsOnlyMessage(newsItem, analysis)) : Promise.resolve(null),
    feishu: () => sendFeishuMessage(user.feishuOpenId!, { card: buildNewsOnlyCard(newsItem, analysis) }),
    email: () => sendEmail({ to: user.email!, ...buildNewsOnlyEmailHtml(newsItem, analysis) }),
  });
  if (didDeliverLegacyChannel(result)) {
    await recordNewsPushQuota(user.id, importance);
  }
  return result;
}

const SYNTHETIC_DISCORD_ID_RE = /^(?:paper-bt-|test_user_)/i;

/** Returns true for synthetic backtest/test users that must not receive broadcast alerts. */
export function isSyntheticSubscriber(user: Pick<User, 'discordUserId'>): boolean {
  const discordId = typeof user.discordUserId === 'string' ? user.discordUserId.trim() : '';
  return discordId.length > 0 && SYNTHETIC_DISCORD_ID_RE.test(discordId);
}

function selectNewsSubscribers(users: readonly User[]): User[] {
  return users.filter(user =>
    user.isActive
    && !isSyntheticSubscriber(user)
    && Array.isArray(user.notificationChannels)
    && user.notificationChannels.length > 0
    && user.notificationPreferences?.events?.news !== false);
}

async function dispatchNewsBroadcastToSubscribers(
  newsItem: NewsItem,
  importance: NewsImportanceScore,
  payload: NotificationPayload,
): Promise<void> {
  const users = await getAllUsers().catch(() => [] as User[]);
  const targets = selectNewsSubscribers(users);
  if (!targets.length) return;
  await Promise.allSettled(targets.map(async user => {
    if (!await authorizeNewsPushForUser(user.id, newsItem, importance)) return;
    const deliveries = await pushNotification(user, payload);
    if (didDeliverAnyChannel(deliveries)) {
      await recordNewsPushQuota(user.id, importance);
    }
  }));
}

export async function pushRawNewsToSubscribers(newsItem: NewsItem): Promise<void> {
  const importance = scoreNewsImportance(newsItem);
  if (!importance.pushEligible) return;
  const impact = analyzeNewsImpact(newsItem);
  const body = formatNewsPushBody(newsItem);
  const payload = createNotificationPayload('news', `[${impact.directionLabel}] ${newsItem.title}`, body, {
    market: newsItem.market, symbol: impact.symbols[0] || newsItem.symbols?.[0], newsId: newsItem.id, url: newsItem.url,
    importanceScore: importance.score, importanceTier: importance.tier,
  });
  await dispatchNewsBroadcastToSubscribers(newsItem, importance, payload);
}

export async function pushVipBreakingNewsToSubscribers(newsItem: NewsItem): Promise<void> {
  const importance = scoreNewsImportance(newsItem);
  if (isDemoNews(newsItem) || !importance.pushEligible) return;
  const impact = analyzeNewsImpact(newsItem);
  publishTradingEvent('news', { newsItem: { ...newsItem, impactAnalysis: impact } });
  const body = formatNewsPushBody(newsItem);
  const baseTitle = newsItem.title.startsWith('🔴') ? newsItem.title : `🔴 ${newsItem.title}`;
  const title = `${baseTitle} [${impact.directionLabel}]`;
  const payload: NotificationPayload = {
    ...createNotificationPayload('news', title, body, {
      market: newsItem.market, symbol: impact.symbols[0] || newsItem.symbols?.[0], newsId: newsItem.id, url: newsItem.url, vip: true,
      importanceScore: importance.score, importanceTier: importance.tier,
    }),
    urgency: importance.tier === 'critical' ? 'high' : 'high',
  };
  await dispatchNewsBroadcastToSubscribers(newsItem, importance, payload);
}

export async function sendTextToUser(user: User, text: string, payload = createNotificationPayload('order', 'MarketPlayer 通知', text)): Promise<PushResult> {
  return pushLegacyCompatible(user, payload);
}

/** Existing interactive cards remain channel-specific; every delivery uses the registry. */
export async function pushOrderNotification(
  delivery: SignalDelivery, content: string, components: ActionRowBuilder<ButtonBuilder>[] = [],
  cta?: { label: string; url: string },
): Promise<void> {
  const user = await getUserById(delivery.userId);
  if (!user) return;
  const signal = await getSignal(delivery.signalId).catch(() => null);
  const payload = createNotificationPayload('order', 'MarketPlayer 订单状态', content, {
    signalId: delivery.signalId, market: signal?.market, symbol: signal?.symbol, deliveryId: delivery.id,
  });
  if (cta) components = [...components, new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setLabel(cta.label).setURL(discordBrokerLink(cta.url)).setStyle(ButtonStyle.Link),
  )];
  await pushNotification(user, payload, { overrides: {
    discord: async () => {
      if (delivery.discordChannelId && delivery.discordMessageId) {
        await editMessage(delivery.discordChannelId, delivery.discordMessageId, { content, components });
        return { messageId: delivery.discordMessageId, channelId: delivery.discordChannelId };
      }
      return user.discordUserId ? sendDiscordMessage(user.discordUserId, { content, components }) : null;
    },
    feishu: async () => {
      const actions: FeishuCardAction[] = components.flatMap(row => row.components.map(button => {
        const data = button.toJSON();
        const base: FeishuCardAction = { tag: 'button', text: { tag: 'plain_text', content: 'label' in data ? data.label ?? '操作' : '操作' } };
        if ('url' in data) return { ...base, type: 'primary' as const, url: cta?.url ?? data.url };
        const [action, deliveryId, orderToken] = ('custom_id' in data ? data.custom_id : '').split(':');
        return { ...base, value: { action, deliveryId, orderToken } };
      }));
      const card: FeishuCard = { elements: [
        { tag: 'div', text: { tag: 'plain_text', content } },
        ...(actions.length ? [{ tag: 'action', actions }] : []),
      ] };
      if (delivery.feishuMessageId) { await updateMessage(delivery.feishuMessageId, card); return { messageId: delivery.feishuMessageId }; }
      return sendFeishuMessage(user.feishuOpenId!, { card });
    },
    email: () => sendEmail({ to: user.email!, subject: payload.title,
      html: escapeHtml(content).replaceAll('\n', '<br>')
        + (cta ? `<p><a href="${escapeHtml(cta.url)}">${escapeHtml(cta.label)}</a></p>` : ''),
    }),
  } });
}

export async function notifyOrderRetry(
  delivery: SignalDelivery,
  orderId: string,
  retryCount: number,
  maxRetries: number,
  reason?: string
): Promise<void> {
  try {
    await publishOrderUpdate(orderId, delivery.userId);
    await pushOrderNotification(delivery, `⏳ 订单正在自动重试（${retryCount}/${maxRetries}）\n订单ID: ${orderId}\n原因: ${reason ?? '网络或服务暂时不可用'}`);
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    logger.error(`notifyOrderRetry failed for order ${orderId}: ${msg}`);
  }
}

export async function notifyOrderSucceeded(
  delivery: SignalDelivery,
  orderId: string,
  status: string,
  executedPrice?: number,
  deepLink?: string
): Promise<void> {
  try {
    const order = await publishOrderUpdate(orderId, delivery.userId);
    const signal = await getSignal(delivery.signalId).catch(error => {
      logger.warn('Order signal summary unavailable', error);
      return null;
    });
    const link = deepLink ?? order?.deepLink;
    const summary = [
      `标的: ${order?.symbol ?? signal?.symbol ?? '未知'}`,
      `方向: ${order ? (order.direction === 'buy' ? '买入' : '卖出') : (signal?.direction === 'long' ? '买入' : '卖出')}`,
      `数量: ${order?.quantity ?? '待确认'}`,
      protectionSummary(signal ?? {}),
    ].join('\n');
    const detail = link
      ? '请点击下方按钮前往券商完成下单。'
      : `状态: ${status}${executedPrice !== undefined ? `\n成交均价: ${executedPrice}` : ''}`;

    await pushOrderNotification(delivery, `✅ 订单处理成功\n订单ID: ${orderId}\n${summary}\n${detail}`, [],
      link ? { label: '前往券商下单', url: link } : undefined);
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    logger.error(`notifyOrderSucceeded failed for order ${orderId}: ${msg}`);
  }
}

export type ProtectionNotificationEvent = 'activated' | 'stop_loss' | 'take_profit' | 'trailing_stop' | 'closed';

/** Protection alerts are new messages so activation/trigger events remain visible. */
export async function notifyProtectionUpdate(
  protection: PositionProtection, event: ProtectionNotificationEvent, price?: number,
): Promise<void> {
  try {
    const user = await getUserById(protection.userId);
    if (!user) return;
    const labels: Record<ProtectionNotificationEvent, string> = {
      activated: '🛡️ 止损止盈保护已激活', stop_loss: '🛑 止损已触发',
      take_profit: '🎯 止盈已触发', trailing_stop: '🛑 移动止损已触发', closed: '平仓订单已提交',
    };
    const content = [labels[event], `标的: ${protection.symbol}`,
      `方向: ${protection.direction === 'long' ? '做多' : '做空'}`, `数量: ${protection.quantity}`,
      `止损价: ${protection.stopLossPrice ?? '未设置'} | 止盈价: ${protection.takeProfitPrice ?? '未设置'}`,
      `移动止损: ${protection.trailingStopPct == null ? '未设置' : `${protection.trailingStopPct}%`}`,
      ...(price == null ? [] : [`触发/成交价格: ${price}`]),
    ].join('\n');
    await sendTextToUser(user, content, createNotificationPayload('protection', `MarketPlayer ${labels[event]} ${protection.symbol}`, content, {
      event, market: protection.market, symbol: protection.symbol, protectionId: protection.id,
    }));
  } catch (error) { logger.error(`Protection notification failed for ${protection.id}`, error); }
}

export async function notifyOrderFailed(
  delivery: SignalDelivery,
  orderId: string,
  failureType?: string,
  reason?: string
): Promise<void> {
  try {
    await publishOrderUpdate(orderId, delivery.userId);
    const row = new ActionRowBuilder<ButtonBuilder>();
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(`retry_order:${delivery.id}:${delivery.orderToken}`)
        .setLabel('🔁 重试下单')
        .setStyle(ButtonStyle.Primary),
      new ButtonBuilder()
        .setCustomId(`abandon:${delivery.id}:${delivery.orderToken}`)
        .setLabel('❌ 放弃')
        .setStyle(ButtonStyle.Secondary),
    );

    if (failureType === 'price_deviation') {
      row.addComponents(
        new ButtonBuilder()
          .setCustomId(`confirm:${delivery.id}:${delivery.orderToken}`)
          .setLabel('✅ 按市价再试')
          .setStyle(ButtonStyle.Success),
      );
    }

    if (failureType === 'insufficient_funds') {
      row.addComponents(
        new ButtonBuilder()
          .setCustomId(`adjust:${delivery.id}:${delivery.orderToken}`)
          .setLabel('✏️ 调整仓位后确认')
          .setStyle(ButtonStyle.Secondary),
      );
    }

    await pushOrderNotification(delivery, `❌ 订单处理失败\n订单ID: ${orderId}\n类型: ${failureType ?? 'system_error'}\n原因: ${reason ?? '未知错误'}\n请选择补救操作：`, [row]);
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    logger.error(`notifyOrderFailed failed for order ${orderId}: ${msg}`);
  }
}
