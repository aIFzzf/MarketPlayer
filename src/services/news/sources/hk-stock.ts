import { proxyAwareFetch } from '../../../utils/http';
import { canonicalizeNewsUrl, parseRSSItems } from '../utils/rss';
import { logger } from '../../../utils/logger';
import { NewsItem } from '../../../models/signal';
import { config } from '../../../config';

const HK_SYMBOLS = config.NEWS_SYMBOLS_HK;

function parseSymbolRSS(xml: string, symbol: string): Partial<NewsItem>[] {
  const results: Partial<NewsItem>[] = [];
  for (const { title, link, description, publishedAt } of parseRSSItems(xml)) {
    const canonicalUrl = canonicalizeNewsUrl(link) || link;
    results.push({
      source: 'yahoo_finance_hk',
      externalId: canonicalUrl,
      title,
      content: description || undefined,
      url: canonicalUrl,
      market: 'hk',
      symbols: [symbol.replace('.HK', '')],
      triggerType: 'news',
      aiProcessed: false,
      publishedAt,
    });
  }
  return results;
}

async function fetchSymbolRSS(symbol: string): Promise<Partial<NewsItem>[]> {
  const url = `https://feeds.finance.yahoo.com/rss/2.0/headline?s=${encodeURIComponent(symbol)}&region=HK&lang=zh-Hant-HK`;
  try {
    const res = await proxyAwareFetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const xml = await res.text();
    return parseSymbolRSS(xml, symbol);
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    logger.warn(`fetchSymbolRSS(${symbol}) failed: ${msg}`);
    return [];
  }
}

export async function fetchHKStockNews(): Promise<Partial<NewsItem>[]> {
  logger.info('Fetching HK stock news via Yahoo Finance RSS...');

  const results = await Promise.allSettled(HK_SYMBOLS.map(fetchSymbolRSS));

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
