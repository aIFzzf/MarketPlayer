import {
  GLOBAL_MEDIA_FEEDS,
  classifyGlobalMediaMarket,
  fetchGlobalMediaNews,
  getGlobalMediaSourceTier,
  parseGlobalMediaRssItems,
  parseWallstreetCNLiveItems,
  resetGlobalMediaCache,
  type GlobalMediaFeedConfig,
} from '../src/services/news/sources/global-media';
import { canonicalizeNewsUrl } from '../src/services/news/utils/rss';
import {
  DEFAULT_VIP_ACCOUNTS,
  fetchVipSocialNews,
  isReputableVipSource,
  resetVipSocialCacheForTests,
  stripPublisherSuffix,
} from '../src/services/news/sources/vip-social';
import {
  classifyBloombergMarket,
  fetchBloombergNews,
  resetBloombergFeedCache,
} from '../src/services/news/sources/bloomberg';
import { createNewsService, NewsService } from '../src/services/news/adapters/service';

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

const rssItem = (
  title: string,
  link: string,
  opts: { description?: string; pubDate?: string; sourceName?: string; sourceUrl?: string } = {},
) => {
  const pubDate = opts.pubDate ?? 'Wed, 16 Dec 2026 15:00:00 GMT';
  const sourceTag = opts.sourceName
    ? `<source${opts.sourceUrl ? ` url="${opts.sourceUrl}"` : ''}>${opts.sourceName}</source>`
    : '';
  return `<item><title><![CDATA[${title}]]></title><link>${link}</link><description><![CDATA[${opts.description ?? ''}]]></description><pubDate>${pubDate}</pubDate>${sourceTag}</item>`;
};

