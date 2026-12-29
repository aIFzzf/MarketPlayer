import { proxyAwareFetch } from '../../../utils/http';
import { logger } from '../../../utils/logger';
import { NewsItem } from '../../../models/signal';
import { Market } from '../../../types/market';
import {
  canonicalizeNewsUrl,
  isGoogleNewsEntityStub,
  isRssTickerOrTopicStub,
  normalizeRssComparableText,
  parseRSSItems,
  sanitizeRssContent,
  stripHtmlToText,
} from '../utils/rss';
import { extractBracketedLeadHeadline } from '../event';
import { parseRetryAfterMs } from '../utils/rss-feed-cache';
import {
  isGoogleNewsCoolingDown,
  isGoogleNewsUrl,
  recordGoogleNewsRateLimit,
  recordGoogleNewsSuccess,
  resetGoogleNewsThrottleForTests,
  runWithGoogleNewsThrottle,
} from '../utils/google-news-throttle';
import { isBareStatFragment, isQuoteOrSectionStub, isTickerOrQuoteStub } from '../quality-filter';
import { GLOBAL_MEDIA_CONFIG } from './config';

export type SourceTier = 'official' | 'tier1' | 'tier2';
export type GlobalMediaFeedFormat = 'rss' | 'wscn_json';

export interface GlobalMediaFeedConfig {
  id: string;
  source: string;
  sourceTier: SourceTier;
  url: string;
  format: GlobalMediaFeedFormat;
  defaultMarket: Market;
  limit: number;
  stripPublisherSuffix?: RegExp;
}

const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/**
 * Live-verified authoritative international, central-bank, and Asia-Pacific media feeds.
 * Every URL below has been verified to return HTTP 200 with fresh items.
 */
