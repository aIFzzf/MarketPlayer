import { proxyAwareFetch } from '../../../utils/http';
import { NewsItem } from '../../../models/signal';
import { Market } from '../../../types/market';
import { logger } from '../../../utils/logger';
import { canonicalizeNewsUrl, parseRSSItems } from '../utils/rss';
import { parseRetryAfterMs } from '../utils/rss-feed-cache';
import {
  isGoogleNewsCoolingDown,
  isGoogleNewsUrl,
  recordGoogleNewsRateLimit,
  recordGoogleNewsSuccess,
  resetGoogleNewsThrottleForTests,
  runWithGoogleNewsThrottle,
} from '../utils/google-news-throttle';

const FEEDS = [
  { section: 'markets', query: 'markets OR stocks' },
  { section: 'technology', query: 'technology OR Apple OR Nvidia' },
  { section: 'economics', query: 'economy OR fed OR china' },
];

const FEED_CACHE_TTL_MS = 3 * 60 * 1000;
const RATE_LIMIT_BACKOFF_MS = 10 * 60 * 1000;
const ERROR_BACKOFF_MS = 2 * 60 * 1000;

interface FeedCacheEntry {
  items: Partial<NewsItem>[];
  fetchedAt: number;
  backoffUntil: number;
}

const feedCache = new Map<string, FeedCacheEntry>();
const feedInFlight = new Map<string, Promise<Partial<NewsItem>[]>>();

export function resetBloombergFeedCache(): void {
  feedCache.clear();
  feedInFlight.clear();
  resetGoogleNewsThrottleForTests();
}

export function canonicalizeBloombergUrl(rawUrl: string): string {
  return canonicalizeNewsUrl(rawUrl);
}

