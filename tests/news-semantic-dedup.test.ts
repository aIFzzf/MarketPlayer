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

  it('deduplicates concise corporate headlines against verbose wire flashes while keeping distinct corporate events separate', async () => {
    const wscnKelun = {
      source: 'wallstreetcn',
      title: '科伦药业：控股子公司四川科伦博泰生物医药股份有限公司的富马酸仑博替尼胶囊（宁泰莱，A400/EP0031）新药上市申请获中国国家药品监督管理局批准，用于治疗RET融合阳性局部晚期或转移性非小细胞肺癌（NSCLC）成人患者。仑博替尼是首款获批上市的国产高选择性RET抑制剂。',
    };
    const emKelun = {
      source: 'eastmoney',
      title: '科伦药业：子公司RET抑制剂仑博替尼获批上市',
    };
    expect(areSemanticallyDuplicate(wscnKelun, emKelun)).toBe(true);

    const wscnLanfan = {
      source: 'wallstreetcn',
      title: '蓝帆医疗：控股股东股权转让协议签署，实控人拟变更为王国梁，股票12月25日复牌',
    };
    const emLanfan = {
      source: 'eastmoney',
      title: '蓝帆医疗：公司实控人拟变更为王国梁 股票25日复牌',
    };
    expect(areSemanticallyDuplicate(wscnLanfan, emLanfan)).toBe(true);

    const emKema = {
      source: 'eastmoney',
      title: '珂玛科技：拟收购半导体设备石英零部件制造商沈阳晶润66.69%股权 股票明起复牌',
    };
    const wscnKema = {
      source: 'wallstreetcn',
      title: '珂玛科技：拟发行股份、可转债及支付现金购买沈阳晶润66.69%股权',
    };
    expect(areSemanticallyDuplicate(emKema, wscnKema)).toBe(true);

    const wscnLeibo = {
      source: 'wallstreetcn',
      title: '雷柏科技：拟以集中竞价方式回购股份，资金总额不低于1800万元且不超过2600万元，价格不超过25.00元/股，用于股权激励或员工持股计划。',
    };
    const emLeibo = {
      source: 'eastmoney',
      title: '雷柏科技：拟1800万元—2600万元回购公司股份',
    };
    expect(areSemanticallyDuplicate(wscnLeibo, emLeibo)).toBe(true);

    const emHengbao = {
      source: 'eastmoney',
      title: '4天3板恒宝股份：围绕“抗量子密码”领域进行了相关布局 截至目前尚无相关业务收入',
    };
    const wscnHengbao = {
      source: 'wallstreetcn',
      title: '恒宝股份：连续2个交易日收盘价格涨幅偏离值累计超过20%。截至2026年第三季度末，数字人民币业务收入占当期营业收入比例不足5%，尚未形成业务规模；抗量子密码领域开展技术与产品预研，截至目前尚无相关业务收入。',
    };
    expect(areSemanticallyDuplicate(emHengbao, wscnHengbao)).toBe(true);

    const wscnMeta = {
      source: 'wallstreetcn',
      title: '荷兰法院下令叫停Meta智能眼镜在荷兰的销售，荷兰法院责令Meta确保其智能眼镜不会使用荷兰数据训练AI，Meta不得处理Meta眼镜在荷兰境内的录制内容。（路透）',
    };
    const yahooMeta = {
      source: 'yahoo_finance_us',
      title: '出于隐私担忧，Meta 被勒令停止在荷兰销售智能眼镜',
    };
    expect(areSemanticallyDuplicate(wscnMeta, yahooMeta)).toBe(true);

    // Negative controls: distinct company events, different RMB amounts, and distinct partners must remain separate.
    const kelunBuyback = {
      source: 'eastmoney',
      title: '科伦药业：拟以2亿元回购公司股份用于员工持股计划',
    };
    const kelunBuybackUpdated = {
      source: 'eastmoney',
      title: '科伦药业：拟以5亿元回购公司股份用于员工持股计划',
    };
    expect(areSemanticallyDuplicate(emKelun, kelunBuyback)).toBe(false);
    expect(areSemanticallyDuplicate(kelunBuyback, kelunBuybackUpdated)).toBe(false);

    const nissanToyota = {
      source: 'nikkei',
      title: '因与丰田进行发动机合作谈判的报道，日产股价上涨 14%',
    };
    const nissanHonda = {
      source: 'wallstreetcn',
      title: '日产汽车股价上涨14%，受有关重启与本田合并谈判的报道提振。',
    };
    expect(areSemanticallyDuplicate(nissanToyota, nissanHonda)).toBe(false);

    // End-to-end claimSemanticEvent check within push scope.
    expect(await claimSemanticEvent('push:u3', wscnKelun)).toBe(true);
    expect(await claimSemanticEvent('push:u3', emKelun)).toBe(false);
    expect(await claimSemanticEvent('push:u3', wscnLanfan)).toBe(true);
    expect(await claimSemanticEvent('push:u3', emLanfan)).toBe(false);
    expect(await claimSemanticEvent('push:u3', kelunBuyback)).toBe(true);
  });
});