export const GLOBAL_MEDIA_FEEDS: GlobalMediaFeedConfig[] = [
  // Official Central Banks
  {
    id: 'fed_official_press',
    source: 'fed_official',
    sourceTier: 'official',
    url: 'https://www.federalreserve.gov/feeds/press_all.xml',
    format: 'rss',
    defaultMarket: 'macro',
    limit: 15,
  },
  {
    id: 'ecb_official_press',
    source: 'ecb_official',
    sourceTier: 'official',
    url: 'https://www.ecb.europa.eu/rss/press.html',
    format: 'rss',
    defaultMarket: 'macro',
    limit: 15,
  },

  // Tier 1: US / Global Authoritative Financial Media
  {
    id: 'wsj_markets',
    source: 'wsj',
    sourceTier: 'tier1',
    url: 'https://feeds.content.dowjones.io/public/rss/RSSMarketsMain',
    format: 'rss',
    defaultMarket: 'us',
    limit: 20,
    stripPublisherSuffix: /\s+[-–—]\s+(?:The\s+)?Wall\s+Street\s+Journal\s*$/i,
  },
  {
    id: 'wsj_world',
    source: 'wsj',
    sourceTier: 'tier1',
    url: 'https://feeds.content.dowjones.io/public/rss/RSSWorldNews',
    format: 'rss',
    defaultMarket: 'macro',
    limit: 20,
    stripPublisherSuffix: /\s+[-–—]\s+(?:The\s+)?Wall\s+Street\s+Journal\s*$/i,
  },
  {
    id: 'wsj_business',
    source: 'wsj',
    sourceTier: 'tier1',
    url: 'https://feeds.content.dowjones.io/public/rss/WSJcomUSBusiness',
    format: 'rss',
    defaultMarket: 'us',
    limit: 20,
    stripPublisherSuffix: /\s+[-–—]\s+(?:The\s+)?Wall\s+Street\s+Journal\s*$/i,
  },
  {
    id: 'ft_markets',
    source: 'ft',
    sourceTier: 'tier1',
    url: 'https://www.ft.com/markets?format=rss',
    format: 'rss',
    defaultMarket: 'macro',
    limit: 20,
    stripPublisherSuffix: /\s+[-–—]\s+Financial\s+Times\s*$/i,
  },
  {
    id: 'ft_world',
    source: 'ft',
    sourceTier: 'tier1',
    url: 'https://www.ft.com/world?format=rss',
    format: 'rss',
    defaultMarket: 'macro',
    limit: 20,
    stripPublisherSuffix: /\s+[-–—]\s+Financial\s+Times\s*$/i,
  },
  {
    id: 'ft_home',
    source: 'ft',
    sourceTier: 'tier1',
    url: 'https://www.ft.com/rss/home',
    format: 'rss',
    defaultMarket: 'macro',
    limit: 10,
    stripPublisherSuffix: /\s+[-–—]\s+Financial\s+Times\s*$/i,
  },
  {
    id: 'reuters_markets',
    source: 'reuters',
    sourceTier: 'tier1',
    url: 'https://news.google.com/rss/search?q=site:reuters.com+(markets+OR+economy+OR+fed+OR+stocks)+when:1d&hl=en-US&gl=US&ceid=US:en',
    format: 'rss',
    defaultMarket: 'us',
    limit: 20,
    stripPublisherSuffix: /\s+[-–—]\s+Reuters\s*$/i,
  },
  {
    id: 'reuters_world_macro',
    source: 'reuters',
    sourceTier: 'tier1',
    url: 'https://news.google.com/rss/search?q=site:reuters.com+(china+OR+tariff+OR+oil+OR+central+bank)+when:1d&hl=en-US&gl=US&ceid=US:en',
    format: 'rss',
    defaultMarket: 'macro',
    limit: 20,
    stripPublisherSuffix: /\s+[-–—]\s+Reuters\s*$/i,
  },
  {
    id: 'cnbc_markets',
    source: 'cnbc',
    sourceTier: 'tier1',
    url: 'https://news.google.com/rss/search?q=site:cnbc.com+(markets+OR+stocks+OR+fed+OR+economy+OR+earnings)+when:1d&hl=en-US&gl=US&ceid=US:en',
    format: 'rss',
    defaultMarket: 'us',
    limit: 20,
    stripPublisherSuffix: /\s+[-–—]\s+CNBC\s*$/i,
  },

  // Tier 1: Asia / HK / China Authoritative Outlets
  {
    id: 'nikkei_asia',
    source: 'nikkei',
    sourceTier: 'tier1',
    url: 'https://asia.nikkei.com/rss/feed/nar',
    format: 'rss',
    defaultMarket: 'macro',
    limit: 20,
    stripPublisherSuffix: /\s+[-–—]\s+Nikkei\s+Asia\s*$/i,
  },
  {
    id: 'scmp_business',
    source: 'scmp',
    sourceTier: 'tier1',
    url: 'https://www.scmp.com/rss/92/feed',
    format: 'rss',
    defaultMarket: 'hk',
    limit: 20,
    stripPublisherSuffix: /\s+[-–—]\s+(?:South\s+China\s+Morning\s+Post|SCMP)\s*$/i,
  },
  {
    id: 'scmp_economy',
    source: 'scmp',
    sourceTier: 'tier1',
    url: 'https://www.scmp.com/rss/12/feed',
    format: 'rss',
    defaultMarket: 'macro',
    limit: 20,
    stripPublisherSuffix: /\s+[-–—]\s+(?:South\s+China\s+Morning\s+Post|SCMP)\s*$/i,
  },
  {
    id: 'wallstreetcn_global',
    source: 'wallstreetcn',
    sourceTier: 'tier1',
    url: 'https://api-one-wscn.awtmt.com/apiv1/content/lives?channel=global-channel&limit=15',
    format: 'wscn_json',
    defaultMarket: 'macro',
    limit: 15,
  },
  {
    id: 'wallstreetcn_a_stock',
    source: 'wallstreetcn',
    sourceTier: 'tier1',
    url: 'https://api-one-wscn.awtmt.com/apiv1/content/lives?channel=a-stock-channel&limit=10',
    format: 'wscn_json',
    defaultMarket: 'a',
    limit: 10,
  },

  // Tier 2: Market Wires & Fast Financial Headlines
  {
    id: 'marketwatch_top',
    source: 'marketwatch',
    sourceTier: 'tier2',
    url: 'https://feeds.content.dowjones.io/public/rss/mw_topstories',
    format: 'rss',
    defaultMarket: 'us',
    limit: 10,
    stripPublisherSuffix: /\s+[-–—]\s+MarketWatch\s*$/i,
  },
  {
    id: 'seekingalpha_currents',
    source: 'seekingalpha',
    sourceTier: 'tier2',
    url: 'https://seekingalpha.com/market_currents.xml',
    format: 'rss',
    defaultMarket: 'us',
    limit: 10,
    stripPublisherSuffix: /\s+[-–—]\s+Seeking\s+Alpha\s*$/i,
  },
];