function normalizeTitleKey(title: string): string {
  return title
    .toLowerCase()
    .replace(/['"`“”‘’]/g, '')
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ')
    .trim();
}

function sanitizeGoogleFallbackContent(description: string, headline: string): string | undefined {
  if (!description.trim()) return undefined;
  const plain = description
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!plain) return undefined;
  const isGoogleStub = /https?:\/\/news\.google\.com\//i.test(description);
  const plainWithoutPublisher = plain.replace(/\s*Bloomberg(?:\.com)?\s*$/i, '').trim();
  if (
    isGoogleStub &&
    (!plainWithoutPublisher || normalizeTitleKey(plainWithoutPublisher) === normalizeTitleKey(headline))
  ) {
    return undefined;
  }
  return plain;
}

const SYMBOL_PATTERNS: [string, RegExp][] = [
  ['AAPL', /\b(?:Apple|AAPL)\b/i],
  ['NVDA', /\b(?:Nvidia|NVDA)\b/i],
  ['TSLA', /\b(?:Tesla|TSLA)\b/i],
  ['MSFT', /\b(?:Microsoft|MSFT)\b/i],
  ['AMZN', /\b(?:Amazon|AMZN)\b/i],
  ['GOOGL', /\b(?:Google|Alphabet|GOOGL|GOOG)\b/i],
  ['META', /\b(?:Meta|META)\b/],
  ['700.HK', /\b(?:Tencent|0?700\.HK)\b/i],
  ['9988.HK', /\b(?:Alibaba|9988\.HK)\b/i],
  ['BTC', /\b(?:Bitcoin|BTC)\b/i],
];

const CRYPTO_PATTERN =
  /\b(?:bitcoin|btc|ethereum|eth|crypto(?:currency|currencies)?|stablecoins?|solana|dogecoin|binance|coinbase|digital\s+assets?)\b/i;

const A_SHARE_PATTERN =
  /\b(?:csi\s*300|shanghai\s+composite|shenzhen\s+(?:component|stocks?|shares?)|a-shares?|onshore\s+china\s+stocks?|chinext|star\s+market)\b/i;

const HK_PATTERN =
  /\b(?:hang\s+seng|hkex|hong\s+kong\s+(?:stocks?|shares?|equit(?:y|ies)|ipo|market)|tencent|alibaba|meituan|jd\.com|xiaomi|byd|0?700\.hk|9988\.hk|3690\.hk)\b/i;

const MACRO_PATTERN =
  /\b(?:central\s+bank|federal\s+reserve|\bfed\b|fomc|ecb|european\s+central\s+bank|boj|bank\s+of\s+japan|pboc|bank\s+of\s+england|boe|imf|world\s+bank|treasur(?:y|ies)|sovereign\s+debt|bond\s+yields?|yield\s+curve|interest\s+rates?|rate\s+(?:cut|cuts|hike|hikes|decision|hold)|inflation|cpi|ppi|pce|gdp|payrolls?|unemployment|jobless\s+claims|recession|tariffs?|trade\s+war|sanctions?|crude\s+oil|oil\s+prices?|brent|wti|opec\+?|gold\s+prices?|bullion|commodit(?:y|ies)|hormuz|ukraine|russia|iran|middle\s+east|geopolit|currency|dollar|yen|euro|pound|yuan|renminbi|fx\b|g20|g7)\b/i;

const US_EQUITY_PATTERN =
  /\b(?:s&p\s*500|nasdaq|dow\s+jones|wall\s+street|nyse|u\.s\.\s+stocks?|us\s+stocks?|apple|aapl|nvidia|nvda|tesla|tsla|microsoft|msft|amazon|amzn|alphabet|google|meta\s+platforms|earnings|guidance|ipo|sec\b)\b/i;

export function classifyBloombergMarket(
  title: string,
  content = '',
  section?: string,
): Market {
  const text = `${title} ${content.replace(/<[^>]*>/g, ' ')}`;

  if (CRYPTO_PATTERN.test(text)) return 'btc';
  if (A_SHARE_PATTERN.test(text)) return 'a';
  if (HK_PATTERN.test(text)) return 'hk';
  if (MACRO_PATTERN.test(text)) return 'macro';
  if (US_EQUITY_PATTERN.test(text)) return 'us';

  return section === 'economics' ? 'macro' : 'us';
}

export function extractBloombergSymbols(title: string, content = ''): string[] {
  // Ignore HTML attributes/URLs, which can contain unrelated ticker strings.
  const text = `${title} ${content.replace(/<[^>]*>/g, ' ')}`;
  return SYMBOL_PATTERNS.filter(([, pattern]) => pattern.test(text)).map(([symbol]) => symbol);
}

async function fetchFeed(url: string, section: string, isGoogleFallback: boolean): Promise<Partial<NewsItem>[]> {
  const now = Date.now();
  const cached = feedCache.get(url);
  const isGoogle = isGoogleFallback || isGoogleNewsUrl(url);
  if (isGoogle && isGoogleNewsCoolingDown(now)) {
    return cached?.items ?? [];
  }
  if (cached) {
    if (cached.backoffUntil > now) return cached.items;
    if (cached.fetchedAt > 0 && now - cached.fetchedAt < FEED_CACHE_TTL_MS) return cached.items;
  }

  const existing = feedInFlight.get(url);
  if (existing) return existing;

  const task = (async () => {
    try {
      const throttled = await runWithGoogleNewsThrottle(url, () =>
        proxyAwareFetch(url, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
            'Accept': 'application/rss+xml, application/xml, text/xml, */*',
          },
          signal: AbortSignal.timeout(12000),
        }),
      );
      if (throttled.skipped) {
        return cached?.items ?? [];
      }
      const response = throttled.value;
      if (!response.ok) {
        const isRateLimit = response.status === 429 || response.status === 403;
        const retryAfterHeader =
          typeof response.headers?.get === 'function' ? response.headers.get('retry-after') : null;
        const retryAfterMs = parseRetryAfterMs(retryAfterHeader);
        let backoffUntil = Date.now() + Math.max(isRateLimit ? RATE_LIMIT_BACKOFF_MS : ERROR_BACKOFF_MS, retryAfterMs ?? 0);
        if (isRateLimit && isGoogle) {
          const sharedUntil = recordGoogleNewsRateLimit({ retryAfterMs: retryAfterMs ?? undefined });
          if (sharedUntil > backoffUntil) {
            backoffUntil = sharedUntil;
          }
        }
        feedCache.set(url, {
          items: cached?.items ?? [],
          fetchedAt: cached?.fetchedAt ?? 0,
          backoffUntil,
        });
        throw new Error(`HTTP ${response.status}`);
      }

      const parsed = parseRSSItems(await response.text()).map(({ title, link, description, publishedAt }) => {
        const headline = title.replace(/\s+[-–—]\s+Bloomberg(?:\.com)?\s*$/i, '');
        const cleanUrl = canonicalizeBloombergUrl(link);
        const content = isGoogleFallback
          ? sanitizeGoogleFallbackContent(description, headline)
          : (description || undefined);
        const market = classifyBloombergMarket(headline, content ?? '', section);
        return {
          source: 'bloomberg',
          externalId: cleanUrl,
          title: headline,
          content,
          url: cleanUrl,
          market,
          symbols: extractBloombergSymbols(headline, content ?? ''),
          triggerType: 'news' as const,
          aiProcessed: false,
          publishedAt,
        };
      });

      if (isGoogle) {
        recordGoogleNewsSuccess();
      }
      if (parsed.length === 0) {
        feedCache.set(url, {
          items: cached?.items ?? [],
          fetchedAt: cached?.fetchedAt ?? 0,
          backoffUntil: Date.now() + ERROR_BACKOFF_MS,
        });
        return [];
      }

      feedCache.set(url, {
        items: parsed,
        fetchedAt: Date.now(),
        backoffUntil: 0,
      });
      return parsed;
    } catch (error) {
      if (!feedCache.has(url) || feedCache.get(url)!.backoffUntil <= Date.now()) {
        feedCache.set(url, {
          items: cached?.items ?? [],
          fetchedAt: cached?.fetchedAt ?? 0,
          backoffUntil: Date.now() + ERROR_BACKOFF_MS,
        });
      }
      logger.warn(`Bloomberg RSS (${url}) failed: ${error instanceof Error ? error.message : String(error)}`);
      return cached?.items ?? [];
    } finally {
      feedInFlight.delete(url);
    }
  })();

  feedInFlight.set(url, task);
  return task;
}

