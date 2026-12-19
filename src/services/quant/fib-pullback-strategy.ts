/**
 * 周线趋势 + 日线斐波那契回踩策略（纯函数，无 I/O）。
 *
 * 选股条件（全部只使用 index 当日及之前的数据，无未来函数）：
 *   周线
 *     W1. EMA20 位于 EMA120 之上（"上穿"后保持多头排列）
 *     W2. 周 MACD 能量柱（histogram = 2*(DIF-DEA)）> 0
 *     W3. 筹码尽量单峰且价格位于主峰一侧（上方）——默认作为过滤条件，可关闭
 *   日线
 *     D1. 近期一段上涨波段（swing low → swing high），之后回踩到 50% ~ 61.8% 斐波那契区间
 *     D2. 回踩之后日 MACD 金叉（DIF 上穿 DEA）
 *
 * 当周的周线由「已完成的周 + 当周截至当日的部分周」组成，与实盘看图一致。
 */
import type { Candlestick } from '../market-data/types';
import { calculateChipDistribution } from '../indicators/chip-distribution';

export interface FibPullbackConfig {
  weeklyFastEma: number;
  weeklySlowEma: number;
  /** 周线最少根数（EMA120 需要足够预热） */
  minWeeklyBars: number;
  /** 寻找上涨波段的回看交易日数 */
  swingLookback: number;
  /** 波段最小涨幅，过滤噪音 */
  minSwingPct: number;
  /** 回踩触及区间的容差（相对价格） */
  fibTolerancePct: number;
  /** 回踩后 N 个交易日内出现 MACD 金叉才有效 */
  crossWithinDays: number;
  /** 周 MACD「能量」口径：histogram=能量柱>0（默认）；dif=DIF 在零轴上方 */
  weeklyMacdMode: 'histogram' | 'dif';
  /** 是否启用筹码过滤 */
  useChipFilter: boolean;
  /** 筹码计算的日线窗口 */
  chipLookback: number;
  /** 主峰 ±band 内筹码占比下限（单峰程度） */
  chipPeakBandPct: number;
  minChipPeakShare: number;
  /** 上次研究的严格口径。默认保持原策略的当周估计、宽区间及峰值容差。 */
  completedWeeksOnly?: boolean;
  exactNodesAndAbovePeak?: boolean;
}

export const DEFAULT_FIB_PULLBACK_CONFIG: FibPullbackConfig = {
  weeklyFastEma: 20,
  weeklySlowEma: 120,
  minWeeklyBars: 130,
  swingLookback: 120,
  minSwingPct: 15,
  fibTolerancePct: 1.5,
  crossWithinDays: 10,
  weeklyMacdMode: 'histogram',
  useChipFilter: true,
  chipLookback: 250,
  chipPeakBandPct: 10,
  minChipPeakShare: 0.45,
};

export interface WeeklyState {
  emaFast: number;
  emaSlow: number;
  dif: number;
  dea: number;
  histogram: number;
  weekCount: number;
}

export interface FibSwing {
  lowIndex: number;
  highIndex: number;
  low: number;
  high: number;
  level50: number;
  level618: number;
  level786: number;
  /** 波段高点之后的最低点 */
  pullbackLow: number;
  pullbackLowIndex: number;
  /** 回踩触及的斐波那契节点 */
  touched: '50' | '61.8';
}

export interface ChipCheck {
  pass: boolean;
  peakPrice: number;
  peakShare: number;
  profitRatio: number;
  concentration70: number;
}

export interface FibPullbackSignal {
  index: number;
  timestamp: number;
  close: number;
  weekly: WeeklyState;
  swing: FibSwing;
  chip: ChipCheck | null;
  /** 建议止损价：回踩低点下方 1%（不低于 78.6% 下方） */
  stopPrice: number;
  /** 建议止盈价：波段 127.2% 扩展 */
  targetPrice: number;
}

/** 以周一为一周起点的周编号（Yahoo 日线时间戳为秒） */
export function weekKey(timestampSec: number): number {
  return Math.floor((Math.floor(timestampSec / 86400) + 3) / 7);
}

/**
 * 预计算每个日线 index 所在周的起始 index，以及每周的收盘价（按已完成周）。
 */
export interface WeeklyIndex {
  /** 第 w 周最后一个交易日的日线 index */
  weekEnd: number[];
  /** 日线 index → 周序号 */
  weekOf: number[];
}

export function buildWeeklyIndex(bars: readonly Candlestick[]): WeeklyIndex {
  const weekEnd: number[] = [];
  const weekOf: number[] = [];
  let lastKey: number | null = null;
  bars.forEach((bar, index) => {
    const key = weekKey(bar.timestamp);
    if (key !== lastKey) {
      weekEnd.push(index);
      lastKey = key;
    } else {
      weekEnd[weekEnd.length - 1] = index;
    }
    weekOf.push(weekEnd.length - 1);
  });
  return { weekEnd, weekOf };
}