export const GLOBAL_MEDIA_SOURCE_TIERS: Record<string, SourceTier> = Object.fromEntries(
  GLOBAL_MEDIA_FEEDS.map(feed => [feed.source, feed.sourceTier]),
);

const TIER_RANK: Record<SourceTier, number> = {
  official: 0,
  tier1: 1,
  tier2: 2,
};

export function getGlobalMediaSourceTier(source: string): SourceTier | undefined {
  return GLOBAL_MEDIA_SOURCE_TIERS[source];
}

const OPINION_OR_SPAM_PATTERN =
  /^\s*(?:opinion|editorial|commentary|op-ed|letters?\s+to\s+the\s+editor|sponsored|advertorial)\s*:/i;

const TITLE_CASE_ENTITY_RE = /^[A-Z][A-Za-z.'&-]{0,24}(?:\s+[A-Z][A-Za-z.'&-]{0,24}){0,3}$/;
const HEADLINE_ACTION_VERB_RE =
  /\b(?:cuts?|hikes?|raises?|lowers?|rises?|falls?|drops?|surges?|plunges?|jumps?|tumbles?|soars?|slumps?|slides?|beats?|misses?|warns?|files?|halts?|approves?|rejects?|signs?|buys?|sells?|wins?|loses?|opens?|closes?|rebounds?|rallies?|holds?|keeps?|pauses?|bans?|blocks?|sues?|probes?|sets?|plans?|seeks?|backs?|faces?|calls?|says?)\b/i;

function isGoogleNewsProfileStub(
  title: string,
  cleanContent: string | undefined,
  feed: GlobalMediaFeedConfig,
): boolean {
  if (!feed.url.includes('news.google.com')) return false;
  if (!TITLE_CASE_ENTITY_RE.test(title) || HEADLINE_ACTION_VERB_RE.test(title)) return false;
  if (!cleanContent) return true;
  const strippedContent = feed.stripPublisherSuffix
    ? cleanContent.replace(feed.stripPublisherSuffix, '').trim()
    : cleanContent.trim();
  const contentWithoutSource = strippedContent.replace(/\s+(?:CNBC|Reuters|Bloomberg(?:\.com)?)\s*$/i, '').trim();
  return !contentWithoutSource || contentWithoutSource.toLowerCase() === title.toLowerCase();
}

const SYMBOL_PATTERNS: [string, RegExp][] = [
  ['AAPL', /\b(?:Apple|AAPL)\b/i],
  ['NVDA', /\b(?:Nvidia|NVDA)\b|英伟达/i],
  ['TSLA', /\b(?:Tesla|TSLA)\b|特斯拉/i],
  ['MSFT', /\b(?:Microsoft|MSFT)\b|微软/i],
  ['AMZN', /\b(?:Amazon|AMZN)\b|亚马逊/i],
  ['GOOGL', /\b(?:Google|Alphabet|GOOGL|GOOG)\b|谷歌/i],
  ['META', /\b(?:Meta|META)\b/],
  ['700.HK', /\b(?:Tencent|0?700\.HK)\b|腾讯/i],
  ['9988.HK', /\b(?:Alibaba|9988\.HK)\b|阿里巴巴/i],
  ['BTC', /\b(?:Bitcoin|BTC)\b|比特币/i],
];

const CRYPTO_MARKET_PATTERN =
  /\b(?:bitcoin|btc|ethereum|eth|crypto(?:currency|currencies)?|stablecoins?|solana|dogecoin|binance|coinbase|digital\s+assets?)\b|比特币|以太坊|加密货币|稳定币/i;

const HK_MARKET_PATTERN =
  /\b(?:hang\s+seng|hkex|hong\s+kong\s+(?:stocks?|shares?|equit(?:y|ies)|ipo|market)|tencent|alibaba|meituan|jd\.com|xiaomi|byd|0?700\.hk|9988\.hk|3690\.hk)\b|港股|恒生|恒指|港交所|腾讯|阿里巴巴|美团/i;

const A_SHARE_MARKET_PATTERN =
  /\b(?:csi\s*300|shanghai\s+composite|shenzhen\s+(?:component|stocks?|shares?)|a-shares?|chinext|star\s+market|onshore\s+china\s+stocks?)\b|A股|沪深京?|沪指|深成指|上证|深证|创业板|科创板|科创50|北交所|两市|涨停|跌停|北向资金|中证|茅台|宁德时代/i;

