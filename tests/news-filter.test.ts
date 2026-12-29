import { DateTime } from 'luxon';
import { redisClient } from '../src/db/redis';
import { markAsProcessed, preFilter, RawNewsItem } from '../src/services/news/filter';
import { getMarketSession, getPreMarketWarning, isMarketOpen } from '../src/utils/market-hours';
import { parseRSSItems, sanitizeRssContent, stripHtmlToText } from '../src/services/news/utils/rss';
import { newsService } from '../src/services/news/adapters/service';
import {
  fetchUSStockNewsRaw, fetchHKStockNewsRaw, fetchAStockNewsRaw, fetchMacroNewsRaw,
} from '../src/services/scheduler/news-fetcher';

jest.mock('../src/db/redis', () => ({
  redisClient: { get: jest.fn(), setEx: jest.fn() },
}));
jest.mock('../src/config', () => ({
  config: { AI_DAILY_CALL_LIMIT: 10, NEWS_SYMBOLS_US: ['AAPL'], NEWS_SYMBOLS_HK: ['0700.HK'] },
}));
jest.mock('../src/utils/logger', () => ({
  logger: { info: jest.fn(), debug: jest.fn(), error: jest.fn() },
}));
jest.mock('../src/services/news/adapters/service', () => ({
  newsService: { fetchNews: jest.fn() },
}));
jest.mock('../src/db/queries', () => ({ createNewsItem: jest.fn() }));
jest.mock('../src/queues/news-queue', () => ({ enqueueNewsItem: jest.fn() }));

const entries = new Map<string, string>();

beforeEach(() => {
  jest.clearAllMocks();
  entries.clear();
  jest.mocked(redisClient.get).mockImplementation(async (...args: unknown[]) => entries.get(String(args[0])) ?? null);
  jest.mocked(redisClient.setEx).mockImplementation(async (...args: unknown[]) => {
    entries.set(String(args[0]), String(args[2]));
    return 'OK';
  });
});

