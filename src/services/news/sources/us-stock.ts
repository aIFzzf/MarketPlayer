import { proxyAwareFetch } from '../../../utils/http';
import { canonicalizeNewsUrl, parseRSSItems, sanitizeRssContent } from '../utils/rss';
import { extractMentionedMonitoredSymbols } from '../utils/symbol-attribution';
import { SourceCooldownStore, TtlSingleFlightCache } from '../utils/cooldown';
import { config } from '../../../config';
import { logger } from '../../../utils/logger';
import { NewsItem } from '../../../models/signal';

const US_CACHE_TTL_MS = 3 * 60 * 1000;
const DAILY_LIMIT_BASE_MS = 60 * 60 * 1000;
const DAILY_LIMIT_MAX_MS = 6 * 60 * 60 * 1000;
const RATE_LIMIT_BASE_MS = 10 * 60 * 1000;
const RATE_LIMIT_MAX_MS = 60 * 60 * 1000;
const TRANSIENT_BASE_MS = 5 * 60 * 1000;
const TRANSIENT_MAX_MS = 30 * 60 * 1000;

const cooldowns = new SourceCooldownStore();
const usNewsCache = new TtlSingleFlightCache<Partial<NewsItem>[]>(
  US_CACHE_TTL_MS,
  items => items.length > 0,
);
const yahooUsCache = new TtlSingleFlightCache<Partial<NewsItem>[]>(
  US_CACHE_TTL_MS,
  items => items.length > 0,
);

export function resetUSStockNewsStateForTests(): void {
  cooldowns.clear();
  usNewsCache.clear();
  yahooUsCache.clear();
}

interface AlphaVantageNewsItem {
  title: string;
  url: string;
  time_published: string;
  summary: string;
  source: string;
  ticker_sentiment?: Array<{ ticker: string; relevance_score: string }>;
}

interface AlphaVantageNewsResponse {
  feed?: AlphaVantageNewsItem[];
  Information?: string;
  Note?: string;
}

interface AlphaVantageQuoteResponse {
  'Global Quote'?: {
    '05. price'?: string;
  };
}

function parseAlphaVantageDate(s: string): Date {
  // Format: 20241201T103045
  const year = parseInt(s.slice(0, 4));
  const month = parseInt(s.slice(4, 6)) - 1;
  const day = parseInt(s.slice(6, 8));
  const hour = parseInt(s.slice(9, 11));
  const min = parseInt(s.slice(11, 13));
  const sec = parseInt(s.slice(13, 15));
  return new Date(Date.UTC(year, month, day, hour, min, sec));
}

function buildTimeFrom(): string {
  const d = new Date(Date.now() - 2 * 60 * 60 * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}`;
}

// ─── Yahoo Finance RSS fallback（无需 API key）────────────────────────────────

async function fetchUSStockNewsViaYahoo(): Promise<Partial<NewsItem>[]> {
  if (cooldowns.isCoolingDown('yahoo_us_rss')) {
    return [];
  }

  return yahooUsCache.getOrLoad(async () => {
    const symbols = config.NEWS_SYMBOLS_US;
    const byUrl = new Map<string, Partial<NewsItem>>();
    let sawRateLimit = false;
    let sawOk = false;

    await Promise.allSettled(symbols.map(async (symbol) => {
      const url = `https://feeds.finance.yahoo.com/rss/2.0/headline?s=${encodeURIComponent(symbol)}&region=US&lang=en-US`;
      try {
        const res = await proxyAwareFetch(url, {
          headers: { 'User-Agent': 'Mozilla/5.0' },
          signal: AbortSignal.timeout(10000),
        });
        if (res.status === 429) {
          sawRateLimit = true;
          return;
        }
        if (!res.ok) return;
        sawOk = true;
        const xml = await res.text();
        for (const { title, link, description, publishedAt } of parseRSSItems(xml)) {
          const canonicalUrl = canonicalizeNewsUrl(link) || link;
          if (byUrl.has(canonicalUrl)) continue;
          byUrl.set(canonicalUrl, {
            source: 'yahoo_finance_us',
            externalId: canonicalUrl,
            title,
            content: sanitizeRssContent(description, title),
            url: canonicalUrl,
            market: 'us',
            symbols: extractMentionedMonitoredSymbols(title, description, symbols, 'us'),
            triggerType: 'news',
            aiProcessed: false,
            publishedAt,
          });
        }
      } catch { /* 单个 symbol 失败不影响其他 */ }
    }));

    const results = [...byUrl.values()].sort((a, b) => {
      const ta = a.publishedAt ? new Date(a.publishedAt).getTime() : 0;
      const tb = b.publishedAt ? new Date(b.publishedAt).getTime() : 0;
      return tb - ta;
    });

    if (sawRateLimit && !sawOk && results.length === 0) {
      const { cooldownMs, newlyEntered } = cooldowns.markFailure('yahoo_us_rss', {
        baseMs: RATE_LIMIT_BASE_MS,
        maxMs: RATE_LIMIT_MAX_MS,
      });
      if (newlyEntered) {
        logger.warn(`Yahoo Finance US RSS rate-limited (HTTP 429); cooling down for ${Math.round(cooldownMs / 60000)}m`);
      }
      return [];
    }

    if (sawOk) cooldowns.markSuccess('yahoo_us_rss');
    logger.info(`Fetched ${results.length} US news items via Yahoo Finance RSS`);
    return results.slice(0, 20);
  });
}