const MACRO_MARKET_PATTERN =
  /\b(?:central\s+bank|federal\s+reserve|\bfed\b|fomc|ecb|european\s+central\s+bank|boj|bank\s+of\s+japan|pboc|bank\s+of\s+england|boe|imf|world\s+bank|treasur(?:y|ies)|sovereign\s+debt|bond\s+yields?|yield\s+curve|interest\s+rates?|rate\s+(?:cut|cuts|hike|hikes|decision|hold)|inflation|cpi|ppi|pce|gdp|payrolls?|unemployment|jobless\s+claims|recession|tariffs?|trade\s+war|sanctions?|crude\s+oil|oil\s+prices?|brent|wti|opec\+?|gold\s+prices?|bullion|hormuz|ukraine|russia|iran|middle\s+east|geopolit|currency|dollar|yen|euro|pound|yuan|renminbi|g20|g7)\b|美联储|欧央行|日本央行|央行|降息|加息|利率|通胀|非农|失业率|关税|贸易战|制裁|原油|油价|黄金|金价|美债|国债|收益率|汇率|美元|日元|欧元|人民币/i;

const US_MARKET_PATTERN =
  /\b(?:s&p\s*500|nasdaq|dow\s+jones|wall\s+street|nyse|u\.s\.\s+stocks?|us\s+stocks?|apple|aapl|nvidia|nvda|tesla|tsla|microsoft|msft|amazon|amzn|alphabet|google|meta\s+platforms|spacex|broadcom|anthropic|openai|qualcomm|amd|oracle|palantir|earnings|guidance|ipo|sec\b)\b|美股|纳斯达克|标普|道指|华尔街|英伟达|苹果|特斯拉|微软|马斯克|博通|高通|甲骨文/i;

export function extractGlobalMediaSymbols(title: string, content = ''): string[] {
  const text = `${title} ${stripHtmlToText(content)}`;
  return SYMBOL_PATTERNS.filter(([, pattern]) => pattern.test(text)).map(([symbol]) => symbol);
}

export function classifyGlobalMediaMarket(
  title: string,
  content: string,
  defaultMarket: Market,
): Market {
  const text = `${title} ${stripHtmlToText(content)}`;

  if (CRYPTO_MARKET_PATTERN.test(text)) return 'btc';
  if (A_SHARE_MARKET_PATTERN.test(text)) return 'a';
  if (HK_MARKET_PATTERN.test(text)) return 'hk';
  if (MACRO_MARKET_PATTERN.test(text)) return 'macro';
  if (US_MARKET_PATTERN.test(text)) return 'us';

  return defaultMarket;
}

export function parseGlobalMediaRssItems(
  xml: string,
  feed: GlobalMediaFeedConfig,
): Partial<NewsItem>[] {
  const results: Partial<NewsItem>[] = [];
  for (const item of parseRSSItems(xml, feed.limit)) {
    let title = stripHtmlToText(item.title);
    if (feed.stripPublisherSuffix) {
      title = title.replace(feed.stripPublisherSuffix, '').trim();
    }
    if (!title || OPINION_OR_SPAM_PATTERN.test(title)) continue;

    const canonicalUrl = canonicalizeNewsUrl(item.link) || item.link;
    const cleanContent = sanitizeRssContent(item.description, title);
    if (
      isQuoteOrSectionStub({ title, content: cleanContent, url: canonicalUrl, source: feed.source })
      || isGoogleNewsProfileStub(title, cleanContent, feed)
    ) {
      continue;
    }
    if (
      isQuoteOrSectionStub({ title, content: cleanContent, url: canonicalUrl, source: feed.source })
      || (feed.url.includes('news.google.com') && isGoogleNewsEntityStub(title, cleanContent, feed.stripPublisherSuffix))
    ) {
      continue;
    }
    if (
      isTickerOrQuoteStub({ title, content: cleanContent, url: canonicalUrl, source: feed.source })
      || isRssTickerOrTopicStub(title, cleanContent, feed.stripPublisherSuffix, feed.url.includes('news.google.com'))
    ) {
      continue;
    }
    const market = classifyGlobalMediaMarket(title, cleanContent || '', feed.defaultMarket);

    results.push({
      source: feed.source,
      externalId: canonicalUrl,
      title,
      content: cleanContent,
      url: canonicalUrl,
      market,
      symbols: extractGlobalMediaSymbols(title, cleanContent),
      triggerType: 'news',
      aiProcessed: false,
      publishedAt: item.publishedAt,
    });
  }
  return results;
}

interface WallstreetCNLiveItem {
  id?: string | number;
  title?: string;
  content_text?: string;
  uri?: string;
  display_time?: number;
}

