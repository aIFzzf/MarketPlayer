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

  it('deduplicates concise eastmoney and verbose wallstreetcn A-share corporate disclosures for the same issuer', async () => {
    const pairs = [
      [
        {
          source: 'eastmoney',
          title: '大连友谊：控股股东筹划控制权变更事项 12月28日起停牌',
        },
        {
          source: 'wallstreetcn',
          title: '大连友谊：控股股东武信投资控股（深圳）股份有限公司正在筹划涉及公司控制权变更事项，涉及股份占其持有公司股份总数的100%，交易对手方所处行业为批发业，该事项可能导致公司实际控制人发生变更。公司股票自2026年12月28日开市起停牌，预计停牌时间不超过2个交易日。',
        },
      ],
      [
        {
          source: 'eastmoney',
          title: '勘设股份：第一大股东张林被立案调查并实施留置',
        },
        {
          source: 'wallstreetcn',
          title: '勘设股份：公司第一大股东张林被相关监察委员会立案调查并实施留置措施。张林不属于公司董事、高级管理人员，公司及子公司生产经营管理情况一切正常。',
        },
      ],
      [
        {
          source: 'eastmoney',
          title: 'ST龙元：开海投资拟向除其以外的其他股东发出部分要约 股票下周一起复牌',
        },
        {
          source: 'wallstreetcn',
          title: 'ST龙元：收到开海投资部分要约收购报告书摘要，股票将于12月28日复牌',
        },
      ],
      [
        {
          source: 'eastmoney',
          title: '*ST英飞：实施资本公积转增股本 12月28日停牌一个交易日',
        },
        {
          source: 'wallstreetcn',
          title: '*ST英飞：因实施资本公积转增股本，股票12月28日停牌一个交易日',
        },
      ],
    ] as const;

    for (const [first, second] of pairs) {
      expect(areSemanticallyDuplicate(first, second)).toBe(true);
      expect(await claimSemanticEvent('push:a-share', first)).toBe(true);
      resetSemanticDedupCacheForTests();
      expect(await claimSemanticEvent('push:a-share', second)).toBe(false);
    }
  });

  it('keeps disjoint A-share issuers and distinct same-issuer deals separate', () => {
    const kansheProbe = {
      source: 'eastmoney',
      title: '勘设股份：第一大股东张林被立案调查并实施留置',
    };
    const fengyuanProbe = {
      source: 'eastmoney',
      title: '丰原药业：公司及控股股东遭证监会立案调查',
    };
    expect(areSemanticallyDuplicate(kansheProbe, fengyuanProbe)).toBe(false);

    const luxinTianyi = {
      source: 'wallstreetcn',
      title: '鲁信创投：全资子公司拟向控股股东转让天一印务17.225%股权',
    };
    const luxinHongao = {
      source: 'wallstreetcn',
      title: '鲁信创投：拟向关联方鲁信能源投资转让泓奥电力21.89%股权',
    };
    expect(areSemanticallyDuplicate(luxinTianyi, luxinHongao)).toBe(false);
  });

  it('does not collapse a multi-billion M&A deal with policy background into a standalone chip export-control flash', () => {
    const vipChipBill = {
      source: 'vip_social',
      title: "[VIP·特朗普] Trump says he will sign a bill curbing China's access to advanced U.S. computing chips",
    };
    const wscnChipBill = {
      source: 'wallstreetcn',
      title: '美国总统特朗普：将签署出口管制法案，限制中国获取美国先进计算芯片。',
    };
    const maDealWithBillLead = {
      source: 'yahoo_finance_us',
      title: '特朗普将签署芯片法案。 Lumentum 价值 1,150 亿美元的 Marvell 交易仍需北京方面的批准',
    };

    expect(areSemanticallyDuplicate(vipChipBill, wscnChipBill)).toBe(true);
    expect(areSemanticallyDuplicate(vipChipBill, maDealWithBillLead)).toBe(false);
    expect(areSemanticallyDuplicate(wscnChipBill, maDealWithBillLead)).toBe(false);
  });
});
