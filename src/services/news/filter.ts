import { redisClient } from '../../db/redis';
import { config } from '../../config';
import { logger } from '../../utils/logger';
import { createHash } from 'crypto';
import {
  claimSemanticEvent,
  resetSemanticDedupCacheForTests,
  SEMANTIC_DEDUP_WINDOW_SECONDS,
  stripHeadlineDecorations,
} from './event';
import { isHighSignalNews } from './quality-filter';

export { claimSemanticEvent, resetSemanticDedupCacheForTests, SEMANTIC_DEDUP_WINDOW_SECONDS };

export interface FilterResult {
  pass: boolean;
  reason?: string;
}

export interface RawNewsItem {
  symbol?: string;
  market: string;
  source?: string;
  externalId?: string;
  url?: string;
  title?: string;
  content?: string;
  triggerType?: string;
  changePercent?: number;
}

const HARD_PREFILTER_REJECT_REASONS = new Set([
  'demo',
  'commentary_or_explainer',
  'markets_pulse_or_poll',
  'retail_tutorial_or_idea',
  'social_spam_link',
  'routine_market_wrap',
  'year_in_review_roundup',
  'editorial_bluster',
  'minor_regional_news',
  'generic_macro_opinion',
  'minor_private_deal',
  'social_fluff',
  'non_financial_sports',
  'market_research_pr',
  'pundit_commentary',
  'retail_opinion_source',
  'non_financial_incident',
  'entertainment_feature',
  'profile_or_show',
  'section_or_topic_stub',
  'non_financial_weather',
  'non_financial_diplomacy',
  'ticker_or_quote_stub',
  'quote_or_section_stub',
  'stock_analysis_stub',
  'non_financial_ecology',
  'lifestyle_or_feature',
  'retail_pundit_clickbait',
  'retail_stock_listicle',
]);

function itemDedupKey(item: RawNewsItem): string | undefined {
  const externalId = item.externalId?.trim();
  const url = item.url?.trim();
  const stripped = item.title ? stripHeadlineDecorations(item.title) : '';
  const title = (stripped || item.title || '').trim().replace(/\s+/g, ' ').toLowerCase();
  const identity = externalId
    ? `id:${item.source ?? ''}:${externalId}`
    : url ? `url:${url}` : title ? `title:${title}` : undefined;
  if (!identity) return undefined;
  return `news:item:${item.market}:${createHash('sha256').update(identity).digest('hex')}`;
}

function getToday(): string {
  return new Date().toISOString().split('T')[0];
}

function getCurrentHourBlock(): string {
  const now = new Date();
  const hourBlock = Math.floor(now.getHours() / 4);
  return `${now.toISOString().split('T')[0]}-${hourBlock}`;
}

export async function preFilter(newsItem: RawNewsItem): Promise<FilterResult> {
  // 规则0：硬噪声拦截（社论、零售教程、垃圾导流链接、盘面水文等）
  if (newsItem.title?.trim()) {
    const quality = isHighSignalNews({
      title: newsItem.title,
      content: newsItem.content,
      source: newsItem.source,
      url: newsItem.url,
    });
    if (!quality.pass && quality.reason && HARD_PREFILTER_REJECT_REASONS.has(quality.reason)) {
      return { pass: false, reason: quality.reason };
    }
  }

  // 规则1：涨跌幅过滤（仅对市场异动类）
  if (newsItem.triggerType === 'anomaly') {
    const changePercent = Math.abs(newsItem.changePercent ?? 0);
    if (changePercent < 3) {
      return { pass: false, reason: 'change_below_threshold' };
    }
  }

  const itemKey = itemDedupKey(newsItem);
  if (itemKey && await redisClient.get(itemKey)) {
    return { pass: false, reason: 'duplicate_item' };
  }

  // Symbol cooldowns must never share an empty-symbol key.
  const symbol = newsItem.symbol?.trim();
  if (symbol && await redisClient.get(`news:recent:${symbol}:${newsItem.market}`)) {
    return { pass: false, reason: 'duplicate_within_1h' };
  }

  // 规则3：BTC 每4小时限制
  if (newsItem.market === 'btc') {
    const btcKey = `btc:signal:count:${getCurrentHourBlock()}`;
    const count = await redisClient.get(btcKey);
    if (Number(count) >= 1) {
      return { pass: false, reason: 'btc_rate_limit' };
    }
  }

  // 规则4：AI 日调用上限检查
  const todayCalls = await redisClient.get(`ai:daily:calls:${getToday()}`);
  if (Number(todayCalls) >= config.AI_DAILY_CALL_LIMIT) {
    return { pass: false, reason: 'daily_call_limit_reached' };
  }

  return { pass: true };
}

// 通过后设置去重标记
export function markAsProcessed(item: RawNewsItem): Promise<void>;
export function markAsProcessed(symbol: string, market: string): Promise<void>;
export async function markAsProcessed(itemOrSymbol: RawNewsItem | string, market?: string): Promise<void> {
  const item = typeof itemOrSymbol === 'string'
    ? { symbol: itemOrSymbol, market: market! }
    : itemOrSymbol;
  const itemKey = itemDedupKey(item);
  if (itemKey) await redisClient.setEx(itemKey, 86400, '1');
  const symbol = item.symbol?.trim();
  if (symbol) {
    await redisClient.setEx(`news:recent:${symbol}:${item.market}`, 3600, '1');
  }
  logger.debug(`Marked news item (${item.market}) as processed`);
}

// BTC 计数增加
export async function incrementBTCCount(): Promise<void> {
  const btcKey = `btc:signal:count:${getCurrentHourBlock()}`;
  const result = await redisClient.incr(btcKey);
  if (result === 1) {
    await redisClient.expire(btcKey, 14400); // 4小时过期，仅首次创建 key 时设置
  }
}