interface WallstreetCNLiveResponse {
  data?: {
    items?: WallstreetCNLiveItem[];
  };
}

export function parseWallstreetCNLiveItems(
  payload: unknown,
  feed: GlobalMediaFeedConfig,
): Partial<NewsItem>[] {
  const data = payload as WallstreetCNLiveResponse;
  const list = Array.isArray(data?.data?.items) ? data.data.items : [];
  const results: Partial<NewsItem>[] = [];

  for (const entry of list.slice(0, feed.limit)) {
    const rawContent = (entry.content_text || '').replace(/\s+/g, ' ').trim();
    const rawTitle = (entry.title || '').replace(/\s+/g, ' ').trim();
    const bracketedFromTitle = rawTitle ? extractBracketedLeadHeadline(rawTitle) : null;
    const bracketedFromContent = !rawTitle && rawContent ? extractBracketedLeadHeadline(rawContent) : null;
    const title = bracketedFromTitle || rawTitle || bracketedFromContent || rawContent.slice(0, 140);
    if (!title || OPINION_OR_SPAM_PATTERN.test(title) || isBareStatFragment(title)) continue;
    // WallstreetCN Live emits untitled image/chart captions (e.g. "中国即将发行或正在发行的地方政府债")
    // without a colon, numeric figure, or sentence punctuation.
    if (
      !rawTitle
      && !/[:：]/.test(rawContent)
      && !/\d/.test(rawContent)
      && !/[。；;!?！？]/.test(rawContent)
      && rawContent.length < 24
    ) {
      continue;
    }
    const content = rawContent || (bracketedFromTitle ? rawTitle : undefined);

    const rawUrl = entry.uri?.trim() || `https://wallstreetcn.com/live/global/${entry.id ?? ''}`;
    const url = canonicalizeNewsUrl(rawUrl) || rawUrl;
    const externalId = entry.id !== undefined ? `wscn:${entry.id}` : url;
    const publishedAt =
      typeof entry.display_time === 'number' && entry.display_time > 0
        ? new Date(entry.display_time * 1000)
        : new Date();
    const market = classifyGlobalMediaMarket(title, content || '', feed.defaultMarket);

    results.push({
      source: feed.source,
      externalId,
      title,
      content,
      url,
      market,
      symbols: extractGlobalMediaSymbols(title, content || ''),
      triggerType: 'news',
      aiProcessed: false,
      publishedAt,
    });
  }

  return results;
}

interface FeedCacheEntry {
  items: Partial<NewsItem>[];
  fetchedAt: number;
  backoffUntil: number;
}

const feedCache = new Map<string, FeedCacheEntry>();
const feedInFlight = new Map<string, Promise<Partial<NewsItem>[]>>();

export function resetGlobalMediaCache(): void {
  feedCache.clear();
  feedInFlight.clear();
  resetGoogleNewsThrottleForTests();
}

