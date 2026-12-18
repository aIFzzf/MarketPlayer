import { canonicalizeNewsUrl, canonicalizeOptionalNewsUrl } from '../src/services/news/utils/rss';
import { fetchCryptoExtraNews } from '../src/services/news/sources/crypto-extra';
import { fetchUSMarketNewsViaGoogle, resetGoogleNewsCacheForTests } from '../src/services/news/sources/google-news';
import { NewsService } from '../src/services/news/adapters/service';
import type { NewsAdapter } from '../src/services/news/adapters/base';

jest.mock('../src/utils/logger', () => ({
  logger: {
    info: jest.fn(),
    debug: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

const rssDoc = (...items: string[]) =>
  `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel>${items.join('')}</channel></rss>`;

const rssItem = (title: string, link: string, pubDate = 'Fri, 18 Dec 2026 12:30:00 GMT') =>
  `<item><title><![CDATA[${title}]]></title><link>${link}</link><description><![CDATA[Summary]]></description><pubDate>${pubDate}</pubDate></item>`;

describe('News URL canonicalization and cross-adapter dedup', () => {
  beforeEach(() => {
    resetGoogleNewsCacheForTests();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('strips feed_item_type, utm_*, syn-*, and oc params while leaving non-URL IDs untouched', () => {
    expect(
      canonicalizeNewsUrl(
        'https://seekingalpha.com/news/4684349-micron-dips?utm_source=feed_news_all&utm_medium=referral&feed_item_type=news',
      ),
    ).toBe('https://seekingalpha.com/news/4684349-micron-dips');

    expect(
      canonicalizeNewsUrl('https://www.ft.com/content/35337ffd-5194-454c-b5f1-bfc4f22f4538?syn-25a6b1a6=1'),
    ).toBe('https://www.ft.com/content/35337ffd-5194-454c-b5f1-bfc4f22f4538');

    expect(canonicalizeOptionalNewsUrl('wscn:3217665')).toBe('wscn:3217665');
    expect(canonicalizeOptionalNewsUrl('https://cointelegraph.com/news/btc?utm_source=rss&id=42')).toBe(
      'https://cointelegraph.com/news/btc?id=42',
    );
  });

  it('canonicalizes Cointelegraph and Google News RSS URLs in source fetchers', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('cointelegraph.com')) {
        return new Response(
          rssDoc(rssItem('Bitcoin surges on ETF inflows', 'https://cointelegraph.com/news/btc-etf?utm_source=rss_feed&utm_medium=rss')),
          { status: 200 },
        );
      }
      if (url.includes('theblock.co')) {
        return new Response(rssDoc(), { status: 200 });
      }
      return new Response(
        rssDoc(rssItem('Fed holds rates steady - Reuters', 'https://news.google.com/rss/articles/CBMiTest123?oc=5')),
        { status: 200 },
      );
    });

    const cryptoItems = await fetchCryptoExtraNews();
    expect(cryptoItems).toHaveLength(1);
    expect(cryptoItems[0]).toMatchObject({
      source: 'cointelegraph',
      externalId: 'https://cointelegraph.com/news/btc-etf',
      url: 'https://cointelegraph.com/news/btc-etf',
    });

    const googleItems = await fetchUSMarketNewsViaGoogle();
    expect(googleItems).toHaveLength(1);
    expect(googleItems[0]).toMatchObject({
      source: 'google_news',
      externalId: 'https://news.google.com/rss/articles/CBMiTest123',
      url: 'https://news.google.com/rss/articles/CBMiTest123',
    });
    expect(fetchSpy).toHaveBeenCalled();
  });

  it('deduplicates across NewsService adapters even when one adapter omits tracking params and another translates the title', async () => {
    const adapter1: NewsAdapter = {
      getName: () => 'primary',
      getType: () => 'api',
      healthCheck: async () => true,
      fetchNews: async () => ({
        source: 'primary',
        fetchedAt: new Date(),
        items: [
          {
            source: 'ft',
            externalId: 'https://www.ft.com/content/35337ffd-5194-454c-b5f1-bfc4f22f4538',
            url: 'https://www.ft.com/content/35337ffd-5194-454c-b5f1-bfc4f22f4538',
            title: '英国政府放弃清洁能源目标',
            market: 'macro',
          },
        ],
      }),
    };

    const adapter2: NewsAdapter = {
      getName: () => 'secondary',
      getType: () => 'mcp',
      healthCheck: async () => true,
      fetchNews: async () => ({
        source: 'secondary',
        fetchedAt: new Date(),
        items: [
          {
            source: 'ft',
            externalId: 'https://www.ft.com/content/35337ffd-5194-454c-b5f1-bfc4f22f4538?syn-25a6b1a6=1',
            url: 'https://www.ft.com/content/35337ffd-5194-454c-b5f1-bfc4f22f4538?syn-25a6b1a6=1',
            title: 'UK government drops clean energy target',
            market: 'macro',
          },
        ],
      }),
    };

    const service = new NewsService({
      adapters: [
        { name: 'primary', type: 'api', config: {}, markets: ['macro'], priority: 1, enabled: true },
        { name: 'secondary', type: 'mcp', config: {}, markets: ['macro'], priority: 2, enabled: true },
      ],
    });
    // Inject test adapters directly into marketAdapters map
    (service as unknown as { marketAdapters: Map<string, NewsAdapter[]> }).marketAdapters.set('macro', [
      adapter1,
      adapter2,
    ]);

    const res = await service.fetchNews({ market: 'macro' });
    expect(res.items).toHaveLength(1);
    expect(res.items[0].title).toBe('英国政府放弃清洁能源目标');
  });
});
