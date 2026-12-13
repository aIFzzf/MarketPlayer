import { proxyAwareFetch } from '../../../utils/http';
import { NewsItem } from '../../../models/signal';
import { Market } from '../../../types/market';
import { logger } from '../../../utils/logger';
import { parseRSSItems } from '../utils/rss';

const FEEDS = [
  { section: 'markets', query: 'markets OR stocks' },
  { section: 'technology', query: 'technology OR Apple OR Nvidia' },
  { section: 'economics', query: 'economy OR fed OR china' },
];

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

export function extractBloombergSymbols(title: string, content = ''): string[] {
  // Ignore HTML attributes/URLs, which can contain unrelated ticker strings.
  const text = `${title} ${content.replace(/<[^>]*>/g, ' ')}`;
  return SYMBOL_PATTERNS.filter(([, pattern]) => pattern.test(text)).map(([symbol]) => symbol);
}

async function fetchFeed(url: string, market: Market): Promise<Partial<NewsItem>[]> {
  try {
    const response = await proxyAwareFetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept': 'application/rss+xml, application/xml, text/xml, */*',
      },
      signal: AbortSignal.timeout(12000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);

    return parseRSSItems(await response.text()).map(({ title, link, description, publishedAt }) => {
      const headline = title.replace(/\s+[-–—]\s+Bloomberg(?:\.com)?\s*$/i, '');
      return {
        source: 'bloomberg',
        externalId: link,
        title: headline,
        content: description || undefined,
        url: link,
        market,
        symbols: extractBloombergSymbols(headline, description),
        triggerType: 'news',
        aiProcessed: false,
        publishedAt,
      };
    });
  } catch (error) {
    logger.warn(`Bloomberg RSS (${url}) failed: ${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
}

/** Broad market coverage includes untagged macro stories; no symbol is required. */
export async function fetchBloombergNews(market: Market = 'us'): Promise<Partial<NewsItem>[]> {
  const batches = await Promise.all(FEEDS.map(async ({ section, query }) => {
    const direct = await fetchFeed(`https://feeds.bloomberg.com/${section}/news.rss`, market);
    if (direct.length > 0) return direct;

    const search = encodeURIComponent(`site:bloomberg.com (${query}) when:1d`);
    return fetchFeed(`https://news.google.com/rss/search?q=${search}&hl=en-US&gl=US&ceid=US:en`, market);
  }));

  const seen = new Set<string>();
  return batches.flat()
    .sort((a, b) => b.publishedAt!.getTime() - a.publishedAt!.getTime())
    .filter(item => {
      const keys = [`url:${item.url}`, `title:${item.title!.toLowerCase().replace(/\s+/g, ' ').trim()}`];
      const duplicate = keys.some(key => seen.has(key));
      keys.forEach(key => seen.add(key));
      return !duplicate;
    });
}
