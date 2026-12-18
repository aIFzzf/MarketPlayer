import { NewsService } from '../src/services/news/adapters/service';
import { NewsResult } from '../src/services/news/adapters/base';

jest.mock('../src/utils/logger', () => ({
  logger: {
    info: jest.fn(),
    debug: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

describe('NewsService cross-adapter URL canonicalization and headline deduplication', () => {
  const customAdapter = (name: string, priority: number, items: NewsResult['items']) => ({
    name,
    type: 'custom' as const,
    markets: ['us', 'macro'],
    priority,
    enabled: true,
    config: {
      name,
      fetchFunction: async (): Promise<NewsResult> => ({
        source: name,
        items,
        fetchedAt: new Date('2026-12-18T06:00:00Z'),
      }),
    },
  });

  it('deduplicates across adapters when URLs carry tracking, syndication, or Yahoo RSS query params', async () => {
    const service = new NewsService({
      adapters: [
        customAdapter('mcp', 50, [
          {
            source: 'ft',
            externalId: 'https://www.ft.com/content/4f040c0a-2a59-4518-9dad-fa556d015471?syn-25a6b1a6=1',
            url: 'https://www.ft.com/content/4f040c0a-2a59-4518-9dad-fa556d015471?syn-25a6b1a6=1',
            title: 'FT headline variant A',
          },
          {
            source: 'seekingalpha',
            externalId: 'https://seekingalpha.com/news/4684200-deal?utm_source=feed_news_all&utm_medium=referral&feed_item_type=news',
            url: 'https://seekingalpha.com/news/4684200-deal?utm_source=feed_news_all&utm_medium=referral&feed_item_type=news',
            title: 'SA headline variant A',
          },
          {
            source: 'yahoo_finance_us',
            externalId: 'https://finance.yahoo.com/news/sample.html?.tsrc=rss&guccounter=1',
            url: 'https://finance.yahoo.com/news/sample.html?.tsrc=rss&guccounter=1',
            title: 'Yahoo headline variant A',
          },
        ]),
        customAdapter('global-media', 65, [
          {
            source: 'ft',
            externalId: 'https://www.ft.com/content/4f040c0a-2a59-4518-9dad-fa556d015471',
            url: 'https://www.ft.com/content/4f040c0a-2a59-4518-9dad-fa556d015471',
            title: 'FT headline variant B',
          },
          {
            source: 'seekingalpha',
            externalId: 'https://seekingalpha.com/news/4684200-deal?feed_item_type=news',
            url: 'https://seekingalpha.com/news/4684200-deal?feed_item_type=news',
            title: 'SA headline variant B',
          },
          {
            source: 'yahoo',
            externalId: 'https://finance.yahoo.com/news/sample.html',
            url: 'https://finance.yahoo.com/news/sample.html',
            title: 'Yahoo headline variant B',
          },
          {
            source: 'reuters',
            externalId: 'https://news.google.com/rss/articles/CBMi123?oc=5',
            url: 'https://news.google.com/rss/articles/CBMi123?oc=5',
            title: 'BOJ raises rate',
          },
        ]),
      ],
    });

    const result = await service.fetchNews({ market: 'macro' });
    expect(result.items).toHaveLength(4);
    expect(result.items.map(i => i.url)).toEqual([
      'https://www.ft.com/content/4f040c0a-2a59-4518-9dad-fa556d015471',
      'https://seekingalpha.com/news/4684200-deal?feed_item_type=news',
      'https://finance.yahoo.com/news/sample.html',
      'https://news.google.com/rss/articles/CBMi123',
    ]);
    expect(result.items.map(i => i.externalId)).toEqual(result.items.map(i => i.url));
  });

  it('deduplicates bilingual publisher tails and headline decorations while preserving opaque IDs', async () => {
    const service = new NewsService({
      adapters: [
        customAdapter('primary', 50, [
          {
            source: 'reuters',
            externalId: 'reuters:1',
            url: 'https://news.google.com/rss/articles/r1',
            title: 'BREAKING: 英国央行暂停加息，欧洲央行加息',
          },
          {
            source: 'bloomberg',
            externalId: 'bb:1',
            url: 'https://bloomberg.com/oil-falls',
            title: 'Oil falls',
          },
        ]),
        customAdapter('secondary', 90, [
          {
            source: 'google_news_macro',
            externalId: 'gnews:1',
            url: 'https://news.google.com/rss/articles/g1',
            title: '英国央行暂停加息，欧洲央行加息 - 迈阿密先驱报',
          },
          {
            source: 'google_news',
            externalId: 'gnews:2',
            url: 'https://news.google.com/rss/articles/g2',
            title: 'Oil falls - Bloomberg.com',
          },
          {
            source: 'wallstreetcn',
            externalId: 'wscn:3217292?kept=1',
            url: 'https://wallstreetcn.com/livenews/3217292',
            title: '沪深两市成交额突破1万亿元',
          },
        ]),
      ],
    });

    const result = await service.fetchNews({ market: 'macro' });
    expect(result.items).toHaveLength(3);
    expect(result.items.map(i => i.externalId)).toEqual([
      'reuters:1',
      'bb:1',
      'wscn:3217292?kept=1',
    ]);
  });
});
