import {
  buildMarketPrefixTitleVariants,
  buildSemanticFingerprint,
  newsIdentity,
  stripLeadingMarketPrefix,
} from '../src/services/news/event';

jest.mock('../src/utils/logger', () => ({ logger: {} }));

const item = { market: 'us' as const, symbols: ['AAPL'], title: 'Apple earnings rise 10%',
  publishedAt: new Date('2026-12-12T01:00:00Z') };
it('groups equivalent headlines and distinguishes revised figures', () => {
  const initial = newsIdentity(item)!;
  expect(newsIdentity({ ...item, title: 'BREAKING: Apple earnings  rise 10% - Reuters', source: 'wire' })).toEqual(initial);
  const update = newsIdentity({ ...item, title: 'Apple earnings rise 12%' })!;
  expect(update.key).toBe(initial.key);
  expect(update.revision).not.toBe(initial.revision);
});
it.each([{ market: 'hk' as const }, { symbols: ['MSFT'] }, { title: 'Apple earnings fall 10%' },
  { publishedAt: new Date('2026-12-13T01:00:00Z') }])('separates different events %j', patch => {
  expect(newsIdentity({ ...item, ...patch })?.key).not.toEqual(newsIdentity(item)?.key);
});
it('leaves ambiguous short titles ungrouped', () => {
  expect(newsIdentity({ ...item, title: '快讯' })).toBeNull();
});

describe('Chinese airstrike event classification', () => {
  it('does not interpret the overlap in 航空袭击 as war', () => {
    const title = '阿联酋迪拜航空袭击事件副驾驶称制作视频赞扬基地组织';
    expect(buildSemanticFingerprint({ title }).canonicalTokens).not.toContain('war');
  });

  it.each([
    '以色列对黎巴嫩发动空袭',
    '美军空袭伊朗军事设施',
    '美军空袭目标',
    '空袭击中军事设施',
  ])('recognizes a genuine airstrike as war: %s', title => {
    expect(buildSemanticFingerprint({ title }).canonicalTokens).toContain('war');
  });
});

describe('market-board headline prefixes', () => {
  const publishedAt = item.publishedAt;

  it.each([
    { market: 'a', prefix: 'A股', title: '稀土永磁概念震荡拉升，大地熊涨超10%，国机通用、英洛华、银河磁体、中科三环、中科磁业等跟涨。' },
    { market: 'hk', prefix: '港股', title: '智谱午后跌幅扩大至10%。' },
    { market: 'us', prefix: '美股', title: '三大指数集体高开。' },
  ] as const)('matches $prefix in either direction and preserves the same-market identity', ({ market, prefix, title }) => {
    const prefixed = prefix + title;
    expect(buildMarketPrefixTitleVariants(` ${title} `)).toEqual([title, 'A股' + title, '港股' + title, '美股' + title]);
    expect(buildMarketPrefixTitleVariants(` ${prefixed} `)).toEqual([prefixed, title]);
    const original = newsIdentity({ market, title, publishedAt });
    expect(original).not.toBeNull();
    expect(newsIdentity({ market, title: prefixed, publishedAt })).toEqual(original);
  });

  it('keeps different boards distinct and retains a prefix that disagrees with the assigned market', () => {
    const title = '三大指数集体高开涨超1%';
    const a = 'A股' + title;
    const hk = '港股' + title;
    expect(buildMarketPrefixTitleVariants(a)).not.toContain(hk);
    expect(buildMarketPrefixTitleVariants(hk)).not.toContain(a);
    expect(stripLeadingMarketPrefix(hk, 'a')).toBe(hk);
    const aKey = newsIdentity({ market: 'a', title: a, publishedAt })!.key;
    expect(newsIdentity({ market: 'hk', title: hk, publishedAt })!.key).not.toBe(aKey);
    expect(newsIdentity({ market: 'a', title: hk, publishedAt })!.key).not.toBe(aKey);
  });

  it.each(['午后大涨', '【快讯】三大指数小幅涨。'])('does not strip or expand a short core in %s', title => {
    const prefixed = 'A股' + title;
    expect(buildMarketPrefixTitleVariants(title)).toEqual([title]);
    expect(buildMarketPrefixTitleVariants(prefixed)).toEqual([prefixed]);
    expect(stripLeadingMarketPrefix(prefixed)).toBe(prefixed);
    expect(stripLeadingMarketPrefix(prefixed, 'a')).toBe(prefixed);
  });
});
it('strips guillemet-wrapped Chinese publisher tails in newsIdentity', () => {
  const base = newsIdentity({
    market: 'hk',
    symbols: [],
    title: '美国对北京芯片的限制令香港股市下跌',
    publishedAt: new Date('2026-12-28T05:00:07Z'),
  });
  const withTail = newsIdentity({
    market: 'hk',
    symbols: [],
    title: '美国对北京芯片的限制令香港股市下跌 - 《南华早报》',
    publishedAt: new Date('2026-12-28T05:00:07Z'),
  });
  expect(base).not.toBeNull();
  expect(withTail).toEqual(base);
});
