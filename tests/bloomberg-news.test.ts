import {
  canonicalizeBloombergUrl,
  extractBloombergSymbols,
  fetchBloombergNews,
  resetBloombergFeedCache,
} from '../src/services/news/sources/bloomberg';
import { createNewsService, NewsService } from '../src/services/news/adapters/service';
import { NewsResult } from '../src/services/news/adapters/base';

jest.mock('../src/utils/logger', () => ({ logger: {
  info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn(),
} }));

const feed = (...items: string[]) => `<rss version="2.0"><channel>${items.join('')}</channel></rss>`;
const article = (title: string, link: string, date = 'Sun, 06 Dec 2026 10:00:00 GMT', description = '') =>
  `<item><title><![CDATA[${title}]]></title><link>${link}</link><description><![CDATA[${description}]]></description><pubDate>${date}</pubDate></item>`;
const response = (xml: string, status = 200) => new Response(xml, { status });
let fetchMock: jest.SpiedFunction<typeof fetch>;

beforeEach(() => {
  resetBloombergFeedCache();
  fetchMock = jest.spyOn(globalThis, 'fetch');
});
afterEach(() => { jest.restoreAllMocks(); });

describe('Bloomberg RSS', () => {
  it('parses all three official feeds, normalizes fields, deduplicates and sorts newest first', async () => {
    const older = article('Apple &amp; Nvidia rally', 'https://www.bloomberg.com/news/older',
      'Sun, 06 Dec 2026 09:00:00 GMT', '<p>Microsoft joins the rally.</p>');
    fetchMock.mockImplementation(async url => {
      if (String(url).includes('/technology/')) return response(feed(older,
        article('Tesla surges', 'https://www.bloomberg.com/news/newest')));
      if (String(url).includes('/economics/')) return response(feed(
        article('Fed signals rate cut', 'https://www.bloomberg.com/news/fed', 'Sun, 06 Dec 2026 08:00:00 GMT')));
      return response(feed(older));
    });

    const items = await fetchBloombergNews();
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      'https://feeds.bloomberg.com/markets/news.rss',
      'https://feeds.bloomberg.com/technology/news.rss',
      'https://feeds.bloomberg.com/economics/news.rss',
    ]);
    expect(items.map(item => item.title)).toEqual(['Tesla surges', 'Apple & Nvidia rally', 'Fed signals rate cut']);
    expect(items[1]).toMatchObject({ source: 'bloomberg', externalId: 'https://www.bloomberg.com/news/older',
      url: 'https://www.bloomberg.com/news/older', market: 'us', symbols: ['AAPL', 'NVDA', 'MSFT'],
      content: '<p>Microsoft joins the rally.</p>', triggerType: 'news', aiProcessed: false,
      publishedAt: new Date('2026-12-06T09:00:00Z') });
    expect(items[2].symbols).toEqual([]);
    for (const [, options] of fetchMock.mock.calls) {
      expect(options?.headers).toMatchObject({ 'User-Agent': expect.stringMatching(/^Mozilla\/5\.0 /),
        Accept: expect.stringContaining('application/rss+xml') });
      expect(options?.signal).toBeInstanceOf(AbortSignal);
    }
  });

  it.each(['http', 'network', 'empty', 'blocked-html', 'malformed'])(
    'falls back to scoped, recent Google News RSS after %s responses', async failure => {
      fetchMock.mockImplementation(async url => {
        if (String(url).startsWith('https://feeds.bloomberg.com/')) {
          if (failure === 'network') throw new Error('IP blocked');
          if (failure === 'http') return response('Forbidden', 403);
          if (failure === 'blocked-html') return response('<html>Cloudflare challenge</html>');
          if (failure === 'malformed') return response(feed('<item><title>Missing link</title></item>'));
          return response(feed());
        }
        return response(feed(article('Bitcoin gains - Bloomberg', 'https://news.google.com/rss/articles/btc',
          undefined, 'Tencent and Alibaba invest.')));
      });

      const items = await fetchBloombergNews('btc');
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ source: 'bloomberg', title: 'Bitcoin gains', market: 'btc',
        externalId: 'https://news.google.com/rss/articles/btc', symbols: ['700.HK', '9988.HK', 'BTC'] });
      const fallbackUrls = fetchMock.mock.calls.map(([url]) => new URL(String(url)))
        .filter(url => url.hostname === 'news.google.com');
      expect(fallbackUrls).toHaveLength(3);
      expect(fallbackUrls.map(url => url.searchParams.get('q'))).toEqual([
        'site:bloomberg.com (markets OR stocks) when:1d',
        'site:bloomberg.com (technology OR Apple OR Nvidia) when:1d',
        'site:bloomberg.com (economy OR fed OR china) when:1d',
      ]);
      expect(fallbackUrls.every(url => url.pathname === '/rss/search')).toBe(true);
    },
  );

  it('retains healthy direct feeds while falling back only for the failed section', async () => {
    fetchMock.mockImplementation(async url => {
      if (String(url).includes('/technology/')) return response('Unavailable', 503);
      if (String(url).includes('news.google.com')) return response(feed(
        article('Nvidia rises - Bloomberg', 'https://news.google.com/rss/articles/nvda')));
      return response(feed(article('Fed holds rates', 'https://www.bloomberg.com/news/fed')));
    });
    const items = await fetchBloombergNews();
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(items.map(item => item.title)).toEqual(['Fed holds rates', 'Nvidia rises']);
    expect(items.every(item => item.source === 'bloomberg')).toBe(true);
    expect(items.map(item => item.market)).toEqual(['macro', 'us']);
  });

  it('returns an empty list when both direct feeds and fallbacks fail', async () => {
    fetchMock.mockRejectedValue(new Error('Network unavailable'));
    await expect(fetchBloombergNews()).resolves.toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });

  it('backs off rate-limited (429) and failing (502) feeds across repeated calls', async () => {
    fetchMock.mockImplementation(async url => {
      if (String(url).startsWith('https://feeds.bloomberg.com/')) return response('Bad Gateway', 502);
      return response('Too Many Requests', 429);
    });

    await expect(fetchBloombergNews()).resolves.toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(6);

    // Subsequent call within cooldown window should not hit either failing direct RSS or 429 Google fallback.
    await expect(fetchBloombergNews()).resolves.toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });

  it('strips tracking query params from externalId/url and removes Google News HTML stub descriptions', async () => {
    expect(canonicalizeBloombergUrl('https://news.google.com/rss/articles/CBMi123?oc=5&utm_source=rss')).toBe(
      'https://news.google.com/rss/articles/CBMi123',
    );
    expect(canonicalizeBloombergUrl('https://www.bloomberg.com/news/articles/2026-12-17/story?srnd=markets-vp&mod=rss')).toBe(
      'https://www.bloomberg.com/news/articles/2026-12-17/story',
    );

    fetchMock.mockImplementation(async url => {
      if (String(url).includes('/markets/')) {
        return response(feed(article(
          'Gold rebounds on dip buying',
          'https://www.bloomberg.com/news/articles/2026-12-17/gold?srnd=markets-vp&utm_medium=rss',
          'Sun, 06 Dec 2026 10:00:00 GMT',
          'Gold rose after dollar pullback.',
        )));
      }
      if (String(url).includes('/economics/')) return response('Bad Gateway', 502);
      if (String(url).includes('news.google.com')) {
        return response(feed(
          article(
            'Gold rebounds on dip buying - Bloomberg',
            'https://news.google.com/rss/articles/CBMiGold?oc=5',
            'Sun, 06 Dec 2026 10:05:00 GMT',
            '<a href="https://news.google.com/rss/articles/CBMiGold?oc=5">Gold rebounds on dip buying</a>&nbsp;&nbsp;<font color="#6f6f6f">Bloomberg.com</font>',
          ),
          article(
            'PBOC fixes yuan stronger - Bloomberg',
            'https://news.google.com/rss/articles/CBMiPboc?oc=5',
            'Sun, 06 Dec 2026 09:30:00 GMT',
            '<a href="https://news.google.com/rss/articles/CBMiPboc?oc=5">PBOC fixes yuan stronger</a>&nbsp;&nbsp;<font color="#6f6f6f">Bloomberg.com</font>',
          ),
        ));
      }
      return response(feed());
    });

    const items = await fetchBloombergNews();
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      title: 'Gold rebounds on dip buying',
      externalId: 'https://www.bloomberg.com/news/articles/2026-12-17/gold',
      url: 'https://www.bloomberg.com/news/articles/2026-12-17/gold',
      content: 'Gold rose after dollar pullback.',
      market: 'macro',
    });
    expect(items[1]).toMatchObject({
      title: 'PBOC fixes yuan stronger',
      externalId: 'https://news.google.com/rss/articles/CBMiPboc',
      url: 'https://news.google.com/rss/articles/CBMiPboc',
      content: undefined,
      market: 'macro',
    });
  });
});

