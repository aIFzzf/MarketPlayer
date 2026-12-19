import { analyzeNewsImpact, formatNewsPushBody } from '../src/services/news/impact-analyzer';

describe('News impact analyzer & push formatter', () => {
  it('separates objective event, bearish direction analysis, and impacted stocks for US-China Nvidia news', () => {
    const item = {
      title: '[VIP·特朗普] 特朗普和习近平准备再次会面，因为英伟达的影响给美中关系留下了更加崎岖的道路',
      source: 'vip_social',
      market: 'macro' as const,
      symbols: [],
    };
    const impact = analyzeNewsImpact(item);
    expect(impact.event).toContain('特朗普和习近平准备再次会面');
    expect(impact.direction).toBe('bearish');
    expect(impact.directionLabel).toContain('偏空');
    expect(impact.symbols).toEqual(expect.arrayContaining(['NVDA.US', 'SOXX.US', 'KWEB.US', '9988.HK']));

    const body = formatNewsPushBody(item);
    expect(body).toContain('【权威来源】');
    expect(body).toContain('【核心事件】');
    expect(body).toContain('【方向与影响】偏空');
    expect(body).toContain('【涉及标的】');
    expect(body).toContain('NVDA.US');
  });

  it('detects bullish rate-cut macro news and maps bond/equity/gold symbols', () => {
    const item = {
      title: '美联储释放鸽派信号，市场押注下次议息会议提前降息',
      source: 'bloomberg',
      market: 'macro' as const,
      symbols: [],
    };
    const impact = analyzeNewsImpact(item);
    expect(impact.direction).toBe('bullish');
    expect(impact.directionLabel).toContain('偏多');
    expect(impact.symbols).toEqual(expect.arrayContaining(['TLT.US', 'SPY.US', 'QQQ.US', 'GC=F']));
  });

  it('honors AI analysis sentiment and impact text when provided', () => {
    const item = {
      title: 'FOMC 经济预测摘要，2026 年 12 月',
      source: 'vip_social',
      market: 'macro' as const,
      symbols: ['SPY.US'],
    };
    const impact = analyzeNewsImpact(item, {
      sentiment: 'negative',
      summary: '点阵图上移显示高利率维持更久',
      impact: '短端利率走高，成长股估值承压',
    });
    expect(impact.direction).toBe('bearish');
    expect(impact.analysis).toBe('短端利率走高，成长股估值承压');
    expect(impact.symbols).toContain('SPY.US');
  });

  it('avoids false positives for sec, war, and strike outside crypto/geopolitical contexts', () => {
    const secFiling = analyzeNewsImpact({
      title: 'Apple files annual report with SEC in 5 sec turnaround',
      source: 'bloomberg',
      market: 'us',
      symbols: [],
    });
    expect(secFiling.symbols).toContain('AAPL.US');
    expect(secFiling.symbols).not.toContain('BTC-USD');

    const strikeDeal = analyzeNewsImpact({
      title: 'Apple and supplier strike a deal at $200 strike price',
      source: 'bloomberg',
      market: 'us',
      symbols: [],
    });
    expect(strikeDeal.symbols).not.toContain('CL=F');
    expect(strikeDeal.direction).toBe('bullish');

    const priceWar = analyzeNewsImpact({
      title: 'EV price war intensifies for Tesla',
      source: 'bloomberg',
      market: 'us',
      symbols: [],
    });
    expect(priceWar.symbols).not.toContain('CL=F');
    expect(priceWar.direction).toBe('bearish');

    const airstrike = analyzeNewsImpact({
      title: 'Missile strike disrupts Middle East shipping',
      source: 'bloomberg',
      market: 'macro',
      symbols: [],
    });
    expect(airstrike.symbols).toContain('CL=F');
    expect(airstrike.direction).toBe('bearish');
  });

  it('ignores Google News RSS HTML URLs and aggregator labels so macro/commodity news is not tagged GOOGL.US', () => {
    const fedImpact = analyzeNewsImpact({
      title: '美联储威廉姆斯表示需要进一步加息以抑制通胀 - 雅虎财经',
      content: '<a href="https://news.google.com/rss/articles/CBMilwFBVV?oc=5" target="_blank">Fed’s Williams Says More Rate Hikes Needed to Curb Inflation</a>&nbsp;&nbsp;<font color="#6f6f6f">Yahoo Finance</font>\n\n原始标题: Fed’s Williams Says More Rate Hikes Needed to Curb Inflation - Yahoo Finance',
      source: 'google_news_macro',
      market: 'macro',
      symbols: [],
    });
    expect(fedImpact.symbols).not.toContain('GOOGL.US');
    expect(fedImpact.symbols).toEqual(expect.arrayContaining(['TLT.US', 'SPY.US', 'QQQ.US', 'GC=F']));
    expect(fedImpact.direction).toBe('bearish');

    const commodityImpact = analyzeNewsImpact({
      title: '巴西商品贸易商获得新工具来抵御农场违约 - Google News',
      content: '<a href="https://news.google.com/rss/articles/CBMitAFBVV?oc=5" target="_blank">Brazil Commodity Traders Get New Tool to Fend Off Farm Defaults</a>&nbsp;&nbsp;<font color="#6f6f6f">Bloomberg.com</font>',
      source: 'bloomberg',
      market: 'macro',
      symbols: [],
    });
    expect(commodityImpact.symbols).not.toContain('GOOGL.US');
    expect(commodityImpact.symbols).toEqual(expect.arrayContaining(['SPY.US', 'QQQ.US', 'GC=F']));

    const realGoogleImpact = analyzeNewsImpact({
      title: 'Alphabet beats quarterly earnings on strong Google Cloud growth',
      content: '<a href="https://news.google.com/rss/articles/CBMi123?oc=5">Alphabet beats earnings</a>',
      source: 'google_news',
      market: 'us',
      symbols: [],
    });
    expect(realGoogleImpact.symbols).toContain('GOOGL.US');
    expect(realGoogleImpact.direction).toBe('bullish');
  });

  it('classifies rate and tariff hikes as bearish while keeping rate cuts and target upgrades bullish', () => {
    const cnRateHike = analyzeNewsImpact({
      title: '菲律宾央行上调关键利率25个基点至5.750%，符合市场预期。',
      source: 'wallstreetcn',
      market: 'macro',
      symbols: [],
    });
    expect(cnRateHike.direction).toBe('bearish');
    expect(cnRateHike.directionLabel).toContain('偏空');

    const enRateHike = analyzeNewsImpact({
      title: 'Central bank raises key interest rate by 25 bps to curb inflation',
      source: 'reuters',
      market: 'macro',
      symbols: [],
    });
    expect(enRateHike.direction).toBe('bearish');

    const tariffHike = analyzeNewsImpact({
      title: '美国宣布上调部分进口商品关税',
      source: 'wsj',
      market: 'macro',
      symbols: [],
    });
    expect(tariffHike.direction).toBe('bearish');

    const cnRateCut = analyzeNewsImpact({
      title: '央行宣布下调基准利率25个基点',
      source: 'wallstreetcn',
      market: 'macro',
      symbols: [],
    });
    expect(cnRateCut.direction).toBe('bullish');

    const analystUpgrade = analyzeNewsImpact({
      title: '高盛上调英伟达目标价至160美元',
      source: 'bloomberg',
      market: 'us',
      symbols: [],
    });
    expect(analystUpgrade.direction).toBe('bullish');
    expect(analystUpgrade.symbols).toContain('NVDA.US');
  });
});