describe('Global Authoritative Media Sources', () => {
  let fetchMock: jest.SpiedFunction<typeof fetch>;

  beforeEach(() => {
    resetGlobalMediaCache();
    resetBloombergFeedCache();
    fetchMock = jest.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('registers verified international, central bank, and Asia-Pacific outlets with source tiers', () => {
    const sources = new Set(GLOBAL_MEDIA_FEEDS.map(f => f.source));
    expect(sources).toEqual(
      expect.objectContaining({
        // check core outlets exist via array check below
      }),
    );
    for (const expected of [
      'fed_official',
      'ecb_official',
      'wsj',
      'ft',
      'reuters',
      'cnbc',
      'nikkei',
      'scmp',
      'wallstreetcn',
      'marketwatch',
    ]) {
      expect(sources.has(expected)).toBe(true);
    }
    expect(getGlobalMediaSourceTier('fed_official')).toBe('official');
    expect(getGlobalMediaSourceTier('ecb_official')).toBe('official');
    expect(getGlobalMediaSourceTier('reuters')).toBe('tier1');
    expect(getGlobalMediaSourceTier('wsj')).toBe('tier1');
    expect(getGlobalMediaSourceTier('ft')).toBe('tier1');
    expect(getGlobalMediaSourceTier('nikkei')).toBe('tier1');
    expect(getGlobalMediaSourceTier('wallstreetcn')).toBe('tier1');
    expect(getGlobalMediaSourceTier('marketwatch')).toBe('tier2');
  });

  it('parses RSS feeds, strips publisher suffixes, drops Opinion/Editorial, and classifies markets', () => {
    const reutersFeed: GlobalMediaFeedConfig = {
      id: 'reuters_test',
      source: 'reuters',
      sourceTier: 'tier1',
      url: 'https://news.google.com/rss/search?q=site:reuters.com',
      format: 'rss',
      defaultMarket: 'us',
      limit: 10,
      stripPublisherSuffix: /\s+[-–—]\s+Reuters\s*$/i,
    };

    const xml = rssDoc(
      rssItem('Fed signals slower pace of rate cuts in 2027 - Reuters', 'https://reuters.com/fed-1'),
      rssItem('Nvidia beats revenue expectations on AI chip demand - Reuters', 'https://reuters.com/nvda-1'),
      rssItem('Opinion: Why central banks might regret easing - Reuters', 'https://reuters.com/op-1'),
      rssItem('Editorial: The future of global trade - Reuters', 'https://reuters.com/ed-1'),
    );

    const items = parseGlobalMediaRssItems(xml, reutersFeed);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      source: 'reuters',
      title: 'Fed signals slower pace of rate cuts in 2027',
      market: 'macro',
    });
    expect(items[1]).toMatchObject({
      source: 'reuters',
      title: 'Nvidia beats revenue expectations on AI chip demand',
      market: 'us',
      symbols: ['NVDA'],
    });
  });

  it('drops CNBC stock quote pages, section index pages, and Google News bare profile stubs', () => {
    const cnbcFeed: GlobalMediaFeedConfig = {
      id: 'cnbc_test',
      source: 'cnbc',
      sourceTier: 'tier1',
      url: 'https://news.google.com/rss/search?q=site:cnbc.com+(markets+OR+stocks)+when:1d&hl=en-US&gl=US&ceid=US:en',
      format: 'rss',
      defaultMarket: 'us',
      limit: 20,
      stripPublisherSuffix: /\s+[-–—]\s+CNBC\s*$/i,
    };

    const xml = rssDoc(
      rssItem("Check out On Holding AG's stock price (ONON) in real time - CNBC", 'https://news.google.com/rss/articles/quote-1', { description: "Check out On Holding AG's stock price (ONON) in real time   CNBC" }),
      rssItem('TSLA, AMZN, NVDA - Stock Price, Quote - CNBC', 'https://news.google.com/rss/articles/quote-2'),
      rssItem('Transportation News: Airlines, Autos, Roads and Rails - CNBC', 'https://news.google.com/rss/articles/sec-1'),
      rssItem('Politics & Policy - CNBC', 'https://news.google.com/rss/articles/sec-2'),
      rssItem('Latest News - CNBC', 'https://news.google.com/rss/articles/sec-3'),
      rssItem('Jensen Huang - CNBC', 'https://news.google.com/rss/articles/prof-1', { description: 'Jensen Huang &nbsp;&nbsp; CNBC' }),
      rssItem('Howard Lutnick - CNBC', 'https://news.google.com/rss/articles/prof-2', { description: 'Howard Lutnick &nbsp;&nbsp; CNBC' }),
      rssItem('BILL Holdings - CNBC', 'https://news.google.com/rss/articles/prof-3', { description: 'BILL Holdings &nbsp;&nbsp; CNBC' }),
      rssItem('Nvidia Quote - CNBC', 'https://www.cnbc.com/quotes/NVDA'),
      rssItem('Fed Holds Rates Steady - CNBC', 'https://news.google.com/rss/articles/real-1', { description: 'Fed Holds Rates Steady   CNBC' }),
      rssItem('New Berkshire buys push its Delta stake above 10% - CNBC', 'https://news.google.com/rss/articles/real-2', { description: 'New Berkshire buys push its Delta stake above 10%   CNBC' }),
    );

    const items = parseGlobalMediaRssItems(xml, cnbcFeed);
    expect(items.map(item => item.title)).toEqual([
      'Fed Holds Rates Steady',
      'New Berkshire buys push its Delta stake above 10%',
    ]);
  });

  it('parses WallstreetCN live JSON wire and classifies macro/a/hk/btc accurately', () => {
    const wscnFeed: GlobalMediaFeedConfig = {
      id: 'wscn_test',
      source: 'wallstreetcn',
      sourceTier: 'tier1',
      url: 'https://api-one-wscn.awtmt.com/apiv1/content/lives?channel=global-channel&limit=15',
      format: 'wscn_json',
      defaultMarket: 'macro',
      limit: 10,
    };

    const payload = {
      data: {
        items: [
          {
            id: 1001,
            title: '美联储官员称通胀仍具粘性，降息需保持耐心',
            content_text: '美联储官员周三表示，CPI通胀仍高于目标。',
            uri: 'https://wallstreetcn.com/livenews/1001',
            display_time: 1797439000,
          },
          {
            id: 1002,
            title: '',
            content_text: 'A股三大指数集体走强，沪深两市成交额突破1.5万亿元。',
            uri: 'https://wallstreetcn.com/livenews/1002',
            display_time: 1797438900,
          },
        ],
      },
    };

    const items = parseWallstreetCNLiveItems(payload, wscnFeed);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      source: 'wallstreetcn',
      externalId: 'wscn:1001',
      market: 'macro',
    });
    expect(items[1]).toMatchObject({
      source: 'wallstreetcn',
      externalId: 'wscn:1002',
      market: 'a',
    });
  });

  it('isolates per-feed 429/500 failures, caches healthy feeds, and backs off rate-limited feeds', async () => {
    const testFeeds: GlobalMediaFeedConfig[] = [
      {
        id: 'wsj_ok',
        source: 'wsj',
        sourceTier: 'tier1',
        url: 'https://feeds.content.dowjones.io/public/rss/RSSMarketsMain',
        format: 'rss',
        defaultMarket: 'us',
        limit: 10,
      },
      {
        id: 'rate_limited_feed',
        source: 'ft',
        sourceTier: 'tier1',
        url: 'https://www.ft.com/markets?format=rss',
        format: 'rss',
        defaultMarket: 'macro',
        limit: 10,
      },
    ];

    fetchMock.mockImplementation(async url => {
      if (String(url).includes('dowjones.io')) {
        return new Response(
          rssDoc(rssItem('Apple shares climb after strong iPhone guidance', 'https://wsj.com/aapl')),
          { status: 200 },
        );
      }
      return new Response('Too Many Requests', { status: 429 });
    });

    const first = await fetchGlobalMediaNews(undefined, testFeeds);
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ source: 'wsj', market: 'us', symbols: ['AAPL'] });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Second call within TTL/backoff should reuse cache and NOT re-fetch either feed.
    const second = await fetchGlobalMediaNews('us', testFeeds);
    expect(second).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('classifies global media markets accurately across macro, us, hk, a, and btc', () => {
    expect(classifyGlobalMediaMarket('ECB holds interest rates steady amid sticky inflation', '', 'us')).toBe('macro');
    expect(classifyGlobalMediaMarket('Bitcoin rallies past $110,000 on spot ETF inflows', '', 'us')).toBe('btc');
    expect(classifyGlobalMediaMarket('Tencent and Alibaba boost Hang Seng Index', '', 'macro')).toBe('hk');
    expect(classifyGlobalMediaMarket('CSI 300 and Shanghai Composite gain on stimulus hopes', '', 'macro')).toBe('a');
    expect(classifyGlobalMediaMarket('S&P 500 and Nasdaq hit record highs led by Nvidia', '', 'macro')).toBe('us');
    expect(classifyGlobalMediaMarket('零售股震荡拉升，新华百货涨停，上海九百涨幅居前', '', 'macro')).toBe('a');
    expect(classifyGlobalMediaMarket('沪指早间震荡翻绿，深成指冲高回落', '', 'macro')).toBe('a');
    expect(classifyGlobalMediaMarket('马斯克否认了SpaceX与博通合作研发自有芯片的报道。', '', 'macro')).toBe('us');
  });

  it('deduplicates cross-channel stories before filtering by market so overlapping feeds never emit duplicates', async () => {
    const dualChannelFeeds: GlobalMediaFeedConfig[] = [
      {
        id: 'wallstreetcn_global',
        source: 'wallstreetcn',
        sourceTier: 'tier1',
        url: 'https://api-one-wscn.awtmt.com/apiv1/content/lives?channel=global-channel&limit=15',
        format: 'wscn_json',
        defaultMarket: 'macro',
        limit: 15,
      },
      {
        id: 'wallstreetcn_a_stock',
        source: 'wallstreetcn',
        sourceTier: 'tier1',
        url: 'https://api-one-wscn.awtmt.com/apiv1/content/lives?channel=a-stock-channel&limit=10',
        format: 'wscn_json',
        defaultMarket: 'a',
        limit: 10,
      },
    ];

    fetchMock.mockImplementation(async url => {
      if (String(url).includes('global-channel')) {
        return new Response(JSON.stringify({
          data: {
            items: [
              {
                id: 3216573,
                title: '某行业协会发布最新季度行业运行监测简报。',
                content_text: '某行业协会发布最新季度行业运行监测简报。',
                uri: 'https://wallstreetcn.com/livenews/3216573',
                display_time: 1797475164,
              },
            ],
          },
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        data: {
          items: [
            {
              id: 3216576,
              title: '某行业协会发布最新季度行业运行监测简报。',
              content_text: '某行业协会发布最新季度行业运行监测简报。',
              uri: 'https://wallstreetcn.com/livenews/3216576',
              display_time: 1797475606, // reposted 7 minutes later on a-stock-channel
            },
          ],
        },
      }), { status: 200 });
    });

    const macroItems = await fetchGlobalMediaNews('macro', dualChannelFeeds);
    const aItems = await fetchGlobalMediaNews('a', dualChannelFeeds);

    expect(macroItems).toHaveLength(1);
    expect(macroItems[0].externalId).toBe('wscn:3216573');
    expect(aItems).toHaveLength(0);
  });

  it('wires global-media adapter into NewsService at priority 65 across all 5 markets', () => {
    const service = createNewsService();
    for (const market of ['us', 'hk', 'a', 'btc', 'macro'] as const) {
      const names = service.getMarketAdapters(market).map(a => a.getName());
      expect(names).toContain('global-media');
      expect(names.indexOf('bloomberg')).toBeLessThan(names.indexOf('global-media'));
    }
  });
});

