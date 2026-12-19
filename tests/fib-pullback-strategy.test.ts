import type { Candlestick } from '../src/services/market-data/types';
import {
  buildWeeklyIndex,
  createSymbolContext,
  DEFAULT_FIB_PULLBACK_CONFIG,
  evaluateFibPullback,
  findFibPullback,
  WeeklyIndicatorCache,
  weekKey,
} from '../src/services/quant/fib-pullback-strategy';
import { replayFibPullback } from '../src/services/quant/fib-pullback-replay';
import { InMemoryPaperAccountStore, PaperTrader } from '../src/services/quant/paper-trader';

const DAY = 86400;
// 2018-01-01 是周一
const START = Date.parse('2018-01-01T14:30:00Z') / 1000;

/** 生成交易日（跳过周末）K 线 */
function makeBars(closes: number[]): Candlestick[] {
  const bars: Candlestick[] = [];
  let t = START;
  for (const close of closes) {
    while ([0, 6].includes(new Date(t * 1000).getUTCDay())) t += DAY;
    bars.push({ timestamp: t, open: close, high: close * 1.005, low: close * 0.995, close, volume: 1e6 });
    t += DAY;
  }
  return bars;
}

/**
 * 长期慢牛（周线多头）→ 一段 30% 上涨 → 回落到 ~61.8% → 反弹出 MACD 金叉。
 */
function scenario(): number[] {
  const closes: number[] = [];
  for (let i = 0; i < 900; i++) closes.push(50 + i * 0.03 + Math.sin(i / 15) * 0.8); // ~3.5 年慢牛
  const base = closes[closes.length - 1];
  for (let i = 1; i <= 60; i++) closes.push(base * (1 + 0.35 * i / 60)); // 上涨 35%
  const top = closes[closes.length - 1];
  const target = top - (top - base) * 0.55;
  for (let i = 1; i <= 8; i++) closes.push(top - (top - target) * i / 8); // 快速回踩到 ~55%
  const bottom = closes[closes.length - 1];
  for (let i = 1; i <= 15; i++) closes.push(bottom * (1 + 0.02 * i)); // V 形反弹
  for (let i = 1; i <= 60; i++) closes.push(bottom * 1.3 * (1 + 0.004 * i));
  return closes;
}

describe('fib pullback strategy', () => {
  it('groups trading days by Monday-based weeks', () => {
    const bars = makeBars(Array.from({ length: 10 }, (_, i) => 10 + i));
    const idx = buildWeeklyIndex(bars);
    expect(idx.weekEnd).toEqual([4, 9]);
    expect(weekKey(bars[0].timestamp)).toBe(weekKey(bars[4].timestamp));
    expect(weekKey(bars[4].timestamp)).not.toBe(weekKey(bars[5].timestamp));
  });

  it('weekly state at a week end equals the completed-week state (no lookahead)', () => {
    const bars = makeBars(scenario());
    const cache = new WeeklyIndicatorCache(bars, buildWeeklyIndex(bars), DEFAULT_FIB_PULLBACK_CONFIG);
    const idx = buildWeeklyIndex(bars);
    const endOfWeek10 = idx.weekEnd[10];
    const a = cache.stateAt(endOfWeek10);
    const b = cache.lastCompletedAt(endOfWeek10 + 1);
    expect(b).not.toBeNull();
    expect(b!.emaFast).toBeCloseTo(a.emaFast, 10);
    // 修改未来数据不影响过去状态
    const mutated = bars.map((bar, i) => i > endOfWeek10 ? { ...bar, close: bar.close * 3, high: bar.high * 3 } : bar);
    const cache2 = new WeeklyIndicatorCache(mutated, buildWeeklyIndex(mutated), DEFAULT_FIB_PULLBACK_CONFIG);
    expect(cache2.stateAt(endOfWeek10).histogram).toBeCloseTo(a.histogram, 10);
  });

  it('detects a 50-61.8% pullback and rejects a break of 78.6%', () => {
    const closes = scenario();
    const bars = makeBars(closes);
    const bottomIndex = 900 + 60 + 8 - 1;
    const swing = findFibPullback(bars, bottomIndex + 3, DEFAULT_FIB_PULLBACK_CONFIG);
    expect(swing).not.toBeNull();
    expect(swing!.touched).toBe('50');
    expect(swing!.pullbackLowIndex).toBe(bottomIndex);
    expect(swing!.pullbackLow).toBeLessThan(swing!.level50 * 1.015);

    const deep = [...closes.slice(0, 960)];
    const top = deep[deep.length - 1], base = closes[899];
    for (let i = 1; i <= 8; i++) deep.push(top - (top - base) * 0.9 * i / 8);
    for (let i = 1; i <= 5; i++) deep.push(deep[deep.length - 1] * 1.01);
    expect(findFibPullback(makeBars(deep), deep.length - 1, DEFAULT_FIB_PULLBACK_CONFIG)).toBeNull();
  });

  it('emits a signal only on a daily MACD golden cross after the pullback', () => {
    const bars = makeBars(scenario());
    const ctx = createSymbolContext(bars);
    const config = { ...DEFAULT_FIB_PULLBACK_CONFIG, useChipFilter: false };
    const hits = bars.map((_, i) => evaluateFibPullback(ctx, i, config)).filter(Boolean);
    expect(hits.length).toBeGreaterThanOrEqual(1);
    const hit = hits.find(h => h!.index > 967)!;
    expect(hit).toBeDefined();
    expect(hit.weekly.emaFast).toBeGreaterThan(hit.weekly.emaSlow);
    expect(hit.weekly.histogram).toBeGreaterThan(0);
    expect(hit.stopPrice).toBeLessThan(hit.close);
    expect(hit.targetPrice).toBeGreaterThan(hit.swing.high);
  });

  it('replays signals into a paper account with next-open entries and SL/TP', async () => {
    const bars = makeBars(scenario());
    const trader = new PaperTrader(new InMemoryPaperAccountStore());
    const result = await replayFibPullback(trader, [{ symbol: 'TEST.US', market: 'us', bars }], {
      userId: 'u1', strategy: { useChipFilter: false }, positionPct: 0.5,
    });
    const buys = result.trades.filter(t => t.side === 'buy');
    expect(buys.length).toBeGreaterThanOrEqual(1);
    const signal = result.signals.find(s => s.action === 'entered')!;
    const signalIdx = bars.findIndex(b => new Date(b.timestamp * 1000).toISOString().slice(0, 10) === signal.date);
    expect(buys[0].timestamp).toBe(bars[signalIdx + 1].timestamp);
    expect(buys[0].referencePrice).toBe(bars[signalIdx + 1].open);
    expect(result.account.positions).toHaveLength(0);
    expect(result.trades.filter(t => t.side === 'sell')).toHaveLength(buys.length);
  });
});