async function fetchSingleFeed(feed: GlobalMediaFeedConfig): Promise<Partial<NewsItem>[]> {
  const now = Date.now();
  const cached = feedCache.get(feed.id);
  const isGoogle = isGoogleNewsUrl(feed.url);

  if (isGoogle && isGoogleNewsCoolingDown(now)) {
    return cached?.items ?? [];
  }

  if (cached) {
    if (cached.backoffUntil > now) {
      return cached.items;
    }
    if (cached.fetchedAt > 0 && now - cached.fetchedAt < GLOBAL_MEDIA_CONFIG.cacheTtlMs) {
      return cached.items;
    }
  }

  const existing = feedInFlight.get(feed.id);
  if (existing) return existing;

  const task = (async () => {
    try {
      const throttled = await runWithGoogleNewsThrottle(feed.url, () =>
        proxyAwareFetch(feed.url, {
          headers: {
            'User-Agent': USER_AGENT,
            Accept:
              feed.format === 'wscn_json'
                ? 'application/json, */*'
                : 'application/rss+xml, application/xml, text/xml, */*',
          },
          signal: AbortSignal.timeout(GLOBAL_MEDIA_CONFIG.fetchTimeoutMs),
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
        const baseBackoffMs = isRateLimit
          ? GLOBAL_MEDIA_CONFIG.rateLimitBackoffMs
          : GLOBAL_MEDIA_CONFIG.errorBackoffMs;
        let backoffUntil = Date.now() + Math.max(baseBackoffMs, retryAfterMs ?? 0);
        if (isRateLimit && isGoogle) {
          const sharedUntil = recordGoogleNewsRateLimit({ retryAfterMs: retryAfterMs ?? undefined });
          if (sharedUntil > backoffUntil) {
            backoffUntil = sharedUntil;
          }
        }
        feedCache.set(feed.id, {
          items: cached?.items ?? [],
          fetchedAt: cached?.fetchedAt ?? 0,
          backoffUntil,
        });
        throw new Error(`HTTP ${response.status}`);
      }

      const items =
        feed.format === 'wscn_json'
          ? parseWallstreetCNLiveItems(await response.json(), feed)
          : parseGlobalMediaRssItems(await response.text(), feed);

      if (isGoogle) {
        recordGoogleNewsSuccess();
      }
      feedCache.set(feed.id, {
        items,
        fetchedAt: Date.now(),
        backoffUntil: 0,
      });
      return items;
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      if (!feedCache.has(feed.id) || feedCache.get(feed.id)!.backoffUntil <= Date.now()) {
        feedCache.set(feed.id, {
          items: cached?.items ?? [],
          fetchedAt: cached?.fetchedAt ?? 0,
          backoffUntil: Date.now() + GLOBAL_MEDIA_CONFIG.errorBackoffMs,
        });
      }
      logger.warn(`Global media feed (${feed.id}) failed: ${msg}`);
      return cached?.items ?? [];
    } finally {
      feedInFlight.delete(feed.id);
    }
  })();

  feedInFlight.set(feed.id, task);
  return task;
}

export async function fetchGlobalMediaNews(
  market?: Market,
  feeds: GlobalMediaFeedConfig[] = GLOBAL_MEDIA_FEEDS,
): Promise<Partial<NewsItem>[]> {
  const settled = await Promise.allSettled(feeds.map(feed => fetchSingleFeed(feed)));

  const tagged: Array<{ item: Partial<NewsItem>; tierRank: number; feedIndex: number; publishedMs: number }> = [];
  for (let i = 0; i < settled.length; i++) {
    const result = settled[i];
    if (result.status !== 'fulfilled') continue;
    const tierRank = TIER_RANK[feeds[i].sourceTier];
    for (const item of result.value) {
      const publishedMs = item.publishedAt ? new Date(item.publishedAt).getTime() : 0;
      tagged.push({ item, tierRank, feedIndex: i, publishedMs: Number.isFinite(publishedMs) ? publishedMs : 0 });
    }
  }

  // Deduplicate across ALL feeds before filtering by market so overlapping channels
  // (e.g. wallstreetcn_global + wallstreetcn_a_stock, wsj_markets + wsj_world) collapse
  // deterministically to a single canonical market and externalId. Prefer higher source
  // tier, then earliest publication so delayed cross-channel reposts never flip winners.
  tagged.sort((a, b) => {
    if (a.tierRank !== b.tierRank) return a.tierRank - b.tierRank;
    if (a.publishedMs !== b.publishedMs) return a.publishedMs - b.publishedMs;
    return a.feedIndex - b.feedIndex;
  });

  const seen = new Set<string>();
  const deduped: Array<{ item: Partial<NewsItem>; tierRank: number; publishedMs: number }> = [];

  for (const entry of tagged) {
    const { item } = entry;
    const titleKey = item.title ? normalizeRssComparableText(item.title) : '';
    const canonicalExternalId = item.externalId ? canonicalizeNewsUrl(item.externalId) : '';
    const canonicalUrl = item.url ? canonicalizeNewsUrl(item.url) : '';
    const keys = [
      canonicalExternalId ? `id:${canonicalExternalId}` : '',
      canonicalUrl ? `url:${canonicalUrl}` : '',
      titleKey ? `title:${titleKey}` : '',
    ].filter(Boolean);

    if (keys.length === 0 || keys.some(k => seen.has(k))) continue;
    for (const k of keys) seen.add(k);
    deduped.push(entry);
  }

  // Sort final output newest first, breaking ties by source tier (official > tier1 > tier2).
  deduped.sort((a, b) => {
    if (b.publishedMs !== a.publishedMs) return b.publishedMs - a.publishedMs;
    return a.tierRank - b.tierRank;
  });

  const filtered = market
    ? deduped.filter(({ item }) => item.market === market).map(({ item }) => item)
    : deduped.map(({ item }) => item);

  return market ? filtered.slice(0, GLOBAL_MEDIA_CONFIG.maxItemsPerMarket) : filtered;
}
