import { redisClient } from '../../db/redis';
import { config } from '../../config';
import { logger } from '../../utils/logger';
import { createHash } from 'crypto';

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
  triggerType?: string;
  changePercent?: number;
}

function itemDedupKey(item: RawNewsItem): string | undefined {
  const externalId = item.externalId?.trim();
  const url = item.url?.trim();
  const title = item.title?.trim().replace(/\s+/g, ' ').toLowerCase();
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