describe('news filtering', () => {
  const item: RawNewsItem = { market: 'us', symbol: '', source: 'wire', title: 'First report' };

  it('allows unrelated untagged news even if a legacy empty-symbol cooldown exists', async () => {
    entries.set('news:recent::us', '1');
    expect(await preFilter(item)).toEqual({ pass: true });
    await markAsProcessed(item);
    expect(await preFilter({ ...item, title: 'Second report', symbol: '  ' })).toEqual({ pass: true });
    expect(jest.mocked(redisClient.setEx).mock.calls.every(([key]) => !String(key).startsWith('news:recent:'))).toBe(true);
  });

  it.each([
    { externalId: 'story-1' },
    { url: 'https://example.com/story-1' },
    { title: 'Title-only report' },
  ])('deduplicates items using %j', async identity => {
    const news = { ...item, ...identity };
    await markAsProcessed(news);
    expect(await preFilter(news)).toEqual({ pass: false, reason: 'duplicate_item' });
    expect(redisClient.setEx).toHaveBeenCalledWith(expect.stringMatching(/^news:item:us:[a-f0-9]{64}$/), 86400, '1');
  });

  it('normalizes whitespace and case in title hashes', async () => {
    await markAsProcessed({ ...item, title: '  Jobs   Report  ' });
    expect((await preFilter({ ...item, title: 'jobs report' })).reason).toBe('duplicate_item');
  });

  it('scopes external IDs to their source', async () => {
    await markAsProcessed({ ...item, externalId: '1' });
    expect(await preFilter({ ...item, source: 'other-wire', externalId: '1' })).toEqual({ pass: true });
  });

  it('retains nonempty-symbol cooldowns and the legacy marking signature', async () => {
    await markAsProcessed('AAPL', 'us');
    expect((await preFilter({ ...item, symbol: 'AAPL' })).reason).toBe('duplicate_within_1h');
    expect(await preFilter({ ...item, symbol: 'MSFT' })).toEqual({ pass: true });
    await markAsProcessed('', 'hk');
    expect(entries.has('news:recent::hk')).toBe(false);
  });

  it('retains anomaly, BTC and daily AI limits', async () => {
    expect((await preFilter({ ...item, triggerType: 'anomaly', changePercent: 2 })).reason).toBe('change_below_threshold');
    const hourBlock = Math.floor(new Date().getHours() / 4);
    entries.set(`btc:signal:count:${new Date().toISOString().split('T')[0]}-${hourBlock}`, '1');
    expect((await preFilter({ ...item, market: 'btc' })).reason).toBe('btc_rate_limit');
    entries.set(`ai:daily:calls:${new Date().toISOString().split('T')[0]}`, '10');
    expect((await preFilter(item)).reason).toBe('daily_call_limit_reached');
  });

  it('rejects non-financial disaster casualties and entertainment features in preFilter', async () => {
    expect(await preFilter({
      market: 'us',
      source: 'reuters',
      title: '印度克什米尔大雪过后发生雪崩、落石造成七人死亡',
      content: 'Avalanche, falling boulder kill seven in Indian Kashmir after heavy snowfall',
    })).toEqual({ pass: false, reason: 'non_financial_incident' });
    expect(await preFilter({
      market: 'macro',
      source: 'scmp',
      title: 'AI能否颠覆真人秀？中国引领潮流，微剧吸引全球观众',
      content: 'Can AI topple live-action? China leads trend as microdramas captivate global audiences',
    })).toEqual({ pass: false, reason: 'entertainment_feature' });
  });

  it('rejects non-financial weather, routine diplomacy, video promos, and section stubs in preFilter', async () => {
    expect(await preFilter({
      market: 'macro',
      source: 'reuters',
      title: "Tropical cyclone brewing off Australia's Queensland state",
    })).toEqual({ pass: false, reason: 'non_financial_weather' });
    expect(await preFilter({
      market: 'macro',
      source: 'reuters',
      title: 'Switzerland says OSCE agrees four-year plan for future chairs',
    })).toEqual({ pass: false, reason: 'non_financial_diplomacy' });
    expect(await preFilter({
      market: 'us',
      source: 'yahoo_finance_us',
      title: 'America got left behind on EV tech',
      url: 'https://thehustle.videonest.co/videos/1786838/america-got-left-behind-on-ev-tech-EUo7UiIXHr',
    })).toEqual({ pass: false, reason: 'profile_or_show' });
    expect(await preFilter({
      market: 'us',
      source: 'cnbc',
      title: '最新消息',
      content: 'Latest News &nbsp;&nbsp; CNBC',
    })).toEqual({ pass: false, reason: 'section_or_topic_stub' });
  });

  it.each([
    ['stock_analysis_stub', { title: 'MTB_pl Stock Analysis: Prediction, Earnings, Dividend', source: 'reuters' }],
    ['non_financial_incident', { title: 'Three children, one adult killed in Florida mass stabbing', source: 'reuters' }],
    ['profile_or_show', { title: 'The Job Interview TV Show: Watch Full Episodes and Latest Clips', source: 'cnbc' }],
  ])('rejects %s in preFilter before AI enqueue', async (expectedReason, extra) => {
    expect(await preFilter({ ...item, ...extra })).toEqual({ pass: false, reason: expectedReason });
  });

  it.each([
    {
      title: '我国海洋垃圾污染态势得到有效遏制，重点海湾清洁程度稳中向好',
      source: 'wallstreetcn',
      market: 'a',
      reason: 'non_financial_ecology',
    },
    {
      title: '随着富裕买家的涌入，豪华综合体充分利用了上海的历史和遗产',
      source: 'scmp',
      market: 'macro',
      reason: 'lifestyle_or_feature',
    },
    {
      title: 'See How China’s Navy Is Advancing in the Pacific',
      source: 'wsj',
      market: 'macro',
      reason: 'commentary_or_explainer',
    },
  ])('rejects hard non-financial noise in preFilter ($reason)', async ({ reason, ...news }) => {
    expect(await preFilter(news)).toEqual({ pass: false, reason });
  });

  it('rejects weekly wraps, op-ed tags, and retail stock-picker listicles in preFilter', async () => {
    expect(await preFilter({
      market: 'a',
      source: 'eastmoney',
      title: '美国的出口管制，中国的突破阶梯 | 人民锐评',
    })).toEqual({ pass: false, reason: 'commentary_or_explainer' });

    expect(await preFilter({
      market: 'us',
      source: 'yahoo_finance_us',
      title: '新的人工智能芯片出口管制后，散户投资者正在关注3只国防股',
    })).toEqual({ pass: false, reason: 'retail_stock_listicle' });

    expect(await preFilter({
      market: 'btc',
      source: 'wallstreetcn',
      title: '本周，标普累涨1.7%，道指涨1.8%，纳斯达克100指数涨0.6%。美股费城半导体指数累跌4.3%',
    })).toEqual({ pass: false, reason: 'routine_market_wrap' });
  });
});