describe('Bloomberg symbol extraction', () => {
  it.each([
    ['Apple AAPL', 'AAPL'], ['Nvidia NVDA', 'NVDA'], ['Tesla TSLA', 'TSLA'],
    ['Microsoft MSFT', 'MSFT'], ['Amazon AMZN', 'AMZN'], ['Google GOOGL Alphabet GOOG', 'GOOGL'],
    ['Meta META', 'META'], ['Tencent 0700.HK 700.HK', '700.HK'],
    ['Alibaba 9988.HK', '9988.HK'], ['Bitcoin BTC', 'BTC'],
  ])('recognizes company names and tickers in %s without duplicate symbols', (text, symbol) => {
    for (const alias of text.split(' ')) {
      expect(extractBloombergSymbols(alias)).toEqual([symbol]);
      expect(extractBloombergSymbols('Markets rally', `<p>${alias}</p>`)).toEqual([symbol]);
    }
    expect(extractBloombergSymbols(text)).toEqual([symbol]);
  });

  it('preserves untagged macro stories and avoids substring and HTML attribute matches', () => {
    expect(extractBloombergSymbols('Fed weighs inflation and China growth')).toEqual([]);
    expect(extractBloombergSymbols('Metals and meta analysis', '<a href="https://example.com/AAPL">Markets</a>'))
      .toEqual([]);
  });
});

