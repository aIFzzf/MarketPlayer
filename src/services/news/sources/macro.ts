import { RssFeedCache } from '../utils/rss-feed-cache';
import { resetGoogleNewsThrottleForTests } from '../utils/google-news-throttle';
import { canonicalizeNewsUrl, sanitizeRssContent } from '../utils/rss';
/**
 * 宏观经济数据源（新市场分类：'macro'）
 *
 * 来源：
 * - 美联储新闻稿 RSS
 * - ECB（欧央行）新闻稿 RSS
 * - IMF 新闻聚合 RSS
 * - Google News 宏观主题聚合
 */

import { logger } from '../../../utils/logger';
import { NewsItem } from '../../../models/signal';

const macroFeedCache = new RssFeedCache();

export function resetMacroNewsCacheForTests(): void {
  macroFeedCache.clear();
  resetGoogleNewsThrottleForTests();
}

async function fetchMacroRSS(
  feedUrl: string,
  sourceName: string,
  symbols: string[],
  limit: number = 15,
): Promise<Partial<NewsItem>[]> {
  const rssItems = await macroFeedCache.getOrFetch(sourceName, feedUrl, {
    limit,
    headers: {
      'User-Agent': 'Mozilla/5.0',
      'Accept': 'application/rss+xml, application/xml, text/xml, */*',
    },
    timeoutMs: 12_000,
    onFailure: ({ message, cooldownMs, newlyEntered }) => {
      if (newlyEntered) {
        logger.warn(`fetchMacroRSS(${sourceName}) failed: ${message} (cooling down ${Math.round(cooldownMs / 1000)}s)`);
      }
    },
  });

  return rssItems.map(({ title, link, description, publishedAt }) => {
    const canonicalUrl = canonicalizeNewsUrl(link) || link;
    return {
      source: sourceName,
      externalId: canonicalUrl,
      title,
      content: sanitizeRssContent(description, title),
      url: canonicalUrl,
      market: 'macro',
      symbols,
      triggerType: 'news',
      aiProcessed: false,
      publishedAt,
    };
  });
}

const MACRO_SOURCES = [
  {
    url: 'https://www.federalreserve.gov/feeds/press_all.xml',
    name: 'federal_reserve',
    symbols: ['USD'],
    limit: 10,
  },
  {
    url: 'https://www.ecb.europa.eu/rss/press.html',
    name: 'ecb',
    symbols: ['EUR'],
    limit: 10,
  },
  {
    url: 'https://news.google.com/rss/search?q=site:imf.org+when:7d&hl=en-US&gl=US&ceid=US:en',
    name: 'imf',
    symbols: [],
    limit: 8,
  },
  {
    url: 'https://news.google.com/rss/search?q=central+bank+interest+rate+monetary+policy&hl=en-US&gl=US&ceid=US:en',
    name: 'google_news_macro',
    symbols: [],
    limit: 10,
  },
  {
    url: 'https://news.google.com/rss/search?q=inflation+GDP+employment+economic+data&hl=en-US&gl=US&ceid=US:en',
    name: 'google_news_economic',
    symbols: [],
    limit: 10,
  },
];

export async function fetchMacroNews(): Promise<Partial<NewsItem>[]> {
  logger.info('Fetching macro economic news...');

  const batches = await Promise.allSettled(
    MACRO_SOURCES.map(({ url, name, symbols, limit }) =>
      fetchMacroRSS(url, name, symbols, limit),
    ),
  );

  const seen = new Set<string>();
  const all: Partial<NewsItem>[] = [];

  for (const batch of batches) {
    if (batch.status !== 'fulfilled') continue;
    for (const item of batch.value) {
      const key = item.externalId ?? item.url ?? item.title ?? '';
      if (key && !seen.has(key)) {
        seen.add(key);
        all.push(item);
      }
    }
  }

  logger.info(`fetchMacroNews: returning ${all.length} items`);
  return all.slice(0, 40);
}
