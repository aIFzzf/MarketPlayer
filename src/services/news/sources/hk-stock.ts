import { proxyAwareFetch } from '../../../utils/http';
import { canonicalizeNewsUrl, sanitizeRssContent } from '../utils/rss';
import { extractMentionedMonitoredSymbols } from '../utils/symbol-attribution';
import { RssFeedCache } from '../utils/rss-feed-cache';
import { logger } from '../../../utils/logger';
import { NewsItem } from '../../../models/signal';
import { config } from '../../../config';

const hkFeedCache = new RssFeedCache();

export function resetHKStockNewsCacheForTests(): void {
  hkFeedCache.clear();
}

async function fetchSymbolRSS(symbol: string): Promise<Partial<NewsItem>[]> {
  const url = `https://feeds.finance.yahoo.com/rss/2.0/headline?s=${encodeURIComponent(symbol)}&region=HK&lang=zh-Hant-HK`;
  const rssItems = await hkFeedCache.getOrFetch(`hk:${symbol}`, url, {
    headers: { 'User-Agent': 'Mozilla/5.0' },
    timeoutMs: 10_000,
    onFailure: ({ message, cooldownMs, newlyEntered }) => {
      if (newlyEntered) {
        logger.warn(`fetchSymbolRSS(${symbol}) failed: ${message} (cooling down ${Math.round(cooldownMs / 1000)}s)`);
      }
    },
  });

  const monitoredSymbols = config.NEWS_SYMBOLS_HK ?? [];
  return rssItems.map(({ title, link, description, publishedAt }) => {
    const canonicalUrl = canonicalizeNewsUrl(link) || link;
    return {
      source: 'yahoo_finance_hk',
      externalId: canonicalUrl,
      title,
      content: sanitizeRssContent(description, title),
      url: canonicalUrl,
      market: 'hk',
      symbols: extractMentionedMonitoredSymbols(title, description, monitoredSymbols, 'hk'),
      triggerType: 'news',
      aiProcessed: false,
      publishedAt,
    };
  });
}

export async function fetchHKStockNews(): Promise<Partial<NewsItem>[]> {
  logger.info('Fetching HK stock news via Yahoo Finance RSS...');

  const symbols = config.NEWS_SYMBOLS_HK ?? [];
  const results = await Promise.allSettled(symbols.map(fetchSymbolRSS));

  const all: Partial<NewsItem>[] = [];
  const seen = new Set<string>();

  for (const r of results) {
    if (r.status === 'fulfilled') {
      for (const item of r.value) {
        const key = item.url ?? item.externalId ?? item.title ?? '';
        if (key && !seen.has(key)) {
          seen.add(key);
          all.push(item);
        }
      }
    }
  }

  all.sort((a, b) => {
    const ta = a.publishedAt ? new Date(a.publishedAt).getTime() : 0;
    const tb = b.publishedAt ? new Date(b.publishedAt).getTime() : 0;
    return tb - ta;
  });

  logger.info(`Fetched ${all.length} HK news items`);
  return all.slice(0, 30);
}

export async function getHKStockPrice(symbol: string): Promise<number | null> {
  const ticker = symbol.includes('.') ? symbol : `${symbol}.HK`;
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?interval=1m&range=1d`;

  try {
    const res = await proxyAwareFetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    const data = await res.json() as {
      chart?: { result?: Array<{ meta?: { regularMarketPrice?: number } }> };
    };
    const price = data.chart?.result?.[0]?.meta?.regularMarketPrice;
    return price != null && isFinite(price) && price > 0 ? price : null;
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    logger.error(`getHKStockPrice(${symbol}) failed: ${msg}`);
    return null;
  }
}
