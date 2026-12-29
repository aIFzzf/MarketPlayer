import { proxyAwareFetch } from '../../../utils/http';
import { canonicalizeNewsUrl, parseRSSItems, sanitizeRssContent } from '../utils/rss';
/**
 * 加密货币扩展数据源
 *
 * 补充现有 CoinGecko/CoinDesk，从 Cointelegraph 和 The Block 抓取加密货币新闻。
 */

import { logger } from '../../../utils/logger';
import { NewsItem } from '../../../models/signal';

async function fetchCryptoRSS(
  feedUrl: string,
  sourceName: string,
  limit: number = 20,
): Promise<Partial<NewsItem>[]> {
  try {
    const res = await proxyAwareFetch(feedUrl, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    const xml = await res.text();
    const results: Partial<NewsItem>[] = [];
    for (const { title, link, description, publishedAt } of parseRSSItems(xml, limit)) {
      const canonicalUrl = canonicalizeNewsUrl(link) || link;
      results.push({
        source: sourceName,
        externalId: canonicalUrl,
        title,
        content: sanitizeRssContent(description, title),
        url: canonicalUrl,
        market: 'btc',
        symbols: ['BTC'],
        triggerType: 'news',
        aiProcessed: false,
        publishedAt,
      });
    }

    return results;
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    logger.warn(`fetchCryptoRSS(${sourceName}) failed: ${msg}`);
    return [];
  }
}

export async function fetchCryptoExtraNews(): Promise<Partial<NewsItem>[]> {
  logger.info('Fetching extra crypto news from Cointelegraph and The Block...');

  const [cointelegraphItems, theBlockItems] = await Promise.all([
    fetchCryptoRSS('https://cointelegraph.com/rss', 'cointelegraph', 20),
    fetchCryptoRSS('https://www.theblock.co/rss.xml', 'theblock', 20),
  ]);

  const seen = new Set<string>();
  const combined: Partial<NewsItem>[] = [];

  for (const item of [...cointelegraphItems, ...theBlockItems]) {
    const key = item.externalId ?? item.title ?? '';
    if (!key || seen.has(key)) continue;
    seen.add(key);
    combined.push(item);
    if (combined.length >= 20) break;
  }

  logger.info(`fetchCryptoExtraNews: returning ${combined.length} items`);
  return combined;
}
