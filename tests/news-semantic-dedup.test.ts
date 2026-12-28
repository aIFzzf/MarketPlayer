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

  it('extracts RMB 亿元/万元 and 万吨 figures and detects conflicts within those unit families', () => {
    expect(areFigureSetsConflicting(['¥30000w', '¥60000w'], ['¥30000w', '¥60000w'])).toBe(false);
    expect(areFigureSetsConflicting(['¥14900w'], ['¥14900w'])).toBe(false); // 1.49亿元 == 14900万元
    expect(areFigureSetsConflicting(['¥92000w'], ['¥150000w'])).toBe(true);
    expect(areFigureSetsConflicting(['225wt'], ['50wt'])).toBe(true);
    expect(areFigureSetsConflicting(['¥766100w'], ['225wt'])).toBe(false);
  });

  it('deduplicates A-share and mega-cap short flashes against detailed announcements across sources and Redis restarts', async () => {
    const groups: Array<Array<{ source: string; market?: 'a' | 'macro' | 'us'; title: string }>> = [
      [
        {
          source: 'wallstreetcn',
          market: 'a',
          title: '天赐材料：子公司与宁德时代签采购合作协议，预计供应电解液225万吨',
        },
        {
          source: 'wallstreetcn',
          market: 'a',
          title: '天赐材料：全资子公司天赐（广州）供应链有限公司与宁德时代签订《采购合作协议》，协议为框架性协议，有效期2027年1月1日至2029年12月31日。宁德时代向天赐供应链预计采购电解液产品225万吨，并将额外采购六氟磷酸锂产品，具体采购量以实际订单为准。',
        },
        {
          source: 'eastmoney',
          market: 'a',
          title: '天赐材料：子公司与宁德时代签订采购合作协议 预计供应电解液225万吨',
        },
      ],
      [
        {
          source: 'wallstreetcn',
          market: 'a',
          title: '中国电建：与下属子公司中电建成都建设投资有限公司、中国水利水电第五工程局有限公司、中国水利水电第七工程局有限公司、中国水利水电第十工程局有限公司及其他外部单位组成联合体，中标成都轨道交通12号线一期工程施工总承包项目施工1标段，中标总金额约76.61亿元。',
        },
        {
          source: 'eastmoney',
          market: 'a',
          title: '中国电建：联合体中标76.61亿元成都轨道交通施工总承包项目',
        },
        {
          source: 'wallstreetcn',
          market: 'macro',
          title: '中国电建：联合体中标成都轨道交通12号线一期工程，中标总金额约76.61亿元',
        },
      ],
      [
        {
          source: 'wallstreetcn',
          market: 'a',
          title: '厦门钨业：子公司拟投资9.2亿元建设阳储山钨钼矿采选二期工程',
        },
        {
          source: 'wallstreetcn',
          market: 'macro',
          title: '厦门钨业：拟9.2亿元投建阳储山钨钼矿采选二期工程',
        },
      ],
      [
        {
          source: 'wallstreetcn',
          market: 'a',
          title: '南山铝业：拟以集中竞价交易方式回购股份，回购金额不低于3亿元（含）、不超过6亿元（含），价格上限6.27元/股，回购股份用于注销并减少公司注册资本，实施期限为自股东会审议通过最终回购股份方案之日起不超过12个月。',
        },
        {
          source: 'eastmoney',
          market: 'a',
          title: '南山铝业：拟3亿元-6亿元回购公司股份',
        },
      ],
      [
        {
          source: 'wallstreetcn',
          market: 'a',
          title: '报道：台积电2027年涨价方案确定，先进制程涨5-10%',
        },
        {
          source: 'wallstreetcn',
          market: 'macro',
          title: '【报道：台积电2027年涨价方案确定 先进制程涨5-10%】据报道，台积电2027年涨价方案已确定，依据个别客户采用制程与用量涨价幅度不一，先进制程定案涨幅约5-10%。台积电此前已多次对外指出，不评论价格问题，并强调定价以策略导向为主。',
        },
        {
          source: 'eastmoney',
          market: 'a',
          title: '消息称台积电2027年涨价方案确定 先进制程涨5-10%',
        },
      ],
    ];

    for (const [idx, group] of groups.entries()) {
      const [first, ...rest] = group;
      for (const variant of rest) {
        expect(areSemanticallyDuplicate(first, variant)).toBe(true);
      }

      const scope = `push:group-${idx}`;
      expect(await claimSemanticEvent(scope, first)).toBe(true);
      resetSemanticDedupCacheForTests();
      for (const variant of rest) {
        expect(await claimSemanticEvent(scope, variant)).toBe(false);
      }
    }
  });

  it('preserves distinct deals, issuers, amounts, and drug codes from the same corporate group', () => {
    expect(areSemanticallyDuplicate(
      { source: 'wallstreetcn', title: '厦门钨业：子公司拟投资9.2亿元建设阳储山钨钼矿采选二期工程' },
      { source: 'eastmoney', title: '厦门钨业：拟投资15亿元建设稀土永磁材料扩产项目' },
    )).toBe(false);

    expect(areSemanticallyDuplicate(
      { source: 'wallstreetcn', title: '中国电建：联合体中标成都轨道交通12号线一期工程' },
      { source: 'eastmoney', title: '中国电建：联合体中标深圳地铁5号线施工总承包项目' },
    )).toBe(false);

    expect(areSemanticallyDuplicate(
      { source: 'wallstreetcn', title: '恒瑞医药：HRS-3095片获批开展原发性膜性肾病临床试验' },
      { source: 'eastmoney', title: '恒瑞医药：HRS-5041片获批开展晚期前列腺癌临床试验' },
    )).toBe(false);

    expect(areSemanticallyDuplicate(
      { source: 'wallstreetcn', title: '中国电建：联合体中标76.61亿元成都轨道交通施工总承包项目' },
      { source: 'eastmoney', title: '中国能建：联合体中标76.61亿元成都轨道交通施工总承包项目' },
    )).toBe(false);
  });
});
