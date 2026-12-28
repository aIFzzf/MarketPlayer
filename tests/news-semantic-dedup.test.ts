const redisStore = new Map<string, string>();

jest.mock('../src/db/redis', () => ({
  redisClient: {
    get: jest.fn(async (key: string) => redisStore.get(key) ?? null),
    setEx: jest.fn(async (key: string, _ttl: number, value: string) => {
      redisStore.set(key, value);
      return 'OK';
    }),
  },
}));

import {
  areFigureSetsConflicting,
  areSemanticallyDuplicate,
  buildSemanticFingerprint,
  claimSemanticEvent,
  resetSemanticDedupCacheForTests,
  stripHeadlineDecorations,
} from '../src/services/news/event';

describe('Semantic event deduplication and figure conflict detection', () => {
  beforeEach(() => {
    redisStore.clear();
    resetSemanticDedupCacheForTests();
    jest.clearAllMocks();
  });

  it('treats subset figures and disjoint unit families as compatible while rejecting true same-unit conflicts', () => {
    expect(areFigureSetsConflicting(['25bps'], ['2.5%', '2.65%', '2.75%', '2.9%', '25bps', '3.15%'])).toBe(false);
    expect(areFigureSetsConflicting(['2.75%'], ['2.5%', '2.65%', '2.75%', '2.9%', '25bps', '3.15%'])).toBe(false);
    expect(areFigureSetsConflicting(['25bps'], ['2.75%'])).toBe(false);

    expect(areFigureSetsConflicting(['25bps'], ['50bps'])).toBe(true);
    expect(areFigureSetsConflicting(['3.2%'], ['3.5%'])).toBe(true);
    expect(areFigureSetsConflicting(['$5b'], ['$10b'])).toBe(true);
    expect(areFigureSetsConflicting(['$13.44m', '$16.6m'], ['$13.44m', '$20m'])).toBe(true);
  });

  it('deduplicates bilingual ECB 25bps rate-hike variants across wallstreetcn, seekingalpha, ft, bloomberg, and google_news_macro', () => {
    const wscn = {
      source: 'wallstreetcn',
      title: '【欧洲央行加息25个基点，符合预期】欧洲央行存款便利利率 2.75%，预期 2.75%，前值 2.5%。 欧洲央行主要再融资利率 2.9%，预期 2.9%，前值 2.65%。 欧洲央行边际贷款利率 3.15%，预期 3.15%，前值 2.9%。',
    };
    const seekingAlpha = {
      source: 'seekingalpha',
      title: '欧洲央行最新政策举措加息25个基点',
    };
    const googleNewsMacro = {
      source: 'google_news_macro',
      title: 'ECB raises key interest rates by 25 bps in December monetary policy meeting, as expected - investingLive',
    };
    const ft = {
      source: 'ft',
      title: '欧洲央行将利率上调四分之一个百分点至2.75%',
    };
    const bloomberg = {
      source: 'bloomberg',
      title: '欧洲央行第三次加息以应对伊朗战争推高通胀',
    };

    const gnmFp = buildSemanticFingerprint(googleNewsMacro);
    expect(gnmFp.canonicalTokens).toEqual(expect.arrayContaining(['ecb', 'rate', 'rate_hike']));

    const ftFp = buildSemanticFingerprint(ft);
    expect(ftFp.canonicalTokens).toEqual(expect.arrayContaining(['ecb', 'rate', 'rate_hike']));
    expect(ftFp.numericSignatures).toEqual(expect.arrayContaining(['2.75%', '25bps']));

    for (const variant of [seekingAlpha, googleNewsMacro, ft, bloomberg]) {
      expect(areSemanticallyDuplicate(wscn, variant)).toBe(true);
    }
  });

  it('enforces figure-compatible canonical dedup via Redis across in-memory cache resets while preserving conflicting-figure alerts', async () => {
    const wscn = {
      source: 'wallstreetcn',
      title: '【欧洲央行加息25个基点，符合预期】欧洲央行存款便利利率 2.75%，预期 2.75%，前值 2.5%。',
    };
    const googleNewsMacro = {
      source: 'google_news_macro',
      title: 'ECB raises key interest rates by 25 bps in December monetary policy meeting, as expected - investingLive',
    };
    const differentMagnitude = {
      source: 'reuters',
      title: 'ECB hikes interest rates by 50 bps in surprise move',
    };

    expect(await claimSemanticEvent('push:u1', wscn)).toBe(true);

    // Simulate worker restart / separate process sharing only Redis.
    resetSemanticDedupCacheForTests();
    expect(await claimSemanticEvent('push:u1', googleNewsMacro)).toBe(false);

    // A genuinely different rate hike size (50 bps vs 25 bps) must still pass.
    expect(await claimSemanticEvent('push:u1', differentMagnitude)).toBe(true);
  });

  it('does not allow pre-decision previews or calendar reminders to suppress actual policy decisions', async () => {
    const preview = {
      source: 'google_news_macro',
      title: '投资者展望2027年欧洲央行将再次加息 - 路透中文网',
    };
    const reminder = {
      source: 'wallstreetcn',
      title: '提醒：北京时间21:15，欧洲央行公布利率决议。',
    };
    const decision = {
      source: 'wallstreetcn',
      title: '【欧洲央行加息25个基点，符合预期】欧洲央行存款便利利率 2.75%，预期 2.75%，前值 2.5%。',
    };

    expect(buildSemanticFingerprint(reminder).canonicalTokens).not.toContain('china');
    expect(areSemanticallyDuplicate(preview, decision)).toBe(false);
    expect(areSemanticallyDuplicate(reminder, decision)).toBe(false);

    expect(await claimSemanticEvent('push:u2', preview)).toBe(true);
    expect(await claimSemanticEvent('push:u2', decision)).toBe(true);
  });

  it('extracts jobless claims and sales concepts across Chinese and English headlines', () => {
    const wscnClaims = buildSemanticFingerprint({
      source: 'wallstreetcn',
      title: '美国上周首次申请失业救济人数降至18.1万人，创1960年代以来最低水平',
    });
    const bbgClaims = buildSemanticFingerprint({
      source: 'bloomberg',
      title: 'Initial jobless claims fall to lowest since 1960s in US',
    });
    expect(wscnClaims.canonicalTokens).toEqual(expect.arrayContaining(['us', 'unemployment']));
    expect(bbgClaims.canonicalTokens).toEqual(expect.arrayContaining(['us', 'unemployment']));

    const wsjSales = buildSemanticFingerprint({
      source: 'wsj',
      title: '通用磨坊在持续扭亏为盈期间销售额下降',
    });
    expect(wsjSales.canonicalTokens).toContain('earnings');
  });

  it('strips guillemet-wrapped Chinese publisher tails without stripping cited bill titles, and deduplicates SCMP vs Google News variants', () => {
    expect(stripHeadlineDecorations('美国对北京的芯片管制令香港股市下跌并颠覆中国市场的反弹 - 《南华早报》'))
      .toBe('美国对北京的芯片管制令香港股市下跌并颠覆中国市场的反弹');
    expect(stripHeadlineDecorations('美元坚挺、美联储加息押注打压金价下滑 - 路透中文网'))
      .toBe('美元坚挺、美联储加息押注打压金价下滑');
    expect(stripHeadlineDecorations('美国总统拒绝签署 - 《2026年出口管制现代化法案》'))
      .toBe('美国总统拒绝签署 - 《2026年出口管制现代化法案》');

    const scmp = {
      source: 'scmp',
      title: '美国对北京芯片的限制令港股下跌并颠覆中国市场的反弹',
    };
    const googleNewsScmp = {
      source: 'google_news',
      title: '美国对北京的芯片管制令香港股市下跌并颠覆中国市场的反弹 - 《南华早报》',
    };
    expect(buildSemanticFingerprint(scmp).canonicalTokens).toEqual(
      expect.arrayContaining(['china', 'chip', 'hk_stocks', 'restriction', 'us']),
    );
    expect(areSemanticallyDuplicate(scmp, googleNewsScmp)).toBe(true);
  });

  it('deduplicates cross-source bilingual enforcement charges for the same entity while separating distinct entities in Redis and memory', async () => {
    const yahooProceeds = {
      source: 'yahoo_finance_us',
      title: '新加坡指控 Megaspeed 涉嫌处理犯罪所得',
    };
    const cnbcNvidiaCustomer = {
      source: 'cnbc',
      title: '新加坡指控 Nvidia 前客户 Megaspeed 涉嫌犯罪所得逾 1.62 亿美元',
    };
    const yahooFinancialCrimes = {
      source: 'yahoo_finance_us',
      title: '新加坡指控Megaspeed犯有金融犯罪',
    };
    const englishVariant = {
      source: 'reuters',
      title: 'Singapore charges Megaspeed over alleged handling of criminal proceeds - Reuters',
    };
    const distinctCompanyCn = {
      source: 'yahoo_finance_us',
      title: '新加坡指控 Wirecard 涉嫌金融犯罪',
    };
    const distinctCompanyEn = {
      source: 'reuters',
      title: 'Singapore charges Wirecard with financial crimes',
    };

    expect(areSemanticallyDuplicate(yahooProceeds, cnbcNvidiaCustomer)).toBe(true);
    expect(areSemanticallyDuplicate(yahooProceeds, yahooFinancialCrimes)).toBe(true);
    expect(areSemanticallyDuplicate(yahooProceeds, englishVariant)).toBe(true);
    expect(areSemanticallyDuplicate(yahooProceeds, distinctCompanyCn)).toBe(false);
    expect(areSemanticallyDuplicate(englishVariant, distinctCompanyEn)).toBe(false);

    expect(await claimSemanticEvent('queue', yahooProceeds)).toBe(true);
    expect(await claimSemanticEvent('queue', cnbcNvidiaCustomer)).toBe(false);

    // After process restart (Redis-only state), same-entity variants must stay blocked while a distinct entity passes.
    resetSemanticDedupCacheForTests();
    expect(await claimSemanticEvent('queue', yahooFinancialCrimes)).toBe(false);
    expect(await claimSemanticEvent('queue', englishVariant)).toBe(false);
    expect(await claimSemanticEvent('queue', distinctCompanyCn)).toBe(true);
  });
});
