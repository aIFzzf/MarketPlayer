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
    expect(body).toContain('【事件】');
    expect(body).toContain('【方向分析】偏空');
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
});