/**
 * Broad market coverage includes untagged macro stories; no symbol is required.
 * Each item is classified into its accurate market ('macro' | 'us' | 'hk' | 'a' | 'btc').
 * When `market` is specified, only items matching that market are returned.
 */
export async function fetchBloombergNews(market?: Market): Promise<Partial<NewsItem>[]> {
  const batches = await Promise.all(FEEDS.map(async ({ section, query }) => {
    const direct = await fetchFeed(`https://feeds.bloomberg.com/${section}/news.rss`, section, false);
    if (direct.length > 0) return direct.map(item => ({ item, isFallback: false }));

    const search = encodeURIComponent(`site:bloomberg.com (${query}) when:1d`);
    const fallback = await fetchFeed(
      `https://news.google.com/rss/search?q=${search}&hl=en-US&gl=US&ceid=US:en`,
      section,
      true,
    );
    return fallback.map(item => ({ item, isFallback: true }));
  }));

  // Prefer direct Bloomberg feeds over Google News fallback when deduplicating identical stories,
  // while preserving newest-first output order.
  const orderedForDedup = batches
    .flat()
    .sort((a, b) => {
      if (a.isFallback !== b.isFallback) return Number(a.isFallback) - Number(b.isFallback);
      return b.item.publishedAt!.getTime() - a.item.publishedAt!.getTime();
    });

  const seen = new Set<string>();
  const deduped: Array<{ item: Partial<NewsItem>; isFallback: boolean }> = [];
  for (const entry of orderedForDedup) {
    const { item } = entry;
    const titleKey = item.title ? normalizeTitleKey(item.title) : '';
    const keys = [
      item.url ? `url:${item.url}` : '',
      titleKey ? `title:${titleKey}` : '',
    ].filter(Boolean);
    if (keys.length === 0 || keys.some(key => seen.has(key))) continue;
    for (const key of keys) seen.add(key);
    deduped.push(entry);
  }

  return deduped
    .filter(({ item }) => !market || item.market === market)
    .sort((a, b) => {
      const timeDiff = b.item.publishedAt!.getTime() - a.item.publishedAt!.getTime();
      if (timeDiff !== 0) return timeDiff;
      return Number(a.isFallback) - Number(b.isFallback);
    })
    .map(({ item }) => item);
}
