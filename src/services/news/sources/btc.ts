import { proxyAwareFetch } from '../../../utils/http';
import { canonicalizeNewsUrl, parseRSSItems, sanitizeRssContent } from '../utils/rss';
import { SourceCooldownStore, TtlSingleFlightCache } from '../utils/cooldown';
import { config } from '../../../config';
import { logger } from '../../../utils/logger';
import { NewsItem } from '../../../models/signal';

const BTC_CACHE_TTL_MS = 3 * 60 * 1000;
const AUTH_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const AUTH_MAX_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const RATE_LIMIT_BASE_MS = 15 * 60 * 1000;
const RATE_LIMIT_MAX_MS = 2 * 60 * 60 * 1000;
const TRANSIENT_BASE_MS = 5 * 60 * 1000;
const TRANSIENT_MAX_MS = 30 * 60 * 1000;

const YAHOO_BTC_RSS_URL = 'https://feeds.finance.yahoo.com/rss/2.0/headline?s=BTC-USD&region=US&lang=en-US';

const cooldowns = new SourceCooldownStore();
const btcNewsCache = new TtlSingleFlightCache<Partial<NewsItem>[]>(
  BTC_CACHE_TTL_MS,
  items => items.length > 0,
);

export function resetBTCNewsStateForTests(): void {
  cooldowns.clear();
  btcNewsCache.clear();
}

interface CoinGeckoNewsItem {
  id?: string;
  slug?: string;
  title?: string;
  description?: string;
  url?: string;
  updated_at?: number;
}

interface CoinGeckoNewsResponse {
  data?: CoinGeckoNewsItem[];
  news?: CoinGeckoNewsItem[];
}

interface CoinGeckoPriceResponse {
  bitcoin?: { usd?: number };
}

async function fetchFromCoinGecko(): Promise<Partial<NewsItem>[]> {
  if (cooldowns.isCoolingDown('coingecko_news')) {
    return [];
  }

  logger.info('Fetching BTC news via CoinGecko...');
  const headers: Record<string, string> = { 'Accept': 'application/json' };
  const apiKey = config.COINGECKO_API_KEY;
  if (apiKey) headers['x-cg-demo-api-key'] = apiKey;

  try {
    const res = await proxyAwareFetch('https://api.coingecko.com/api/v3/news?page=1', {
      headers,
      signal: AbortSignal.timeout(15000),
    });

    if (res.status === 401 || res.status === 403) {
      const { cooldownMs, newlyEntered } = cooldowns.markFailure('coingecko_news', {
        baseMs: AUTH_COOLDOWN_MS,
        maxMs: AUTH_MAX_COOLDOWN_MS,
      });
      if (newlyEntered) {
        logger.warn(`CoinGecko news unavailable (HTTP ${res.status}); cooling down for ${Math.round(cooldownMs / 60000)}m and using fallback`);
      }
      return [];
    }

    if (res.status === 429) {
      const { cooldownMs, newlyEntered } = cooldowns.markFailure('coingecko_news', {
        baseMs: RATE_LIMIT_BASE_MS,
        maxMs: RATE_LIMIT_MAX_MS,
        retryAfterHeader: res.headers.get('retry-after'),
      });
      if (newlyEntered) {
        logger.warn(`CoinGecko news rate-limited (HTTP 429); cooling down for ${Math.round(cooldownMs / 60000)}m and using fallback`);
      }
      return [];
    }

    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    const json = await res.json() as CoinGeckoNewsResponse;
    const items: CoinGeckoNewsItem[] = json.data ?? json.news ?? [];

    const results = items.slice(0, 10).map((item): Partial<NewsItem> => {
      const canonicalUrl = item.url ? (canonicalizeNewsUrl(item.url) || item.url) : undefined;
      return {
        source: 'coingecko',
        externalId: item.id ?? item.slug ?? canonicalUrl ?? item.title,
        title: item.title ?? '',
        content: item.description ?? undefined,
        url: canonicalUrl,
        market: 'btc',
        symbols: ['BTC'],
        triggerType: 'news',
        aiProcessed: false,
        publishedAt: item.updated_at ? new Date(item.updated_at * 1000) : new Date(),
      };
    });

    cooldowns.markSuccess('coingecko_news');
    logger.info(`Fetched ${results.length} BTC news items from CoinGecko`);
    return results;
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    const { cooldownMs, newlyEntered } = cooldowns.markFailure('coingecko_news', {
      baseMs: TRANSIENT_BASE_MS,
      maxMs: TRANSIENT_MAX_MS,
    });
    if (newlyEntered) {
      logger.warn(`CoinGecko news failed: ${msg}; cooling down for ${Math.round(cooldownMs / 60000)}m, trying RSS fallback`);
    }
    return [];
  }
}