describe('NewsService Bloomberg priority', () => {
  const savedEnv = { NEWS_ADAPTERS: process.env.NEWS_ADAPTERS, MCP_NEWS_SERVER: process.env.MCP_NEWS_SERVER,
    FINNHUB_API_KEY: process.env.FINNHUB_API_KEY };
  beforeEach(() => {
    delete process.env.NEWS_ADAPTERS;
    delete process.env.MCP_NEWS_SERVER;
    process.env.FINNHUB_API_KEY = 'test-key';
  });
  afterEach(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('registers Bloomberg at priority 60 ahead of Finnhub, Google and builtins', () => {
    process.env.NEWS_ADAPTERS = JSON.stringify([59, 61].map(priority => ({
      name: `probe-${priority}`, type: 'custom', config: { name: `probe-${priority}` },
      markets: ['us'], priority, enabled: true,
    })));
    expect(createNewsService().getMarketAdapters('us').map(adapter => adapter.getName())).toEqual([
      'probe-59', 'bloomberg', 'probe-61', 'global-media', 'finnhub-us', 'google-news-us', 'us-stock-builtin',
    ]);
  });

  it.each([
    ['us', 'Nvidia surges on AI chip demand', ['NVDA']],
    ['hk', 'Tencent 0700.HK rallies in Hong Kong trading', ['700.HK']],
    ['a', 'China CSI 300 and Shanghai stocks rally', []],
    ['btc', 'Bitcoin BTC ETF inflows hit weekly record', ['BTC']],
    ['macro', 'Fed holds rates steady amid inflation watch', []],
  ] as const)('registers and routes Bloomberg accurately for %s without market leakage', async (market, headline, expectedSymbols) => {
    fetchMock.mockImplementation(async () => response(feed(article(headline, `https://www.bloomberg.com/news/${market}`))));
    const adapter = createNewsService().getMarketAdapters(market)[0];
    expect(adapter.getName()).toBe('bloomberg');
    const result = await adapter.fetchNews({ market });
    expect(result.source).toBe('bloomberg');
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({ market, symbols: expectedSymbols, source: 'bloomberg' });
  });

  it('merges by priority despite out-of-order completion and deduplicates by ID, URL and title', async () => {
    let release!: (result: NewsResult) => void;
    const delayedBloomberg = new Promise<NewsResult>(resolve => { release = resolve; });
    const result = (source: string, items: NewsResult['items']): NewsResult => ({ source, items, fetchedAt: new Date() });
    const bloombergItems = [
      { source: 'bloomberg', externalId: 'bb-id', url: 'https://bloomberg.com/id', title: 'ID story' },
      { source: 'bloomberg', externalId: 'bb-url', url: 'https://bloomberg.com/url', title: 'URL story' },
      { source: 'bloomberg', externalId: 'bb-title', url: 'https://bloomberg.com/title', title: 'Apple rallies' },
    ];
    const generic = [
      { externalId: 'bb-id', url: 'https://other.com/id', title: 'Different headline' },
      { externalId: 'finnhub-123', url: 'https://bloomberg.com/url', title: 'Different URL headline' },
      { externalId: 'google-456', url: 'https://news.google.com/rss/articles/apple', title: ' Apple   rallies - Bloomberg' },
    ];
    const configs = [
      { name: 'builtin', priority: 100, fetchFunction: async () => result('builtin', [{ title: 'Builtin unique' }]) },
      { name: 'google', priority: 90, fetchFunction: async () => result('google', generic) },
      { name: 'bloomberg', priority: 60, fetchFunction: () => delayedBloomberg },
      { name: 'finnhub', priority: 80, fetchFunction: async () => result('finnhub', [{ title: 'Finnhub unique' }]) },
      { name: 'failed', priority: 70, fetchFunction: async (): Promise<NewsResult> => { throw new Error('Source down'); } },
    ];
    const service = new NewsService({ adapters: configs.map(adapter => ({
      name: adapter.name, type: 'custom', config: adapter, priority: adapter.priority, markets: ['us'], enabled: true,
    })) });
    const pending = service.fetchNews({ market: 'us' });
    await Promise.resolve();
    release(result('bloomberg', bloombergItems));
    const merged = await pending;
    expect(merged.items).toEqual([...bloombergItems, { title: 'Finnhub unique' }, { title: 'Builtin unique' }]);
    expect(merged.source).toBe('bloomberg+finnhub+google+builtin');
  });

  it('shares a single in-flight fetch and 3-minute cache across all 5 markets', async () => {
    fetchMock.mockImplementation(async () => response(feed(article('Fed holds rates', 'https://www.bloomberg.com/news/fed'))));
    const service = createNewsService();
    const markets = ['us', 'hk', 'a', 'btc', 'macro'] as const;

    // Concurrent calls across all 5 markets should trigger only 1 set of 3 Bloomberg RSS requests.
    const results = await Promise.all(
      markets.map(market => service.getMarketAdapters(market)[0].fetchNews({ market })),
    );
    expect(fetchMock).toHaveBeenCalledTimes(3);
    results.forEach((res, idx) => {
      expect(res.source).toBe('bloomberg');
      if (markets[idx] === 'macro') {
        expect(res.items).toHaveLength(1);
        expect(res.items[0].market).toBe('macro');
      } else {
        expect(res.items).toHaveLength(0);
      }
    });

    // Subsequent call within 3 minutes should hit the cache without any network calls.
    const cached = await service.getMarketAdapters('macro')[0].fetchNews({ market: 'macro' });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(cached.items[0].market).toBe('macro');
  });

  it('filters Bloomberg Google News section, insights, topic, and bare entity/ETF stubs', async () => {
    fetchMock.mockImplementation(async url => {
      const target = String(url);
      if (target.includes('feeds.bloomberg.com')) {
        return response('', 403);
      }
      if (target.includes('markets%20OR%20stocks')) {
        return response(feed(
          article('Investing - Bloomberg', 'https://news.google.com/rss/articles/investing', 'Fri, 26 Dec 2026 06:00:00 GMT', '<a href="https://news.google.com/rss/articles/investing">Investing</a> Bloomberg'),
          article('All foreign-exhange Insights - Bloomberg', 'https://news.google.com/rss/articles/fx-insights', 'Fri, 26 Dec 2026 06:00:00 GMT', '<a href="https://news.google.com/rss/articles/fx-insights">All foreign-exhange Insights</a> Bloomberg'),
          article('Bloomberg Professional Services - Bloomberg', 'https://news.google.com/rss/articles/bps', 'Fri, 26 Dec 2026 06:00:00 GMT', '<a href="https://news.google.com/rss/articles/bps">Bloomberg Professional Services</a> Bloomberg'),
          article('El Niño: Trending News, Latest Updates, Analysis - Bloomberg', 'https://news.google.com/rss/articles/elnino', 'Fri, 26 Dec 2026 06:00:00 GMT', '<a href="https://news.google.com/rss/articles/elnino">El Niño: Trending News, Latest Updates, Analysis</a> Bloomberg'),
          article('Carlsberg India Ltd - Bloomberg', 'https://news.google.com/rss/articles/carlsberg', 'Fri, 26 Dec 2026 06:00:00 GMT', '<a href="https://news.google.com/rss/articles/carlsberg">Carlsberg India Ltd</a> Bloomberg'),
          article('Harvest SSE STAR Chip Design Theme ETF - Bloomberg', 'https://news.google.com/rss/articles/etf', 'Fri, 26 Dec 2026 06:00:00 GMT', '<a href="https://news.google.com/rss/articles/etf">Harvest SSE STAR Chip Design Theme ETF</a> Bloomberg'),
          article('Trump Says He Will Sign Chip Export Control Legislation - Bloomberg', 'https://news.google.com/rss/articles/chip-bill', 'Fri, 26 Dec 2026 06:05:00 GMT', '<a href="https://news.google.com/rss/articles/chip-bill">Trump Says He Will Sign Chip Export Control Legislation</a> Bloomberg'),
        ));
      }
      return response(feed());
    });

    const items = await fetchBloombergNews();
    expect(items).toHaveLength(1);
    expect(items[0].title).toBe('Trump Says He Will Sign Chip Export Control Legislation');
  });
});