export async function fetchUSStockNews(): Promise<Partial<NewsItem>[]> {
  return usNewsCache.getOrLoad(async () => {
    const apiKey = config.ALPHA_VANTAGE_API_KEY;
    if (!apiKey) {
      if (!cooldowns.isCoolingDown('alpha_vantage_missing_key')) {
        cooldowns.markFailure('alpha_vantage_missing_key', {
          baseMs: DAILY_LIMIT_MAX_MS,
          maxMs: DAILY_LIMIT_MAX_MS,
        });
        logger.warn('ALPHA_VANTAGE_API_KEY not set, falling back to Yahoo Finance RSS');
      }
      return fetchUSStockNewsViaYahoo();
    }

    if (cooldowns.isCoolingDown('alpha_vantage_news')) {
      return fetchUSStockNewsViaYahoo();
    }

    const tickers = config.NEWS_SYMBOLS_US.join(',');
    const timeFrom = buildTimeFrom();
    const url = `https://www.alphavantage.co/query?function=NEWS_SENTIMENT&tickers=${tickers}&time_from=${timeFrom}&limit=20&apikey=${apiKey}`;

    try {
      const res = await proxyAwareFetch(url, { signal: AbortSignal.timeout(15000) });
      if (res.status === 429) {
        const { cooldownMs, newlyEntered } = cooldowns.markFailure('alpha_vantage_news', {
          baseMs: RATE_LIMIT_BASE_MS,
          maxMs: RATE_LIMIT_MAX_MS,
          retryAfterHeader: res.headers.get('retry-after'),
        });
        if (newlyEntered) {
          logger.warn(`Alpha Vantage rate-limited (HTTP 429); cooling down for ${Math.round(cooldownMs / 60000)}m, falling back to Yahoo Finance RSS`);
        }
        return fetchUSStockNewsViaYahoo();
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);

      const data = await res.json() as AlphaVantageNewsResponse;
      const limitMessage = data.Information ?? data.Note;
      if (limitMessage) {
        const isDailyLimit = /per day|25 requests|daily/i.test(limitMessage);
        const { cooldownMs, newlyEntered } = cooldowns.markFailure('alpha_vantage_news', {
          baseMs: isDailyLimit ? DAILY_LIMIT_BASE_MS : RATE_LIMIT_BASE_MS,
          maxMs: isDailyLimit ? DAILY_LIMIT_MAX_MS : RATE_LIMIT_MAX_MS,
        });
        if (newlyEntered) {
          logger.warn(`Alpha Vantage rate limit (${Math.round(cooldownMs / 60000)}m cooldown, falling back to Yahoo Finance RSS): ${limitMessage}`);
        }
        return fetchUSStockNewsViaYahoo();
      }

      cooldowns.markSuccess('alpha_vantage_news');
      const feed = data.feed ?? [];
      const items = feed.slice(0, 20).map((item): Partial<NewsItem> => {
        const canonicalUrl = canonicalizeNewsUrl(item.url) || item.url;
        return {
          source: 'alpha_vantage',
          externalId: canonicalUrl,
          title: item.title,
          content: item.summary,
          url: canonicalUrl,
          market: 'us',
          symbols: (item.ticker_sentiment ?? [])
            .filter(t => parseFloat(t.relevance_score) > 0.3)
            .map(t => t.ticker),
          triggerType: 'news',
          aiProcessed: false,
          publishedAt: parseAlphaVantageDate(item.time_published),
        };
      });

      return items.length > 0 ? items : fetchUSStockNewsViaYahoo();
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      const { cooldownMs, newlyEntered } = cooldowns.markFailure('alpha_vantage_news', {
        baseMs: TRANSIENT_BASE_MS,
        maxMs: TRANSIENT_MAX_MS,
      });
      if (newlyEntered) {
        logger.warn(`fetchUSStockNews failed (${msg}); cooling down for ${Math.round(cooldownMs / 60000)}m, falling back to Yahoo Finance RSS`);
      }
      return fetchUSStockNewsViaYahoo();
    }
  });
}

export async function getUSStockPrice(symbol: string): Promise<number | null> {
  const apiKey = config.ALPHA_VANTAGE_API_KEY;
  if (!apiKey) return null;

  try {
    const url = `https://www.alphavantage.co/query?function=GLOBAL_QUOTE&symbol=${encodeURIComponent(symbol)}&apikey=${apiKey}`;
    const res = await proxyAwareFetch(url, { signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    const data = await res.json() as AlphaVantageQuoteResponse;
    const priceStr = data['Global Quote']?.['05. price'];
    if (!priceStr) return null;

    const price = parseFloat(priceStr);
    return isFinite(price) && price > 0 ? price : null;
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    logger.error(`getUSStockPrice(${symbol}) failed: ${msg}`);
    return null;
  }
}