describe('news fetcher', () => {
  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-05T05:00:00Z'));
  });
  afterEach(() => jest.useRealTimers());

  it.each([
    ['us', fetchUSStockNewsRaw], ['hk', fetchHKStockNewsRaw], ['a', fetchAStockNewsRaw],
  ] as const)('fetches %s news while closed and filters item duplicates without blocking untagged news', async (market, fetchNews) => {
    expect(getMarketSession(market)).toBe('closed');
    const first = { market, title: 'First', externalId: 'one', source: 'wire', symbols: [] };
    const second = { ...first, title: 'Second', externalId: 'two' };
    jest.mocked(newsService.fetchNews).mockResolvedValue({ items: [first, second, first], fetchedAt: new Date(), source: 'test' });
    expect(await fetchNews()).toEqual([first, second]);
    expect(await fetchNews()).toEqual([]);
  });

  it('deduplicates macro news without cooling down topic tags', async () => {
    const first = { market: 'macro' as const, title: 'Fed report', symbols: ['USD'] };
    const second = { ...first, title: 'Inflation report' };
    jest.mocked(newsService.fetchNews).mockResolvedValue({ items: [first, second, first], fetchedAt: new Date(), source: 'test' });
    expect(await fetchMacroNewsRaw()).toEqual([first, second]);
  });
});