async function fetchRSSFeed(
  key: string,
  url: string,
  source: string,
  label: string,
  requireLink: boolean,
): Promise<Partial<NewsItem>[]> {
  if (cooldowns.isCoolingDown(key)) {
    return [];
  }

  try {
    const res = await proxyAwareFetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(10000),
    });

    if (res.status === 429) {
      const { cooldownMs, newlyEntered } = cooldowns.markFailure(key, {
        baseMs: RATE_LIMIT_BASE_MS,
        maxMs: RATE_LIMIT_MAX_MS,
        retryAfterHeader: res.headers.get('retry-after'),
      });
      if (newlyEntered) {
        logger.warn(`${label} rate-limited (HTTP 429); cooling down for ${Math.round(cooldownMs / 60000)}m`);
      }
      return [];
    }

    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    const xml = await res.text();
    const results: Partial<NewsItem>[] = [];
    for (const { title, link, description, publishedAt } of parseRSSItems(xml, 10, requireLink)) {
      const canonicalUrl = link ? (canonicalizeNewsUrl(link) || link) : '';
      results.push({
        source,
        externalId: canonicalUrl || title,
        title,
        content: sanitizeRssContent(description, title),
        url: canonicalUrl || undefined,
        market: 'btc',
        symbols: ['BTC'],
        triggerType: 'news',
        aiProcessed: false,
        publishedAt,
      });
    }

    cooldowns.markSuccess(key);
    logger.info(`Fetched ${results.length} BTC news items from ${label}`);
    return results;
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    const { cooldownMs, newlyEntered } = cooldowns.markFailure(key, {
      baseMs: TRANSIENT_BASE_MS,
      maxMs: TRANSIENT_MAX_MS,
    });
    if (newlyEntered) {
      logger.warn(`${label} failed: ${msg}; cooling down for ${Math.round(cooldownMs / 60000)}m`);
    }
    return [];
  }
}

export async function fetchBTCNews(): Promise<Partial<NewsItem>[]> {
  return btcNewsCache.getOrLoad(async () => {
    const primary = await fetchFromCoinGecko();
    if (primary.length > 0) return primary;

    const coinDesk = await fetchRSSFeed(
      'coindesk_rss',
      'https://www.coindesk.com/arc/outboundfeeds/rss/',
      'coindesk_rss',
      'CoinDesk RSS',
      false,
    );
    if (coinDesk.length > 0) return coinDesk;

    return fetchRSSFeed(
      'yahoo_btc_rss',
      YAHOO_BTC_RSS_URL,
      'yahoo_finance_btc',
      'Yahoo Finance BTC RSS',
      true,
    );
  });
}

export async function getBTCPrice(): Promise<number | null> {
  const headers: Record<string, string> = { 'Accept': 'application/json' };
  const apiKey = config.COINGECKO_API_KEY;
  if (apiKey) headers['x-cg-demo-api-key'] = apiKey;

  try {
    const res = await proxyAwareFetch('https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd', {
      headers,
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    const data = await res.json() as CoinGeckoPriceResponse;
    const price = data.bitcoin?.usd;
    return price != null && isFinite(price) && price > 0 ? price : null;
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    logger.error(`getBTCPrice failed: ${msg}`);
    return null;
  }
}
