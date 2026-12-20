import { logger } from '../src/utils/logger';
import { extractMentionedMonitoredSymbols } from '../src/services/news/utils/symbol-attribution';
import { fetchUSStockNews, resetUSStockNewsStateForTests } from '../src/services/news/sources/us-stock';
import { fetchHKStockNews, resetHKStockNewsCacheForTests } from '../src/services/news/sources/hk-stock';

jest.mock('../src/config', () => ({
  config: {
    ALPHA_VANTAGE_API_KEY: undefined,
    NEWS_SYMBOLS_US: ['AAPL', 'GOOGL', 'MSFT', 'NVDA', 'AMZN', 'META', 'SPY', 'QQQ'],
    NEWS_SYMBOLS_HK: ['0700.HK', '9988.HK', '3690.HK'],
  },
}));

jest.mock('../src/utils/logger', () => ({
  logger: {
    info: jest.fn(),
    debug: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

const makeRss = (...entries: Array<{ title: string; link: string; description?: string; pubDate?: string }>) =>
  `<rss version="2.0"><channel>${entries.map(item => `
    <item>
      <title><![CDATA[${item.title}]]></title>
      <link>${item.link}</link>
      <description><![CDATA[${item.description ?? ''}]]></description>
      <pubDate>${item.pubDate ?? 'Sun, 20 Dec 2026 20:00:00 GMT'}</pubDate>
    </item>
  `).join('')}</channel></rss>`;

describe('extractMentionedMonitoredSymbols', () => {
  const usMonitored = ['AAPL', 'GOOGL', 'MSFT', 'TSLA', 'NVDA', 'AMZN', 'META', 'SPY', 'QQQ', 'T'];
  const hkMonitored = ['0700.HK', '9988.HK', '3690.HK', '1024.HK'];

  it('does not attribute unrelated Yahoo RSS articles to the query symbol', () => {
    expect(extractMentionedMonitoredSymbols(
      "Wall Street's Shadow Banks Are Quietly Paying Up to 11% in Dividends",
      'The Federal Reserve just raised interest rates, creating a backdrop for nonbank lenders.',
      usMonitored,
      'us',
    )).toEqual([]);

    expect(extractMentionedMonitoredSymbols(
      "Berkshire Hathaway's Delta Air Lines Stake Now Tops 10%",
      'The company said it bought 3.8 million more shares of the carrier last week.',
      usMonitored,
      'us',
    )).toEqual([]);

    expect(extractMentionedMonitoredSymbols(
      'Close to a Trillion Dollars of AI Debt Is Coming. Oracle and CoreWeave Will Pay Up.',
      'Kevin Simpson expects close to $1 trillion of AI-related debt to hit the market.',
      usMonitored,
      'us',
    )).toEqual([]);
  });

  it('attributes single and multiple US symbols accurately and avoids common false positives', () => {
    expect(extractMentionedMonitoredSymbols(
      'Amazon and Google now own about $575 billion of Anthropic stock',
      '<p>Both cloud giants hold stakes.</p>',
      usMonitored,
      'us',
    )).toEqual(['GOOGL', 'AMZN']);

    expect(extractMentionedMonitoredSymbols(
      'Metadata tools surge in enterprise adoption; apple pie sales rise',
      'AT&T (NYSE: T) also reported steady wireless growth.',
      usMonitored,
      'us',
    )).toEqual(['T']);

    expect(extractMentionedMonitoredSymbols(
      'Meta Platforms expands AI datacenter spend while Nvidia ships new GPUs',
      undefined,
      usMonitored,
      'us',
    )).toEqual(['NVDA', 'META']);
  });

  it('attributes HK monitored symbols from codes and Chinese/English names without false tags', () => {
    expect(extractMentionedMonitoredSymbols(
      '傳阿里(09988.HK)、字節及騰訊(00700.HK)尋求縮減南韓晶片訂單',
      'Alibaba and Tencent are renegotiating supply agreements.',
      hkMonitored,
      'hk',
    )).toEqual(['0700', '9988']);

    expect(extractMentionedMonitoredSymbols(
      '《港股》恒指高開170點 快手(01024.HK)低開近2%',
      '隔晚美股走勢強勁，活躍科網股方面快手(01024.HK)低開。',
      hkMonitored,
      'hk',
    )).toEqual(['1024']);

    expect(extractMentionedMonitoredSymbols(
      '《港股》大市成交回升 醫藥及內銀股領漲',
      '恒生指數高開，中資金融股普遍向好。',
      hkMonitored,
      'hk',
    )).toEqual([]);
  });
});

describe('Yahoo Finance RSS symbol attribution in US and HK fetchers', () => {
  let fetchMock: jest.SpiedFunction<typeof fetch>;

  beforeEach(() => {
    jest.useFakeTimers({ now: new Date('2026-12-20T21:00:00Z') });
    resetUSStockNewsStateForTests();
    resetHKStockNewsCacheForTests();
    fetchMock = jest.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  it('strips unrelated feed symbols, captures multi-symbol mentions, and sorts US Yahoo items by recency', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('s=NVDA')) {
        const items = Array.from({ length: 20 }, (_, i) => ({
          title: i === 0
            ? "Wall Street's Shadow Banks Are Quietly Paying Up to 11% in Dividends"
            : `Nvidia supplier update #${i}`,
          link: `https://finance.yahoo.com/news/nvda-feed-${i}`,
          description: i === 0 ? 'Nonbank lenders benefit from higher rates.' : 'Nvidia GPU demand stays firm.',
          pubDate: 'Sun, 20 Dec 2026 18:00:00 GMT',
        }));
        return new Response(makeRss(...items), { status: 200 });
      }
      if (url.includes('s=AMZN')) {
        return new Response(makeRss({
          title: 'Amazon and Google expand AI cloud partnership',
          link: 'https://finance.yahoo.com/news/amzn-googl?.tsrc=rss',
          description: 'Amazon and Alphabet announced joint infrastructure plans.',
          pubDate: 'Sun, 20 Dec 2026 20:30:00 GMT',
        }), { status: 200 });
      }
      if (url.includes('s=GOOGL')) {
        return new Response(makeRss({
          title: 'Amazon and Google expand AI cloud partnership',
          link: 'https://finance.yahoo.com/news/amzn-googl',
          description: 'Amazon and Alphabet announced joint infrastructure plans.',
          pubDate: 'Sun, 20 Dec 2026 20:30:00 GMT',
        }), { status: 200 });
      }
      return new Response(makeRss(), { status: 200 });
    });

    const items = await fetchUSStockNews();
    expect(items).toHaveLength(20);
    // Freshest item from AMZN/GOOGL is preserved at index 0 with both symbols attributed.
    expect(items[0].title).toBe('Amazon and Google expand AI cloud partnership');
    expect(items[0].symbols).toEqual(['GOOGL', 'AMZN']);

    // Unrelated shadow-bank article returned in NVDA feed is NOT falsely tagged with NVDA.
    const shadowBank = items.find(i => i.title?.includes('Shadow Banks'));
    expect(shadowBank).toBeDefined();
    expect(shadowBank?.symbols).toEqual([]);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('attributes HK Yahoo RSS items only to actually mentioned monitored symbols', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('3690.HK')) {
        return new Response(makeRss({
          title: '《港股》恒指高開170點 晶片股反彈',
          link: 'https://hk.finance.yahoo.com/news/hk-wrap-1',
          description: '中資金融股向好，科技板塊個別發展。',
          pubDate: 'Sun, 20 Dec 2026 20:15:00 GMT',
        }), { status: 200 });
      }
      if (url.includes('0700.HK')) {
        return new Response(makeRss({
          title: '傳阿里(09988.HK)及騰訊(00700.HK)調整採購協議',
          link: 'https://hk.finance.yahoo.com/news/ali-tencent-1',
          description: '騰訊與阿里巴巴正磋商晶片合約。',
          pubDate: 'Sun, 20 Dec 2026 20:45:00 GMT',
        }), { status: 200 });
      }
      return new Response(makeRss(), { status: 200 });
    });

    const items = await fetchHKStockNews();
    expect(items).toHaveLength(2);
    expect(items[0].title).toContain('阿里');
    expect(items[0].symbols).toEqual(['0700', '9988']);
    expect(items[1].title).toContain('恒指高開');
    expect(items[1].symbols).toEqual([]);
  });
});