describe('VIP Social Allowlist Hardening & Deduplication', () => {
  let fetchMock: jest.SpiedFunction<typeof fetch>;

  beforeEach(() => {
    resetVipSocialCacheForTests();
    fetchMock = jest.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('strips trailing publisher suffixes cleanly', () => {
    expect(stripPublisherSuffix('Trump threatens 60% tariff on China imports - Reuters')).toEqual({
      cleanTitle: 'Trump threatens 60% tariff on China imports',
      publisher: 'Reuters',
    });
    expect(stripPublisherSuffix('Fed holds interest rates steady — Financial Times')).toEqual({
      cleanTitle: 'Fed holds interest rates steady',
      publisher: 'Financial Times',
    });
  });

  it('rejects WETM, WHDH, News4JAX, local newspapers, Facebook, TradingView, Editorial, and Opinion', () => {
    const badItems = [
      {
        title: 'Trump announces new tariffs on China imports - WETM',
        url: 'https://news.google.com/rss/articles/wetm-1',
        publisherName: 'WETM',
        isGoogleNews: true,
      },
      {
        title: 'Fed signals rate cut in September - WHDH',
        url: 'https://news.google.com/rss/articles/whdh-1',
        publisherName: 'WHDH',
        isGoogleNews: true,
      },
      {
        title: 'Trump talks oil prices and tariffs - News4JAX',
        url: 'https://news.google.com/rss/articles/news4jax-1',
        publisherName: 'News4JAX',
        isGoogleNews: true,
      },
      {
        title: 'Tariff impact on local farmers - The Herald Journal',
        url: 'https://news.google.com/rss/articles/hj-1',
        publisherName: 'The Herald Journal',
        isGoogleNews: true,
      },
      {
        title: 'Inflation and Fed rates - The Press Democrat',
        url: 'https://news.google.com/rss/articles/pd-1',
        publisherName: 'The Press Democrat',
        isGoogleNews: true,
      },
      {
        title: 'Trump tariff speech - Boston Herald',
        url: 'https://news.google.com/rss/articles/bh-1',
        publisherName: 'Boston Herald',
        isGoogleNews: true,
      },
      {
        title: 'Trade war heats up - Scranton Times-Tribune',
        url: 'https://news.google.com/rss/articles/stt-1',
        publisherName: 'Scranton Times-Tribune',
        isGoogleNews: true,
      },
      {
        title: 'Trump posts on China tariff - Facebook',
        url: 'https://www.facebook.com/post/123',
        publisherName: 'Facebook',
        isGoogleNews: true,
      },
      {
        title: '我如何围绕 CPI、NFP 和 FOMC 交易黄金 by TGSignals - TradingView',
        url: 'https://www.tradingview.com/chart/XAUUSD/123',
        publisherName: 'TradingView',
        isGoogleNews: true,
      },
      {
        title: 'Editorial: Why Trump tariffs will raise CPI inflation - Reuters',
        url: 'https://news.google.com/rss/articles/ed-1',
        publisherName: 'Reuters',
        isGoogleNews: true,
      },
      {
        title: 'Opinion: Powell should cut interest rates now - Bloomberg',
        url: 'https://news.google.com/rss/articles/op-1',
        publisherName: 'Bloomberg',
        isGoogleNews: true,
      },
    ];

    for (const item of badItems) {
      expect(isReputableVipSource(item)).toBe(false);
    }
  });

  it('allows reputable outlets and deduplicates identical stories syndicated across multiple publishers', async () => {
    const xml = rssDoc(
      rssItem(
        'Trump threatens 60% tariff on China imports - Reuters',
        'https://news.google.com/rss/articles/reuters-1',
        { sourceName: 'Reuters', sourceUrl: 'https://www.reuters.com' },
      ),
      rssItem(
        'Trump threatens 60% tariff on China imports - CNBC',
        'https://news.google.com/rss/articles/cnbc-1',
        { sourceName: 'CNBC', sourceUrl: 'https://www.cnbc.com' },
      ),
      rssItem(
        'Trump threatens 60% tariff on China imports - Financial Times',
        'https://news.google.com/rss/articles/ft-1',
        { sourceName: 'Financial Times', sourceUrl: 'https://www.ft.com' },
      ),
      rssItem(
        'Trump threatens 60% tariff on China imports - WETM',
        'https://news.google.com/rss/articles/wetm-1',
        { sourceName: 'WETM', sourceUrl: 'https://www.mytwintiers.com' },
      ),
      rssItem(
        '我如何围绕 CPI、NFP 和 FOMC 交易黄金 by TGSignals - TradingView',
        'https://news.google.com/rss/articles/tv-1',
        { sourceName: 'TradingView', sourceUrl: 'https://www.tradingview.com' },
      ),
      rssItem(
        'Editorial: Trump tariff policy risks recession - Wall Street Journal',
        'https://news.google.com/rss/articles/wsj-op',
        { sourceName: 'Wall Street Journal', sourceUrl: 'https://www.wsj.com' },
      ),
    );

    fetchMock.mockResolvedValue(new Response(xml, { status: 200 }));

    const items = await fetchVipSocialNews([DEFAULT_VIP_ACCOUNTS[0]]);
    expect(items).toHaveLength(1);
    expect(items[0].title).toBe('[VIP·特朗普] Trump threatens 60% tariff on China imports');
  });
});

describe('Bloomberg Market Classification Fix', () => {
  let fetchMock: jest.SpiedFunction<typeof fetch>;

  beforeEach(() => {
    resetVipSocialCacheForTests();
    fetchMock = jest.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('classifies macro, us, hk, a, and btc Bloomberg headlines accurately without mis-tagging macro as btc/hk', () => {
    expect(
      classifyBloombergMarket('Ukraine Looks to Replace Likely Next Acting Central Bank Chief', '', 'economics'),
    ).toBe('macro');
    expect(
      classifyBloombergMarket('US Treasuries Slip on Data as Yield Curve Extends Steepening', '', 'markets'),
    ).toBe('macro');
    expect(
      classifyBloombergMarket('Bitcoin Climbs Above $105,000 as Institutional Flows Accelerate', '', 'markets'),
    ).toBe('btc');
    expect(
      classifyBloombergMarket('Tencent and Alibaba Lead Hang Seng Tech Rebound in Hong Kong', '', 'markets'),
    ).toBe('hk');
    expect(
      classifyBloombergMarket('CSI 300 Rises as Shanghai Composite Attracts Onshore Inflows', '', 'markets'),
    ).toBe('a');
    expect(
      classifyBloombergMarket('Apple and Nvidia Rally on AI Server Demand', '', 'technology'),
    ).toBe('us');
  });

  it('does not leak macro Bloomberg stories into btc or hk market fetches in NewsService', async () => {
    fetchMock.mockImplementation(async url => {
      if (String(url).includes('/economics/')) {
        return new Response(
          rssDoc(
            rssItem('Ukraine Looks to Replace Likely Next Acting Central Bank Chief', 'https://bloomberg.com/ukraine-cb'),
            rssItem('US Treasuries Slip on Data', 'https://bloomberg.com/us-treasuries'),
          ),
          { status: 200 },
        );
      }
      if (String(url).includes('/technology/')) {
        return new Response(
          rssDoc(rssItem('Nvidia unveils next-generation AI GPU', 'https://bloomberg.com/nvda-gpu')),
          { status: 200 },
        );
      }
      return new Response(
        rssDoc(
          rssItem('Bitcoin surges past $100,000', 'https://bloomberg.com/btc-100k'),
          rssItem('Tencent leads Hang Seng rebound', 'https://bloomberg.com/hk-tencent'),
        ),
        { status: 200 },
      );
    });

    const all = await fetchBloombergNews();
    const byUrl = Object.fromEntries(all.map(i => [i.url, i.market]));
    expect(byUrl['https://bloomberg.com/ukraine-cb']).toBe('macro');
    expect(byUrl['https://bloomberg.com/us-treasuries']).toBe('macro');
    expect(byUrl['https://bloomberg.com/btc-100k']).toBe('btc');
    expect(byUrl['https://bloomberg.com/hk-tencent']).toBe('hk');
    expect(byUrl['https://bloomberg.com/nvda-gpu']).toBe('us');

    // Verify NewsService cached Bloomberg adapter filters by classified market instead of overwriting market.
    const service = createNewsService();
    const btcAdapter = service.getMarketAdapters('btc').find(a => a.getName() === 'bloomberg')!;
    const hkAdapter = service.getMarketAdapters('hk').find(a => a.getName() === 'bloomberg')!;
    const macroAdapter = service.getMarketAdapters('macro').find(a => a.getName() === 'bloomberg')!;

    const [btcRes, hkRes, macroRes] = await Promise.all([
      btcAdapter.fetchNews({ market: 'btc' }),
      hkAdapter.fetchNews({ market: 'hk' }),
      macroAdapter.fetchNews({ market: 'macro' }),
    ]);

    expect(btcRes.items.map(i => i.url)).toEqual(['https://bloomberg.com/btc-100k']);
    expect(hkRes.items.map(i => i.url)).toEqual(['https://bloomberg.com/hk-tencent']);
    expect(macroRes.items.map(i => i.url)).toEqual(
      expect.arrayContaining(['https://bloomberg.com/ukraine-cb', 'https://bloomberg.com/us-treasuries']),
    );
    expect(btcRes.items.some(i => i.url === 'https://bloomberg.com/ukraine-cb')).toBe(false);
    expect(hkRes.items.some(i => i.url === 'https://bloomberg.com/us-treasuries')).toBe(false);
  });

  it('canonicalizes tracking and syndication query params across WSJ, FT, and WallstreetCN URLs', async () => {
    expect(
      canonicalizeNewsUrl('https://www.wsj.com/business/deals/aubay-1b?mod=rss_markets_main&utm_source=feed'),
    ).toBe('https://www.wsj.com/business/deals/aubay-1b');
    expect(
      canonicalizeNewsUrl('https://www.ft.com/content/37b6cf99-d475-418b-acdf-57400f3a30b0?syn-25a6b1a6=1'),
    ).toBe('https://www.ft.com/content/37b6cf99-d475-418b-acdf-57400f3a30b0');
    expect(
      canonicalizeNewsUrl('https://news.google.com/rss/search?q=fed+rates&oc=5'),
    ).toBe('https://news.google.com/rss/search?q=fed+rates');

    const testFeeds: GlobalMediaFeedConfig[] = [
      {
        id: 'wsj_markets_test',
        source: 'wsj',
        sourceTier: 'tier1',
        url: 'https://feeds.example.com/wsj-markets',
        format: 'rss',
        defaultMarket: 'us',
        limit: 10,
      },
      {
        id: 'wsj_business_test',
        source: 'wsj',
        sourceTier: 'tier1',
        url: 'https://feeds.example.com/wsj-business',
        format: 'rss',
        defaultMarket: 'us',
        limit: 10,
      },
      {
        id: 'ft_markets_test',
        source: 'ft',
        sourceTier: 'tier1',
        url: 'https://feeds.example.com/ft-markets',
        format: 'rss',
        defaultMarket: 'macro',
        limit: 10,
      },
    ];

    fetchMock.mockImplementation(async url => {
      const s = String(url);
      if (s.includes('wsj-markets')) {
        return new Response(
          rssDoc(rssItem('CGI Agrees to Buy Aubay in $1B Deal', 'https://www.wsj.com/business/deals/aubay?mod=rss_markets_main')),
          { status: 200 },
        );
      }
      if (s.includes('wsj-business')) {
        return new Response(
          rssDoc(rssItem('CGI Agrees to Buy Aubay in $1B Deal', 'https://www.wsj.com/business/deals/aubay?mod=pls_whats_news_us_business_f')),
          { status: 200 },
        );
      }
      return new Response(
        rssDoc(rssItem('Imperial Brands Rejects $28.8B Bid', 'https://www.ft.com/content/37b6cf99?syn-25a6b1a6=1')),
        { status: 200 },
      );
    });

    const items = await fetchGlobalMediaNews(undefined, testFeeds);
    expect(items).toHaveLength(2);
    const wsjItem = items.find(i => i.source === 'wsj');
    const ftItem = items.find(i => i.source === 'ft');
    expect(wsjItem?.externalId).toBe('https://www.wsj.com/business/deals/aubay');
    expect(wsjItem?.url).toBe('https://www.wsj.com/business/deals/aubay');
    expect(ftItem?.externalId).toBe('https://www.ft.com/content/37b6cf99');
    expect(ftItem?.url).toBe('https://www.ft.com/content/37b6cf99');

    const wscnItems = parseWallstreetCNLiveItems(
      {
        data: {
          items: [
            {
              id: 2001,
              title: '央行维持利率不变',
              uri: 'https://wallstreetcn.com/livenews/2001?utm_medium=rss&sref=share',
              display_time: 1797439000,
            },
          ],
        },
      },
      {
        id: 'wscn_test',
        source: 'wallstreetcn',
        sourceTier: 'tier1',
        url: 'https://api.example.com/wscn',
        format: 'wscn_json',
        defaultMarket: 'macro',
        limit: 10,
      },
    );
    expect(wscnItems[0]?.url).toBe('https://wallstreetcn.com/livenews/2001');
    expect(
      canonicalizeNewsUrl('https://finance.yahoo.com/news/fed-cut-123456.html?.tsrc=rss&guccounter=1&guce_referrer=abc'),
    ).toBe('https://finance.yahoo.com/news/fed-cut-123456.html');
  });

  it('deduplicates cross-adapter items by canonical URL and decorated headline in NewsService.fetchNews', async () => {
    const service = new NewsService({
      adapters: [
        {
          name: 'mcp-adapter',
          type: 'custom',
          markets: ['a'],
          priority: 50,
          enabled: true,
          config: {
            fetchFunction: async () => ({
              items: [
                {
                  source: 'eastmoney',
                  externalId: 'mcp-id-1',
                  title: 'BREAKING: 12月18日涨停复盘：57只股涨停 国光电器9天5板',
                  url: 'https://finance.eastmoney.com/a/202612183959010779.html?utm_source=mcp',
                  market: 'a',
                },
              ],
              source: 'mcp',
              fetchedAt: new Date(),
            }),
          },
        },
        {
          name: 'builtin-eastmoney',
          type: 'custom',
          markets: ['a'],
          priority: 100,
          enabled: true,
          config: {
            fetchFunction: async () => ({
              items: [
                {
                  source: 'eastmoney',
                  externalId: 'builtin-id-2',
                  title: '12月18日涨停复盘：57只股涨停 国光电器9天5板',
                  url: 'https://finance.eastmoney.com/a/202612183959010779.html',
                  market: 'a',
                  symbols: ['002045'],
                },
              ],
              source: 'eastmoney',
              fetchedAt: new Date(),
            }),
          },
        },
      ],
    });

    const result = await service.fetchNews({ market: 'a' });
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({
      externalId: 'mcp-id-1',
      url: 'https://finance.eastmoney.com/a/202612183959010779.html',
    });
  });

  it('extracts bracketed lead headlines from WallstreetCN untitled flashes and deduplicates against titled siblings', async () => {
    const wscnFeed: GlobalMediaFeedConfig = {
      id: 'wscn_test',
      source: 'wallstreetcn',
      sourceTier: 'tier1',
      url: 'https://feeds.example.com/wscn-bracketed',
      format: 'wscn_json',
      defaultMarket: 'macro',
      limit: 10,
    };

    const payload = {
      data: {
        items: [
          {
            id: 3221182,
            title: '',
            content_text:
              '【工业和信息化部：将建立保持制造业合理比重投入机制】从今天（12月26日）在北京举行的全国工业和信息化工作会议上了解到，2027年将加快发展新一代智能制造。',
            uri: 'https://wallstreetcn.com/livenews/3221182',
            display_time: 1798264948,
          },
          {
            id: 3221183,
            title: '工业和信息化部：将建立保持制造业合理比重投入机制',
            content_text: '工业和信息化部：将建立保持制造业合理比重投入机制',
            uri: 'https://wallstreetcn.com/livenews/3221183',
            display_time: 1798264957,
          },
          {
            id: 3221184,
            title: '',
            content_text: '【快讯】央行今日开展1000亿元逆回购操作。',
            uri: 'https://wallstreetcn.com/livenews/3221184',
            display_time: 1798264960,
          },
        ],
      },
    };

    const parsed = parseWallstreetCNLiveItems(payload, wscnFeed);
    expect(parsed).toHaveLength(3);
    expect(parsed[0]).toMatchObject({
      externalId: 'wscn:3221182',
      title: '工业和信息化部：将建立保持制造业合理比重投入机制',
      content: expect.stringContaining('从今天（12月26日）在北京举行的全国工业和信息化工作会议上了解到'),
    });
    expect(parsed[1]?.title).toBe('工业和信息化部：将建立保持制造业合理比重投入机制');
    // Short boilerplate prefix tags like 【快讯】 must not become the headline
    expect(parsed[2]?.title).toBe('【快讯】央行今日开展1000亿元逆回购操作。');

    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(payload), { status: 200 }));
    const deduped = await fetchGlobalMediaNews(undefined, [wscnFeed]);
    expect(deduped).toHaveLength(2);
    expect(deduped.map(item => item.externalId)).toEqual(['wscn:3221184', 'wscn:3221182']);
  });

  it('drops bare numeric fragments and untitled chart captions from WallstreetCN Live while keeping valid flashes', () => {
    const feed: GlobalMediaFeedConfig = {
      id: 'wscn_test',
      source: 'wallstreetcn',
      sourceTier: 'tier1',
      url: 'https://api.example.com/wscn',
      format: 'wscn_json',
      defaultMarket: 'macro',
      limit: 10,
    };

    const items = parseWallstreetCNLiveItems(
      {
        data: {
          items: [
            { id: 3218148, title: '', content_text: '韩国 83.5%。', display_time: 1797439000 },
            { id: 3218149, title: '', content_text: '中国即将发行或正在发行的地方政府债', display_time: 1797439000 },
            { id: 3218147, title: '', content_text: '韩国12月进口20天同比 27.8%，前值 39.4%。', display_time: 1797439000 },
            { id: 3218144, title: '', content_text: '石四药集团：阿奇霉素通过欧盟CEP认证。', display_time: 1797439000 },
          ],
        },
      },
      feed,
    );

    expect(items.map(i => i.externalId)).toEqual(['wscn:3218147', 'wscn:3218144']);
  });

  it('drops Reuters quote-page stubs and bare company stubs from Google News RSS', () => {
    const reutersFeed: GlobalMediaFeedConfig = {
      id: 'reuters_test',
      source: 'reuters',
      sourceTier: 'tier1',
      url: 'https://news.google.com/rss/search?q=site:reuters.com',
      format: 'rss',
      defaultMarket: 'us',
      limit: 10,
      stripPublisherSuffix: /\s+[-–—]\s+Reuters\s*$/i,
    };

    const xml = rssDoc(
      rssItem('BNP Paribas SA (BNPP.PA) | Stock Price & Latest News - Reuters', 'https://news.google.com/rss/articles/bnpp', {
        description: 'BNP Paribas SA (BNPP.PA) | Stock Price & Latest News Reuters',
      }),
      rssItem('Allianz SE (ALVG.DE) | Stock Price & Latest News - Reuters', 'https://news.google.com/rss/articles/alvg', {
        description: 'Allianz SE (ALVG.DE) | Stock Price & Latest News Reuters',
      }),
      rssItem('Wuxi Biologics Cayman Inc - Reuters', 'https://news.google.com/rss/articles/wuxi', {
        description: 'Wuxi Biologics Cayman Inc Reuters',
      }),
      rssItem('Fed holds rates steady as inflation cools - Reuters', 'https://news.google.com/rss/articles/fed-hold'),
    );

    const items = parseGlobalMediaRssItems(xml, reutersFeed);
    expect(items).toHaveLength(1);
    expect(items[0].title).toBe('Fed holds rates steady as inflation cools');
  });

  it('drops bare exchange-suffixed ticker stubs, quote pages, and Google News topic stubs from RSS', () => {
    const reutersGoogleFeed: GlobalMediaFeedConfig = {
      id: 'reuters_markets_test',
      source: 'reuters',
      sourceTier: 'tier1',
      url: 'https://news.google.com/rss/search?q=site:reuters.com',
      format: 'rss',
      defaultMarket: 'macro',
      limit: 10,
      stripPublisherSuffix: /\s+[-–—]\s+Reuters\s*$/i,
    };

    const xml = rssDoc(
      rssItem('BKBG.D - Reuters', 'https://news.google.com/rss/articles/bkbg', {
        description: 'BKBG.D &nbsp;&nbsp; Reuters',
      }),
      rssItem('JPMm.BA - Reuters', 'https://news.google.com/rss/articles/jpmm', {
        description: 'JPMm.BA &nbsp;&nbsp; Reuters',
      }),
      rssItem('SKCSyF - Reuters', 'https://news.google.com/rss/articles/skcs', {
        description: 'SKCSy.F &nbsp;&nbsp; Reuters',
      }),
      rssItem('Bank Pan Indonesia Tbk PT (PNBN.F) | Stock Price & Latest News - Reuters', 'https://news.google.com/rss/articles/pnbn', {
        description: 'Bank Pan Indonesia Tbk PT (PNBN.F) | Stock Price & Latest News &nbsp;&nbsp; Reuters',
      }),
      rssItem('Latest from CNBC - CNBC', 'https://news.google.com/rss/articles/cnbc-latest', {
        description: 'Latest from CNBC &nbsp;&nbsp; CNBC',
      }),
      rssItem('Medicaid - CNBC', 'https://news.google.com/rss/articles/medicaid', {
        description: 'Medicaid &nbsp;&nbsp; CNBC',
      }),
      rssItem('Fed holds rates steady as inflation cools - Reuters', 'https://news.google.com/rss/articles/fed-hold', {
        description: 'Fed holds rates steady as inflation cools &nbsp;&nbsp; Reuters',
      }),
    );

    const items = parseGlobalMediaRssItems(xml, reutersGoogleFeed);
    expect(items).toHaveLength(1);
    expect(items[0].title).toBe('Fed holds rates steady as inflation cools');
  });
});
