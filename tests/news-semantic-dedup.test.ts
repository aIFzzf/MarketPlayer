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

  it('deduplicates CSRC case-filing phrasings for the same issuer while preserving distinct issuers', async () => {
    const em = {
      source: 'eastmoney',
      title: '丰原药业：公司及控股股东遭证监会立案调查',
    };
    const wscnShort = {
      source: 'wallstreetcn',
      title: '丰原药业：公司及控股股东因涉嫌信息披露违法违规被中国证监会立案',
    };
    const wscnNotice = {
      source: 'wallstreetcn',
      title: '丰原药业：公司及控股股东安徽丰原集团有限公司于2026年12月25日收到中国证监会《立案告知书》，因涉嫌信息披露违法违规，中国证监会决定对公司及安徽丰原集团有限公司立案。',
    };
    const otherIssuer = {
      source: 'eastmoney',
      title: '海天瑞声：公司及控股股东被中国证监会立案',
    };

    const emFp = buildSemanticFingerprint(em);
    const shortFp = buildSemanticFingerprint(wscnShort);
    const noticeFp = buildSemanticFingerprint(wscnNotice);
    const otherFp = buildSemanticFingerprint(otherIssuer);

    expect(emFp.canonicalTokens).toEqual(['antitrust', 'issuer:丰原药业', 'sec']);
    expect(shortFp.canonicalTokens).toEqual(['antitrust', 'china', 'issuer:丰原药业', 'sec']);
    expect(noticeFp.canonicalTokens).toEqual(['antitrust', 'china', 'issuer:丰原药业', 'sec']);
    expect(otherFp.canonicalTokens).toEqual(['antitrust', 'china', 'issuer:海天瑞声', 'sec']);

    expect(areSemanticallyDuplicate(em, wscnShort)).toBe(true);
    expect(areSemanticallyDuplicate(em, wscnNotice)).toBe(true);
    expect(areSemanticallyDuplicate(em, otherIssuer)).toBe(false);

    expect(await claimSemanticEvent('push:u3', em)).toBe(true);
    expect(await claimSemanticEvent('push:u3', wscnShort)).toBe(false);
    expect(await claimSemanticEvent('push:u3', wscnNotice)).toBe(false);
    expect(await claimSemanticEvent('push:u3', otherIssuer)).toBe(true);
  });

  it('deduplicates delisting acceptance phrasings per issuer without merging distinct issuers', async () => {
    const first = {
      source: 'wallstreetcn',
      title: '镇洋发展：上交所受理公司股票主动终止上市申请。',
    };
    const second = {
      source: 'eastmoney',
      title: '镇洋发展：公司股票主动终止上市申请获上交所受理',
    };
    const other = {
      source: 'wallstreetcn',
      title: '中航产融：上交所受理公司股票主动终止上市申请。',
    };

    expect(buildSemanticFingerprint(first).canonicalTokens).toEqual(
      expect.arrayContaining(['delisting', 'issuer:镇洋发展']),
    );
    expect(areSemanticallyDuplicate(first, second)).toBe(true);
    expect(areSemanticallyDuplicate(first, other)).toBe(false);

    expect(await claimSemanticEvent('push:u4', first)).toBe(true);
    expect(await claimSemanticEvent('push:u4', second)).toBe(false);
    expect(await claimSemanticEvent('push:u4', other)).toBe(true);
  });
});