describe('market sessions', () => {
  it.each([
    ['us', '2026-01-05T14:29:00Z', 'pre_market'],
    ['us', '2026-01-05T14:30:00Z', 'regular'],
    ['us', '2026-07-06T13:30:00Z', 'regular'],
    ['us', '2026-03-06T14:30:00Z', 'regular'],
    ['us', '2026-03-09T13:30:00Z', 'regular'],
    ['us', '2026-01-05T21:00:00Z', 'post_market'],
    ['us', '2026-07-06T20:00:00Z', 'post_market'],
    ['us', '2026-01-06T01:00:00Z', 'closed'],
    ['us', '2026-01-10T15:00:00Z', 'closed'],
    ['hk', '2026-01-05T01:15:00Z', 'pre_market'],
    ['hk', '2026-01-05T01:30:00Z', 'regular'],
    ['hk', '2026-01-05T04:00:00Z', 'closed'],
    ['hk', '2026-01-05T05:00:00Z', 'regular'],
    ['hk', '2026-01-05T08:00:00Z', 'closed'],
    ['a', '2026-01-05T01:30:00Z', 'regular'],
    ['a', '2026-01-05T03:30:00Z', 'closed'],
    ['a', '2026-01-05T05:00:00Z', 'regular'],
    ['a', '2026-01-05T07:00:00Z', 'closed'],
    ['a', '2026-01-10T02:00:00Z', 'closed'],
    ['btc', '2026-01-10T02:00:00Z', 'regular'],
    ['macro', '2026-01-10T02:00:00Z', 'regular'],
  ] as const)('%s at %s is %s', (market, timestamp, session) => {
    expect(getMarketSession(market, DateTime.fromISO(timestamp))).toBe(session);
  });

  it('keeps existing market helpers aligned with exchange time', () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-07-06T13:15:00Z'));
    try {
      expect(getPreMarketWarning('us')).toContain('美股');
      expect(isMarketOpen('us')).toBe(false);
      jest.setSystemTime(new Date('2026-07-06T13:30:00Z'));
      expect(isMarketOpen('us')).toBe(true);
      expect(getPreMarketWarning('us')).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('shared RSS parser', () => {
  it('handles CDATA, entities, item attributes, guid fallback and invalid dates', () => {
    const [item] = parseRSSItems(`<rss><channel><item id="1">
      <title><![CDATA[Markets &amp; jobs &#x1F4C8;]]></title>
      <guid>https://example.com/?a=1&amp;b=2</guid>
      <description><![CDATA[<p>Details</p>]]></description><pubDate>invalid</pubDate>
    </item></channel></rss>`);
    expect(item.title).toBe('Markets & jobs 📈');
    expect(item.link).toBe('https://example.com/?a=1&b=2');
    expect(item.description).toBe('<p>Details</p>');
    expect(Number.isNaN(item.publishedAt.getTime())).toBe(false);
  });

  it('skips incomplete entries and respects limits and the linkless CoinDesk fallback', () => {
    const xml = '<item><title>No link</title></item><item><link>x</link></item>' +
      '<item><title>Valid</title><link>https://example.com</link><pubDate>Mon, 05 Jan 2026 10:00:00 GMT</pubDate></item>';
    expect(parseRSSItems(xml)).toHaveLength(1);
    expect(parseRSSItems(xml)[0].publishedAt.toISOString()).toBe('2026-01-05T10:00:00.000Z');
    expect(parseRSSItems(xml, 1, false)[0].title).toBe('No link');
    expect(parseRSSItems(xml, 0)).toEqual([]);
  });

  it('strips HTML tags and double-encoded entities while dropping redundant Google News stubs', () => {
    const cointelegraphHtml = '<p style="float:right; margin:0 0 10px 15px; width:240px;"><img src="https://example.com/img.jpg" alt="cover"></p><p>AIP-137 proposes quantum-safe signatures &amp;amp; keys.</p>';
    expect(sanitizeRssContent(cointelegraphHtml, 'Aptos approves post-quantum signatures')).toBe(
      'AIP-137 proposes quantum-safe signatures & keys.',
    );

    const googleDoubleEncoded = '&lt;a href=&quot;https://news.google.com/rss/articles/CBMi123&quot; target=&quot;_blank&quot;&gt;Anthropic joins Nasdaq-100&lt;/a&gt;&amp;nbsp;&amp;nbsp;&lt;font color=&quot;#6f6f6f&quot;&gt;CNBC&lt;/font&gt;';
    expect(stripHtmlToText(googleDoubleEncoded)).toBe('Anthropic joins Nasdaq-100 CNBC');
    expect(sanitizeRssContent(googleDoubleEncoded, 'Anthropic joins Nasdaq-100')).toBeUndefined();
    expect(sanitizeRssContent(googleDoubleEncoded, 'Anthropic joins Nasdaq-100 - CNBC')).toBeUndefined();

    const googleMultiStory = '<ol><li><a href="https://news.google.com/rss/articles/CBMi1">Fed holds rates</a>&nbsp;&nbsp;<font>Reuters</font></li><li><a href="https://news.google.com/rss/articles/CBMi2">Dollar falls after CPI</a>&nbsp;&nbsp;<font>Bloomberg</font></li></ol>';
    expect(sanitizeRssContent(googleMultiStory, 'Fed holds rates')).toBe(
      'Fed holds rates Reuters Dollar falls after CPI Bloomberg',
    );
  });
});
