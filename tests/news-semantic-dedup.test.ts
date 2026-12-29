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
  extractNumericSignatures,
  newsIdentity,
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

  it('deduplicates paraphrased US Senate chip export control bill headlines across sources and restarts', async () => {
    const yahoo = {
      source: 'yahoo_finance_us',
      title: '参议院通过芯片出口管制立法，向众议院发送一揽子计划',
    };
    const cnbc = {
      source: 'cnbc',
      title: '参议院批准英伟达丑闻中的芯片出口管制法案，并将其发送给众议院',
    };
    const reutersCn = {
      source: 'reuters',
      title: '美国参议院因英伟达担忧而通过出口管制立法',
    };
    const reutersEn = {
      source: 'reuters',
      title: 'US Senate passes chip export control bill over Nvidia concerns',
    };

    expect(areSemanticallyDuplicate(yahoo, cnbc)).toBe(true);
    expect(areSemanticallyDuplicate(yahoo, reutersCn)).toBe(true);
    expect(areSemanticallyDuplicate(yahoo, reutersEn)).toBe(true);

    expect(await claimSemanticEvent('queue', yahoo)).toBe(true);
    expect(await claimSemanticEvent('queue', cnbc)).toBe(false);

    // Simulate process restart / worker handoff where in-memory window is empty and only Redis persists.
    resetSemanticDedupCacheForTests();
    expect(await claimSemanticEvent('queue', reutersCn)).toBe(false);
    expect(await claimSemanticEvent('queue', reutersEn)).toBe(false);
  });

  it('enforces fuzzy semantic dedup via Redis across restarts even when canonical token sets differ', async () => {
    const wscn = {
      source: 'wallstreetcn',
      title: '【欧洲央行加息25个基点，符合预期】欧洲央行存款便利利率 2.75%',
    };
    const bloomberg = {
      source: 'bloomberg',
      title: '欧洲央行第三次加息以应对伊朗战争推高通胀',
    };

    expect(await claimSemanticEvent('push:u3', wscn)).toBe(true);
    resetSemanticDedupCacheForTests();
    expect(await claimSemanticEvent('push:u3', bloomberg)).toBe(false);
  });

  it('serializes concurrent claimSemanticEvent calls on the same scope', async () => {
    const itemA = {
      source: 'reuters',
      title: 'US Senate passes chip export control bill over Nvidia concerns',
    };
    const itemB = {
      source: 'yahoo_finance_us',
      title: '参议院通过芯片出口管制立法，向众议院发送一揽子计划',
    };

    const [first, second] = await Promise.all([
      claimSemanticEvent('push:concurrent', itemA),
      claimSemanticEvent('push:concurrent', itemB),
    ]);

    expect([first, second].filter(Boolean)).toHaveLength(1);
  });

  it('deduplicates concise A-share flash headlines against verbose official filing notices for the same issuer', async () => {
    const wscnNotice = {
      source: 'wallstreetcn',
      title: 'ST龙元：接相关方通知，正在筹划涉及公司的重大事项，公司股票自2026年12月21日开市起停牌，预计停牌不超过1个交易日，复牌日为2026年12月22日。该事项仍处筹划阶段，具体方案仍在商讨论证中，能否实施尚存较大不确定性。',
    };
    const eastmoneyFlash = {
      source: 'eastmoney',
      title: 'ST龙元：筹划重大事项 股票自12月21日起停牌',
    };
    const otherIssuerHalt = {
      source: 'eastmoney',
      title: '君亭酒店再度筹划控制权变更，12月21日起停牌，前次湖北文旅入主已终止',
    };

    const flashFp = buildSemanticFingerprint(eastmoneyFlash);
    expect(flashFp.canonicalTokens).toEqual(expect.arrayContaining(['issuer:st龙元', 'major_matter', 'trading_halt']));
    expect(areSemanticallyDuplicate(wscnNotice, eastmoneyFlash)).toBe(true);
    expect(areSemanticallyDuplicate(eastmoneyFlash, otherIssuerHalt)).toBe(false);

    expect(await claimSemanticEvent('push:cjk-flash', wscnNotice)).toBe(true);
    expect(await claimSemanticEvent('push:cjk-flash', eastmoneyFlash)).toBe(false);
    expect(await claimSemanticEvent('push:cjk-flash', otherIssuerHalt)).toBe(true);
  });

  it('does not falsely collapse distinct corporate or regional chip export stories via shared generic policy tokens', async () => {
    const cnbcSenateBill = {
      source: 'cnbc',
      title: '参议院在英伟达丑闻中批准人工智能芯片出口管制法案，并将其发送给众议院',
    };
    const yahooHkOrderCuts = {
      source: 'yahoo_finance_hk',
      title: '美加大出口管制衝擊AI算力！阿里、騰訊與字節跳動齊砍三星SK海力士記憶體長單',
    };
    const bloombergJapanDip = {
      source: 'bloomberg',
      title: '由于担心美国出口管制，日本芯片设备股票下跌',
    };

    const hkFp = buildSemanticFingerprint(yahooHkOrderCuts);
    expect(hkFp.canonicalTokens).toEqual(
      expect.arrayContaining(['ai', 'baba', 'bytedance', 'chip', 'export', 'order_cut', 'restriction', 'samsung', 'sk_hynix', 'tencent']),
    );

    expect(areSemanticallyDuplicate(cnbcSenateBill, yahooHkOrderCuts)).toBe(false);
    expect(areSemanticallyDuplicate(cnbcSenateBill, bloombergJapanDip)).toBe(false);
    expect(areSemanticallyDuplicate(yahooHkOrderCuts, bloombergJapanDip)).toBe(false);

    expect(await claimSemanticEvent('push:distinct-chip', cnbcSenateBill)).toBe(true);
    expect(await claimSemanticEvent('push:distinct-chip', yahooHkOrderCuts)).toBe(true);
    expect(await claimSemanticEvent('push:distinct-chip', bloombergJapanDip)).toBe(true);
  });

  it('deduplicates bilingual US-China trade truce extensions across FT, VIP social, and Yahoo while preserving different durations', async () => {
    const ft = {
      source: 'ft',
      title: '中美同意将贸易休战期延长六个月',
    };
    const vipBasic = {
      source: 'vip_social',
      title: '[VIP·美国财长] 美国和中国同意将贸易休战期延长六个月',
    };
    const vipBreakingPipe = {
      source: 'vip_social',
      title: '[VIP·美国财长] 打破|特习会后几天，中美将釜山贸易休战期延长六个月',
    };
    const yahooBessent = {
      source: 'yahoo_finance_us',
      title: '美国财政部表示，中美同意将贸易休战再延长 6 个月。贝森特 说',
    };
    const englishEquivalent = {
      source: 'reuters',
      title: 'Breaking News | US and China agree to extend trade truce for six months',
    };
    const differentDuration = {
      source: 'reuters',
      title: 'US and China agree to extend trade truce by 3 months',
    };

    const ftFp = buildSemanticFingerprint(ft);
    expect(ftFp.canonicalTokens).toEqual(['china', 'extend', 'trade_truce', 'us']);
    expect(ftFp.numericSignatures).toEqual(['6mo']);

    const vipPipeFp = buildSemanticFingerprint(vipBreakingPipe);
    expect(vipPipeFp.normalizedTitle).toBe('特习会后几天,中美将釜山贸易休战期延长六个月');
    expect(vipPipeFp.canonicalTokens).toEqual(expect.arrayContaining(['china', 'extend', 'trade_truce', 'trump', 'us', 'xi']));
    expect(vipPipeFp.numericSignatures).toEqual(['6mo']);

    const enFp = buildSemanticFingerprint(englishEquivalent);
    expect(enFp.normalizedTitle).toBe('us and china agree to extend trade truce for six months');
    expect(enFp.canonicalTokens).toEqual(ftFp.canonicalTokens);
    expect(enFp.numericSignatures).toEqual(['6mo']);

    // Guard against false country matches on Central America ("中美洲").
    expect(buildSemanticFingerprint({ title: '中美洲多国通胀放缓' }).canonicalTokens).not.toContain('china');
    expect(buildSemanticFingerprint({ title: '中美洲多国通胀放缓' }).canonicalTokens).not.toContain('us');

    for (const variant of [vipBasic, vipBreakingPipe, yahooBessent, englishEquivalent]) {
      expect(areSemanticallyDuplicate(ft, variant)).toBe(true);
    }
    expect(areSemanticallyDuplicate(ft, differentDuration)).toBe(false);

    expect(await claimSemanticEvent('push:truce', ft)).toBe(true);
    for (const variant of [vipBasic, vipBreakingPipe, yahooBessent]) {
      expect(await claimSemanticEvent('push:truce', variant)).toBe(false);
    }
    expect(await claimSemanticEvent('push:truce', differentDuration)).toBe(true);

    // Cross-restart Redis check for identical canonical event vs bilingual variant.
    resetSemanticDedupCacheForTests();
    expect(await claimSemanticEvent('push:truce', englishEquivalent)).toBe(false);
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

  it('deduplicates bracketed-lead flashes against bare titled siblings across in-memory and Redis windows', async () => {
    const bracketedPboc = {
      source: 'wallstreetcn',
      title:
        '【中国人民银行货币政策委员会召开2026年第四季度例会】会议研究了下阶段货币政策主要思路。要继续实施适度宽松的货币政策，加强宏观政策统筹协调，提高政策效能。',
    };
    const barePboc = {
      source: 'wallstreetcn',
      title: '中国人民银行货币政策委员会召开2026年第四季度例会',
    };
    const differentPboc = {
      source: 'wallstreetcn',
      title: '中国人民银行宣布下调存款准备金率0.5个百分点',
    };

    expect(areSemanticallyDuplicate(bracketedPboc, barePboc)).toBe(true);
    expect(areSemanticallyDuplicate(bracketedPboc, differentPboc)).toBe(false);

    expect(await claimSemanticEvent('push:u3', bracketedPboc)).toBe(true);
    resetSemanticDedupCacheForTests();
    expect(await claimSemanticEvent('push:u3', barePboc)).toBe(false);
    expect(await claimSemanticEvent('push:u3', differentPboc)).toBe(true);
  });

  it('deduplicates bilingual unsigned export-control and AI-chip bill variants across live sources without suppressing distinct bills', async () => {
    const variants = [
      {
        source: 'reuters',
        title: '特朗普不会签署中国人工智能芯片法案，但将让它成为法律',
      },
      {
        source: 'cnbc',
        title: '特朗普表示，他将让出口管制法案在没有他签字的情况下成为法律',
      },
      {
        source: 'ft',
        title: '特朗普称中国出口管制法案无需他签署即可成为法律',
      },
      {
        source: 'vip_social',
        title: '[VIP·特朗普] 特朗普称中国出口管制法案无需他签署即可成为法律',
      },
      {
        source: 'vip_social',
        title: '[VIP·特朗普] 特朗普表示他不会签署人工智能芯片出口法案，理由是对农民和中国关系的损害',
      },
      {
        source: 'vip_social',
        title: '[VIP·特朗普] 特朗普表示他不会签署严格限制人工智能芯片出口的法案',
      },
      {
        source: 'yahoo_finance_us',
        title: '特朗普不会签署芯片出口管制法案，称这对美中关系“造成严重损害”',
      },
      {
        source: 'wallstreetcn',
        title: '美国总统特朗普：我不会签署《2026年出口管制现代化法案》。我将允许这项错误的立法继续推进，但不会签署，因为它对我们的国家及国家安全极为不利，且十分危险。',
      },
      {
        source: 'reuters',
        title: "Trump won't sign China AI chip bill but will let it become law",
      },
      {
        source: 'cnbc',
        title: 'Trump says he will let export-control bill become law without his signature',
      },
    ];

    // Regardless of which variant arrives first (reuters, cnbc, or wallstreetcn), all subsequent variants collapse.
    for (const anchor of [variants[0], variants[1], variants[7]]) {
      resetSemanticDedupCacheForTests();
      redisStore.clear();
      expect(await claimSemanticEvent('queue', anchor)).toBe(true);
      for (const candidate of variants) {
        if (candidate === anchor) continue;
        expect(areSemanticallyDuplicate(anchor, candidate)).toBe(true);
        expect(await claimSemanticEvent('queue', candidate)).toBe(false);
      }
    }

    // Distinct legislative outcomes or subjects must remain separate.
    const signedBill = {
      source: 'reuters',
      title: 'Trump signs China AI chip export tariff bill into law',
    };
    const unrelatedBill = {
      source: 'reuters',
      title: 'Trump signs bipartisan tax cut bill at White House ceremony',
    };
    expect(areSemanticallyDuplicate(variants[0], signedBill)).toBe(false);
    expect(areSemanticallyDuplicate(variants[0], unrelatedBill)).toBe(false);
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

  it('extracts matching numeric signatures and identities for comma-grouped CJK and USD figures', () => {
    expect(extractNumericSignatures('加密货币交易所Coinbase因存款处理漏洞被盗逾8,000万美元')).toEqual(['$80m']);
    expect(extractNumericSignatures('Coinbase hit by $80 million hack')).toEqual(['$80m']);
    expect(extractNumericSignatures('Lumentum 价值 1,150 亿美元的 Marvell 交易')).toEqual(['$115b']);
    expect(extractNumericSignatures('Lumentum $115 billion Marvell deal')).toEqual(['$115b']);
    expect(extractNumericSignatures('Company raises $1,200 million in debt')).toEqual(['$1200m']);

    const publishedAt = new Date('2026-12-25T15:14:10.000Z');
    const withComma = newsIdentity({
      market: 'btc',
      symbols: ['COIN'],
      publishedAt,
      title: '加密货币交易所Coinbase因存款处理漏洞被盗逾8,000万美元',
    });
    const withoutComma = newsIdentity({
      market: 'btc',
      symbols: ['COIN'],
      publishedAt,
      title: '加密货币交易所Coinbase因存款处理漏洞被盗逾8000万美元',
    });
    expect(withComma).not.toBeNull();
    expect(withoutComma).not.toBeNull();
    expect(withComma?.key).toBe(withoutComma?.key);
  });

  it('deduplicates bilingual syndicated Fed PCE inflation releases and strips regional publisher tails', async () => {
    const pbs = {
      source: 'google_news_macro',
      title: "Fed's favored inflation measure shows prices climbed 3.8% last month, above the central bank's target - PBS",
    };
    const wral = {
      source: 'google_news_macro',
      title: '美联储青睐的通胀指标显示上个月物价上涨 3.8%，高于央行目标 - WRAL',
    };
    const usNewsZh = {
      source: 'google_news_macro',
      title: '美联储青睐的通胀指标显示物价上个月上涨 3.8%，高于央行目标 - 美国新闻与世界报道',
    };
    const yahooCanada = {
      source: 'google_news_macro',
      title: "Fed's favored inflation measure shows prices climbed 3.8% last month, above central bank's target - Yahoo! Finance Canada",
    };
    const revisedPrint = {
      source: 'google_news_macro',
      title: "Fed's favored inflation measure shows prices climbed 3.4% last month, above the central bank's target - PBS",
    };

    const pbsFp = buildSemanticFingerprint(pbs);
    const wralFp = buildSemanticFingerprint(wral);
    const yahooCanadaFp = buildSemanticFingerprint(yahooCanada);

    expect(pbsFp.canonicalTokens).toEqual(expect.arrayContaining(['cb_target', 'fed', 'inflation', 'pce']));
    expect(wralFp.canonicalTokens).toEqual(pbsFp.canonicalTokens);
    expect(yahooCanadaFp.normalizedTitle).not.toContain('canada');
    expect(yahooCanadaFp.canonicalTokens).toEqual(pbsFp.canonicalTokens);

    expect(areSemanticallyDuplicate(pbs, wral)).toBe(true);
    expect(areSemanticallyDuplicate(pbs, usNewsZh)).toBe(true);
    expect(areSemanticallyDuplicate(pbs, yahooCanada)).toBe(true);
    expect(areSemanticallyDuplicate(pbs, revisedPrint)).toBe(false);

    expect(await claimSemanticEvent('push:pce', pbs)).toBe(true);
    resetSemanticDedupCacheForTests();
    expect(await claimSemanticEvent('push:pce', wral)).toBe(false);
    expect(await claimSemanticEvent('push:pce', usNewsZh)).toBe(false);
    expect(await claimSemanticEvent('push:pce', yahooCanada)).toBe(false);
    expect(await claimSemanticEvent('push:pce', revisedPrint)).toBe(true);
  });

  it('deduplicates SK Hynix $10B AI/chip fund investment across Bloomberg, WallstreetCN, and English variants', () => {
    const bbg = {
      source: 'bloomberg',
      title: 'SK 海力士将向人工智能、半导体基金投资 100 亿美元',
    };
    const wscn = {
      source: 'wallstreetcn',
      title: 'SK海力士将于2027年向人工智能及芯片基金投资100亿美元。 投资将以现金方式进行。',
    };
    const en = {
      source: 'reuters',
      title: 'SK Hynix to invest $10 billion in AI and semiconductor fund',
    };

    expect(areSemanticallyDuplicate(bbg, wscn)).toBe(true);
    expect(areSemanticallyDuplicate(bbg, en)).toBe(true);
    expect(areSemanticallyDuplicate(wscn, en)).toBe(true);
  });

  it('does not let political Fed jawboning collide with real Fed inflation/rate news', () => {
    const jawboning = {
      source: 'wallstreetcn',
      title: '美国总统特朗普在社交平台Truth Social上发帖称：美联储才是我们最大的问题。 美联储加息很“荒谬”。',
    };
    const pceInflation = {
      source: 'google_news_macro',
      title: '雅虎财经：美联储通胀指标升至三年高位，加息可能性加大',
    };

    expect(areSemanticallyDuplicate(jawboning, pceInflation)).toBe(false);
  });

  it('deduplicates cross-source BoJ Ueda AI remarks across short surname (上田) and full name (植田和男) in Redis', async () => {
    const wscn = {
      source: 'wallstreetcn',
      title: '日本央行行长植田和男：人工智能是决定加息时机和步伐的关键因素',
    };
    const bloomberg = {
      source: 'bloomberg',
      title: '日本央行上田将人工智能视为加息时机和步伐的关键因素',
      content: '原始标题: BOJ’s Ueda Sees AI as Key Factor for Timing, Pace of Rate Hikes',
    };

    const fpWscn = buildSemanticFingerprint(wscn);
    const fpBbg = buildSemanticFingerprint(bloomberg);
    expect(fpWscn.canonicalTokens).toEqual(['ai', 'boj', 'japan', 'rate', 'rate_hike', 'ueda']);
    expect(fpBbg.canonicalTokens).toEqual(['ai', 'boj', 'japan', 'rate', 'rate_hike', 'ueda']);
    expect(fpWscn.fingerprintKey).toBe(fpBbg.fingerprintKey);

    expect(await claimSemanticEvent('push:u3', wscn)).toBe(true);
    resetSemanticDedupCacheForTests();
    expect(await claimSemanticEvent('push:u3', bloomberg)).toBe(false);
  });

  it('deduplicates cross-source BoJ AI rate-hike variants via Redis window even when one wire omits Ueda', async () => {
    const wscn = {
      source: 'wallstreetcn',
      title: '日本央行行长植田和男：人工智能是决定加息时机和步伐的关键因素',
    };
    const reuters = {
      source: 'reuters',
      title: '日本央行强调人工智能是影响加息时间表的关键因素',
      content: 'Bank of Japan highlights AI as key factor affecting rate-hike schedule   Reuters',
    };
    const distinctBojHold = {
      source: 'reuters',
      title: '日本央行维持利率不变',
    };

    expect(await claimSemanticEvent('push:u-boj', wscn)).toBe(true);

    // Simulate worker restart / separate process sharing only Redis.
    resetSemanticDedupCacheForTests();
    expect(await claimSemanticEvent('push:u-boj', reuters)).toBe(false);

    // An unrelated BoJ rate-hold story must not be suppressed.
    expect(await claimSemanticEvent('push:u-boj', distinctBojHold)).toBe(true);
  });

  it('deduplicates bilingual Stournaras ECB likely-pause previews as rate_hold without suppressing actual decisions', async () => {
    const wscn = {
      source: 'wallstreetcn',
      title: '欧洲央行管委兼希腊央行行长Stournaras：欧洲央行可能在下次会议上暂停加息。 欧洲央行无需对持续上升的通胀采取更强有力的应对措施。',
    };
    const miamiHeraldCn = {
      source: 'google_news_macro',
      title: '斯托纳拉斯称欧洲央行可能在下次会议上暂停加息 - 迈阿密先驱报',
    };
    const miamiHeraldEn = {
      source: 'google_news_macro',
      title: 'ECB likely to pause rate hikes at next meeting, Stournaras says - Miami Herald',
    };
    const actualPause = {
      source: 'reuters',
      title: '欧洲央行宣布暂停加息，维持利率不变',
    };

    for (const preview of [wscn, miamiHeraldCn, miamiHeraldEn]) {
      const fp = buildSemanticFingerprint(preview);
      expect(fp.isPreview).toBe(true);
      expect(fp.canonicalTokens).toEqual(expect.arrayContaining(['ecb', 'rate', 'rate_hold', 'stournaras']));
      expect(fp.canonicalTokens).not.toContain('rate_hike');
    }

    expect(areSemanticallyDuplicate(wscn, miamiHeraldCn)).toBe(true);
    expect(areSemanticallyDuplicate(wscn, miamiHeraldEn)).toBe(true);
    expect(areSemanticallyDuplicate(miamiHeraldCn, actualPause)).toBe(false);

    expect(await claimSemanticEvent('push:u3', wscn)).toBe(true);
    expect(await claimSemanticEvent('push:u3', miamiHeraldCn)).toBe(false);
    expect(await claimSemanticEvent('push:u3', actualPause)).toBe(true);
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

    expect(emFp.canonicalTokens).toEqual(['antitrust', 'issuer:丰原药业', 'major_shareholder', 'sec']);
    expect(shortFp.canonicalTokens).toEqual(['antitrust', 'china', 'issuer:丰原药业', 'major_shareholder', 'sec']);
    expect(noticeFp.canonicalTokens).toEqual(['antitrust', 'china', 'issuer:丰原药业', 'major_shareholder', 'sec']);
    expect(otherFp.canonicalTokens).toEqual(['antitrust', 'china', 'issuer:海天瑞声', 'major_shareholder', 'sec']);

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

  it('deduplicates court restructuring approvals and CSRC penalty notices per issuer without merging distinct issuers', async () => {
    const emRestructure = {
      source: 'eastmoney',
      title: '*ST华幸：重整计划获法院裁定批准',
    };
    const wscnRestructure = {
      source: 'wallstreetcn',
      title: '*ST华幸：公司及六家子公司重整计划获法院裁定批准',
    };
    const otherRestructure = {
      source: 'eastmoney',
      title: '*ST金科：重整计划获法院裁定批准',
    };

    expect(buildSemanticFingerprint(emRestructure).canonicalTokens).toEqual([
      'court_approval',
      'issuer:*st华幸',
      'restructuring',
    ]);
    expect(areSemanticallyDuplicate(emRestructure, wscnRestructure)).toBe(true);
    expect(areSemanticallyDuplicate(emRestructure, otherRestructure)).toBe(false);

    expect(await claimSemanticEvent('push:u3', emRestructure)).toBe(true);
    expect(await claimSemanticEvent('push:u3', wscnRestructure)).toBe(false);
    expect(await claimSemanticEvent('push:u3', otherRestructure)).toBe(true);

    const smPenalty = {
      source: 'eastmoney',
      title: '神马股份：收到证监会行政处罚事先告知书',
    };
    const smPenaltyVariant = {
      source: 'wallstreetcn',
      title: '神马股份：收到证监会《行政处罚事先告知书》',
    };
    const otherPenalty = {
      source: 'eastmoney',
      title: '海越股份：收到证监会行政处罚事先告知书',
    };

    expect(buildSemanticFingerprint(smPenalty).canonicalTokens).toEqual([
      'issuer:神马股份',
      'penalty',
      'sec',
    ]);
    expect(areSemanticallyDuplicate(smPenalty, smPenaltyVariant)).toBe(true);
    expect(areSemanticallyDuplicate(smPenalty, otherPenalty)).toBe(false);

    expect(await claimSemanticEvent('push:u4', smPenalty)).toBe(true);
    expect(await claimSemanticEvent('push:u4', smPenaltyVariant)).toBe(false);
    expect(await claimSemanticEvent('push:u4', otherPenalty)).toBe(true);
  });

  it('aligns bilingual gold and Fed rate-hike headlines via canonical gold token', () => {
    const cnGold = buildSemanticFingerprint({
      source: 'reuters',
      title: '美联储加息押注金价下跌 1%，美元坚挺承压',
    });
    const enGold = buildSemanticFingerprint({
      source: 'cnbc',
      title: 'Gold dips 1% on Fed rate hike bets, firm dollar',
    });
    expect(cnGold.canonicalTokens).toEqual(expect.arrayContaining(['fed', 'gold', 'rate', 'rate_hike']));
    expect(enGold.canonicalTokens).toEqual(expect.arrayContaining(['fed', 'gold', 'rate', 'rate_hike']));
    expect(areSemanticallyDuplicate(cnGold, enGold)).toBe(true);
  });

  it('deduplicates bilingual military-strike variants on Cuba across sources while preserving distinct conflicts', async () => {
    const first = {
      source: 'wallstreetcn',
      market: 'macro' as const,
      title: '特朗普称美军袭击古巴',
    };
    const variants = [
      {
        source: 'cnbc',
        market: 'us' as const,
        title: '特朗普称美国对古巴发动“精确打击”',
      },
      {
        source: 'wallstreetcn',
        market: 'macro' as const,
        title: '特朗普在海湖庄园下令打击古巴。（央视新闻）',
      },
      {
        source: 'wallstreetcn',
        market: 'macro' as const,
        title: '美媒称特朗普在海湖庄园指挥对古巴军事打击',
      },
      {
        source: 'wallstreetcn',
        market: 'macro' as const,
        title: '特朗普称已摧毁哈瓦那港的军事设施和海军造船厂。（新华社）',
      },
      {
        source: 'ft',
        market: 'macro' as const,
        title: 'Trump launches precision strikes on Cuba',
      },
      {
        source: 'reuters',
        market: 'macro' as const,
        title: 'US military strikes Cuban naval facilities in Havana',
      },
      {
        source: 'wsj',
        market: 'us' as const,
        title: '特朗普对古巴的军事攻击',
      },
    ];

    const fp = buildSemanticFingerprint(first);
    expect(fp.canonicalTokens).toEqual(expect.arrayContaining(['cuba', 'trump', 'us', 'war']));

    expect(await claimSemanticEvent('push:u-geo', first)).toBe(true);
    for (const variant of variants) {
      expect(areSemanticallyDuplicate(first, variant)).toBe(true);
      expect(await claimSemanticEvent('push:u-geo', variant)).toBe(false);
    }

    // Distinct geopolitical theater or trade tariff event must not be suppressed.
    const distinctConflict = {
      source: 'reuters',
      market: 'macro' as const,
      title: 'Israel launches air strikes against Iran military targets',
    };
    const distinctTariff = {
      source: 'bloomberg',
      market: 'macro' as const,
      title: '特朗普宣布对中国进口商品加征60%关税',
    };
    expect(areSemanticallyDuplicate(first, distinctConflict)).toBe(false);
    expect(areSemanticallyDuplicate(first, distinctTariff)).toBe(false);
    expect(await claimSemanticEvent('push:u-geo', distinctConflict)).toBe(true);
    expect(await claimSemanticEvent('push:u-geo', distinctTariff)).toBe(true);
  });
});
