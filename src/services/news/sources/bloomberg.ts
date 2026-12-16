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

async function fetchFeed(url: string, section: string): Promise<Partial<NewsItem>[]> {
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
      const market = classifyBloombergMarket(headline, description, section);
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

/**
 * Broad market coverage includes untagged macro stories; no symbol is required.
 * Each item is classified into its accurate market ('macro' | 'us' | 'hk' | 'a' | 'btc').
 * When `market` is specified, only items matching that market are returned.
 */
export async function fetchBloombergNews(market?: Market): Promise<Partial<NewsItem>[]> {
  const batches = await Promise.all(FEEDS.map(async ({ section, query }) => {
    const direct = await fetchFeed(`https://feeds.bloomberg.com/${section}/news.rss`, section);
    if (direct.length > 0) return direct;

    const search = encodeURIComponent(`site:bloomberg.com (${query}) when:1d`);
    return fetchFeed(`https://news.google.com/rss/search?q=${search}&hl=en-US&gl=US&ceid=US:en`, section);
  }));

  const seen = new Set<string>();
  return batches.flat()
    .sort((a, b) => b.publishedAt!.getTime() - a.publishedAt!.getTime())
    .filter(item => {
      if (market && item.market !== market) return false;
      const keys = [`url:${item.url}`, `title:${item.title!.toLowerCase().replace(/\s+/g, ' ').trim()}`];
      const duplicate = keys.some(key => seen.has(key));
      keys.forEach(key => seen.add(key));
      return !duplicate;
    });
}