/**
 * 增量周线指标：EMA 与 MACD 都是递推，已完成周的状态可缓存，
 * 当周部分周只在缓存基础上多走一步。
 */
export class WeeklyIndicatorCache {
  private readonly completed: Array<{ emaFast: number; emaSlow: number; ema12: number; ema26: number; dea: number }> = [];

  constructor(
    private readonly bars: readonly Candlestick[],
    private readonly weekly: WeeklyIndex,
    private readonly config: FibPullbackConfig,
  ) {}

  private step(prev: { emaFast: number; emaSlow: number; ema12: number; ema26: number; dea: number } | undefined, close: number) {
    if (!prev) return { emaFast: close, emaSlow: close, ema12: close, ema26: close, dea: 0, dif: 0 };
    const k = (n: number) => 2 / (n + 1);
    const emaFast = prev.emaFast + (close - prev.emaFast) * k(this.config.weeklyFastEma);
    const emaSlow = prev.emaSlow + (close - prev.emaSlow) * k(this.config.weeklySlowEma);
    const ema12 = prev.ema12 + (close - prev.ema12) * k(12);
    const ema26 = prev.ema26 + (close - prev.ema26) * k(26);
    const dif = ema12 - ema26;
    const dea = prev.dea + (dif - prev.dea) * k(9);
    return { emaFast, emaSlow, ema12, ema26, dea, dif };
  }

  /** index 当日可见的周线状态（当周为截至 index 的部分周） */
  stateAt(index: number): WeeklyState {
    const week = this.weekly.weekOf[index];
    while (this.completed.length < week) {
      const w = this.completed.length;
      const s = this.step(this.completed[w - 1], this.bars[this.weekly.weekEnd[w]].close);
      this.completed.push({ emaFast: s.emaFast, emaSlow: s.emaSlow, ema12: s.ema12, ema26: s.ema26, dea: s.dea });
    }
    const s = this.step(this.completed[week - 1], this.bars[index].close);
    return { emaFast: s.emaFast, emaSlow: s.emaSlow, dif: s.dif, dea: s.dea, histogram: 2 * (s.dif - s.dea), weekCount: week + 1 };
  }

  /** index 是否为所在周最后一个交易日（数据末尾的未完成周也视为周末，仅影响最后一根） */
  isWeekEnd(index: number): boolean {
    return this.weekly.weekEnd[this.weekly.weekOf[index]] === index;
  }

  /** 最近一根已完成周的状态（用于离场判断，避免周中噪音） */
  lastCompletedAt(index: number): WeeklyState | null {
    const week = this.weekly.weekOf[index];
    const isWeekEnd = this.weekly.weekEnd[week] === index;
    const target = isWeekEnd ? week : week - 1;
    if (target < 0) return null;
    return this.stateAt(this.weekly.weekEnd[target]);
  }
}

/** 日线 MACD 序列（与 indicators/macd.ts 口径一致：EMA 以首根收盘价播种） */
export function dailyMacdDelta(bars: readonly Candlestick[]): number[] {
  let fast = bars[0]?.close ?? 0;
  let slow = fast;
  let dea = 0;
  return bars.map(bar => {
    fast += (bar.close - fast) * 2 / 13;
    slow += (bar.close - slow) * 2 / 27;
    const dif = fast - slow;
    dea += (dif - dea) * 2 / 10;
    return dif - dea;
  });
}

export function isGoldenCross(delta: readonly number[], index: number): boolean {
  return index > 0 && delta[index] > 0 && delta[index - 1] <= 0;
}

/**
 * 在 [index - lookback, index] 内找上涨波段并检查回踩。
 * 波段高点 = 窗口内最高价（且至少在 3 个交易日前，留出回踩空间）；
 * 波段低点 = 高点之前窗口内的最低价。
 */
