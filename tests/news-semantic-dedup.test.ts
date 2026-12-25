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

  it('collapses multi-series macro release flashes and follow-up recaps while preserving distinct indicators, periods, and conflicting revisions', async () => {
    const tokyoCoreCore = {
      source: 'wallstreetcn',
      title: '日本12月东京CPI(除生鲜食品及能源)同比 2.6%，预期 2.7%，前值 2.5%。',
    };
    const tokyoHeadline = {
      source: 'wallstreetcn',
      title: '日本12月东京CPI同比 3.1%，预期 3.1%，前值 2.8%。',
    };
    const tokyoCore = {
      source: 'wallstreetcn',
      title: '日本12月东京CPI(除生鲜食品)同比 3.1%，预期 3.2%，前值 2.9%。',
    };
    const reutersFollowup = {
      source: 'reuters',
      title: '日本首都核心通胀加速，为日本央行进一步加息奠定了基础',
    };
    const japanUnemployment = {
      source: 'wallstreetcn',
      title: '日本11月失业率 2.5%，预期 2.4%，前值 2.4%。',
    };
    const tokyoNovCpi = {
      source: 'wallstreetcn',
      title: '日本11月东京CPI同比 2.8%，预期 2.8%，前值 2.6%。',
    };
    const japanNationalCpi = {
      source: 'wallstreetcn',
      title: '日本12月全国CPI同比 3.0%，预期 3.0%，前值 2.9%。',
    };

    expect(areSemanticallyDuplicate(tokyoCoreCore, tokyoHeadline)).toBe(true);
    expect(areSemanticallyDuplicate(tokyoCoreCore, tokyoCore)).toBe(true);
    expect(areSemanticallyDuplicate(tokyoCoreCore, reutersFollowup)).toBe(true);
    expect(areSemanticallyDuplicate(tokyoCoreCore, japanUnemployment)).toBe(false);
    expect(areSemanticallyDuplicate(tokyoCoreCore, tokyoNovCpi)).toBe(false);
    expect(areSemanticallyDuplicate(tokyoHeadline, japanNationalCpi)).toBe(false);

    expect(await claimSemanticEvent('push:macro', tokyoCoreCore)).toBe(true);
    expect(await claimSemanticEvent('push:macro', tokyoHeadline)).toBe(false);
    expect(await claimSemanticEvent('push:macro', tokyoCore)).toBe(false);

    // Simulate worker restart sharing only Redis; Reuters recap must still be deduplicated,
    // while Japan unemployment from the same batch must still pass.
    resetSemanticDedupCacheForTests();
    expect(await claimSemanticEvent('push:macro', reutersFollowup)).toBe(false);
    expect(await claimSemanticEvent('push:macro', japanUnemployment)).toBe(true);
    expect(await claimSemanticEvent('push:macro', japanNationalCpi)).toBe(true);

    // UK Q3 GDP QoQ vs YoY flashes + SeekingAlpha prose follow-up
    const ukGdpQoq = {
      source: 'wallstreetcn',
      title: '英国三季度GDP季环比终值 0.6%，初值 0.7%。',
    };
    const ukGdpYoy = {
      source: 'wallstreetcn',
      title: '英国三季度GDP同比终值 1.8%，初值 1.9%。',
    };
    const ukGdpFollowup = {
      source: 'seekingalpha',
      title: '英国第三季度 GDP 增长下调至 0.6%',
    };
    expect(areSemanticallyDuplicate(ukGdpQoq, ukGdpYoy)).toBe(true);
    expect(areSemanticallyDuplicate(ukGdpYoy, ukGdpFollowup)).toBe(true);

    // Same sub-series conflicting figures and preview vs actual must never collapse
    const usCpiV1 = {
      source: 'reuters',
      title: 'U.S. November CPI rises 3.1% YoY',
    };
    const usCpiV2 = {
      source: 'reuters',
      title: 'U.S. November CPI rises 3.5% YoY',
    };
    const usCpiPreview = {
      source: 'reuters',
      title: 'Preview: U.S. November CPI rises 3.1% YoY',
    };
    expect(areSemanticallyDuplicate(usCpiV1, usCpiV2)).toBe(false);
    expect(areSemanticallyDuplicate(usCpiPreview, usCpiV1)).toBe(false);
  });
});