export function findFibPullback(
  bars: readonly Candlestick[], index: number, config: FibPullbackConfig,
): FibSwing | null {
  const start = Math.max(0, index - config.swingLookback);
  let highIndex = -1;
  for (let i = start; i <= index; i++) if (highIndex < 0 || bars[i].high >= bars[highIndex].high) highIndex = i;
  if (highIndex < 0 || index - highIndex < 3) return null;
  let lowIndex = -1;
  for (let i = start; i < highIndex; i++) if (lowIndex < 0 || bars[i].low <= bars[lowIndex].low) lowIndex = i;
  if (lowIndex < 0) return null;
  const high = bars[highIndex].high;
  const low = bars[lowIndex].low;
  if ((high / low - 1) * 100 < config.minSwingPct) return null;
  const range = high - low;
  const level50 = high - range * 0.5;
  const level618 = high - range * 0.618;
  const level786 = high - range * 0.786;
  let pullbackLowIndex = highIndex + 1;
  for (let i = highIndex + 1; i <= index; i++) if (bars[i].low <= bars[pullbackLowIndex].low) pullbackLowIndex = i;
  const pullbackLow = bars[pullbackLowIndex].low;
  const tol = config.fibTolerancePct / 100;
  // 必须触及 50% 节点附近，且不能有效跌破 78.6%（收盘价）
  if (pullbackLow > level50 * (1 + tol)) return null;
  for (let i = highIndex + 1; i <= index; i++) if (bars[i].close < level786) return null;
  const touched: FibSwing['touched'] = pullbackLow <= level618 * (1 + tol) ? '61.8' : '50';
  return { lowIndex, highIndex, low, high, level50, level618, level786, pullbackLow, pullbackLowIndex, touched };
}

/**
 * 筹码单峰一侧：主峰 ±band 内筹码占比足够高（单峰），且当前价在主峰之上（获利盘托底）。
 */
export function checkChipSinglePeak(
  bars: readonly Candlestick[], index: number, config: FibPullbackConfig,
): ChipCheck {
  const window = bars.slice(Math.max(0, index - config.chipLookback + 1), index + 1);
  const dist = calculateChipDistribution(window, undefined, 80);
  const close = bars[index].close;
  if (!dist.bins.length) return { pass: false, peakPrice: 0, peakShare: 0, profitRatio: 0, concentration70: 0 };
  // 平滑后找主峰
  const smooth = dist.bins.map((_, i) => {
    let sum = 0, n = 0;
    for (let j = Math.max(0, i - 2); j <= Math.min(dist.bins.length - 1, i + 2); j++) { sum += dist.bins[j].weight; n++; }
    return sum / n;
  });
  let peak = 0;
  smooth.forEach((w, i) => { if (w > smooth[peak]) peak = i; });
  const peakPrice = dist.bins[peak].price;
  const band = config.chipPeakBandPct / 100;
  const peakShare = dist.bins.reduce((sum, bin) => sum + (Math.abs(bin.price / peakPrice - 1) <= band ? bin.weight : 0), 0);
  const pass = peakShare >= config.minChipPeakShare && close >= peakPrice * (1 - band / 2);
  return { pass, peakPrice, peakShare, profitRatio: dist.profitRatio, concentration70: dist.concentration70 };
}

export interface SymbolContext {
  bars: readonly Candlestick[];
  weekly: WeeklyIndicatorCache;
  macdDelta: number[];
}

export function createSymbolContext(bars: readonly Candlestick[], config: FibPullbackConfig = DEFAULT_FIB_PULLBACK_CONFIG): SymbolContext {
  return { bars, weekly: new WeeklyIndicatorCache(bars, buildWeeklyIndex(bars), config), macdDelta: dailyMacdDelta(bars) };
}

/** 评估 index 当日收盘后是否出现入场信号 */
export function evaluateFibPullback(
  ctx: SymbolContext, index: number, config: FibPullbackConfig = DEFAULT_FIB_PULLBACK_CONFIG,
): FibPullbackSignal | null {
  const { bars } = ctx;
  if (!isGoldenCross(ctx.macdDelta, index)) return null; // D2（最便宜，先过滤）
  const weekly = config.completedWeeksOnly ? ctx.weekly.lastCompletedAt(index) : ctx.weekly.stateAt(index);
  if (!weekly || weekly.weekCount < config.minWeeklyBars) return null;
  if (!(weekly.emaFast > weekly.emaSlow)) return null; // W1
  if (!((config.weeklyMacdMode === 'dif' ? weekly.dif : weekly.histogram) > 0)) return null; // W2
  const swing = findFibPullback(bars, index, config); // D1
  if (!swing) return null;
  if (config.exactNodesAndAbovePeak && ![swing.level50, swing.level618].some(level =>
    Math.abs(swing.pullbackLow / level - 1) <= config.fibTolerancePct / 100)) return null;
  if (index - swing.pullbackLowIndex > config.crossWithinDays) return null;
  if (bars[index].close <= swing.level786) return null;
  let chip: ChipCheck | null = null;
  if (config.useChipFilter) {
    chip = checkChipSinglePeak(bars, index, config); // W3
    if (!chip.pass || (config.exactNodesAndAbovePeak && bars[index].close < chip.peakPrice)) return null;
  }
  const stopPrice = Math.max(swing.pullbackLow * 0.99, swing.level786 * 0.98);
  const targetPrice = swing.high + (swing.high - swing.low) * 0.272;
  return { index, timestamp: bars[index].timestamp, close: bars[index].close, weekly, swing, chip, stopPrice, targetPrice };
}
