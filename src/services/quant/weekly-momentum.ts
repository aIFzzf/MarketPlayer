/** 周末选股。用日线判断回调后的动能恢复，用已收周线决定能否继续持有。 */
import type { Candlestick } from '../market-data/types';
import type { BacktestSignal } from './backtest-registry';
import { PersistenceMode, persistenceAt, persistenceScore } from './momentum-persistence';
import type { MembershipPolicy } from './momentum-eligibility';
import type { RateQuote } from './momentum-cash';
import type { CoMovement, OrderDiversity, CloseAllocation, GainsBudget } from './momentum-diversify';
import type { VolReading, VolGuard } from './momentum-volatility';
import type { Distribution } from './momentum-income';
import type { ReserveRules, FundSnapshot } from './momentum-reserves';
import { validateBars } from './backtest';
import {
  buildWeeklyIndex, checkChipSinglePeak, createSymbolContext, DEFAULT_FIB_PULLBACK_CONFIG as fib,
  evaluateFibPullback, findFibPullback, isGoldenCross, weekKey,
} from './fib-pullback-strategy';

export interface MomentumRules {
  /** Research-only, separate SHV cash sleeve in the same simulated account. */
  cashSweep?: boolean;
  /**
   * Decoupled low-friction cash sweep overlay (`max(0, Rf - spreadBps/100)` daily compounded).
   * Strictly isolated from `holdings.cash`, trade sizing, stock stops, and T+3/T+2/T+1 lockup
   * so pure 0%-cash curves and signals have zero drift.
   */
  lowFrictionCashSweep?: { spreadBps: number };
  consistentMomentum?: boolean;
  rangeHalf?: boolean;
  releaseFunds?: boolean;
  leaderSeats?: number;
  rotateWeak?: boolean;
  winnerGrace?: boolean;
  expandBudget?: boolean;
  leaderRelease?: boolean;
  restoreWinner?: boolean;
  dynamicGain?: boolean;
  breadthMomentum?: boolean;
  marginalRelease?: boolean;
  weakRangeOnly?: boolean;
  pooledStockPct?: number;
  trendVolCut?: boolean;
  equalRiskCap?: boolean;
  sourceCap?: boolean;
  sectorStrength?: boolean;
  qualityPenalty?: boolean;
  confirmGain?: boolean;
  /** Weekly equity budget. Cash funds do not count as stocks. */
  dynamicStocks?: { normalPct:number; recoveryPct:number; confirmWeeks:number };
  /** Optional HT weekly exit research. The base stop and forced exits always take priority. */
  exitOverlay?: 'range' | 'reversal' | 'combined';
  /** 100 = gross, 70 = sensitivity with a 30% haircut. Absent retains the original price-only comparison. */
  payoutPct?: number;
  /** New stock orders only. This is a restriction of the research universe, not a historical index fund. */
  membership?: MembershipPolicy;
  cashSpreadBps?: number;
  volGuard?: VolGuard;
  orderDiversity?: OrderDiversity;
  closingBudget?: CloseAllocation;
  gainsBudget?: GainsBudget;
  weightHistory?: { weeks: number; thresholdPct: number };
  /** Recheck only positions that survived the weekly exit rules. Never top up on normalization. */
  holdingRisk?: { cadence: 'week' | 'month'; kind: 'basket' | 'pair' | 'both' };
  /** Maximum entry exposure to a basket of projected stock positions. */
  basketBudget?: { days: 63 | 126; pct: number; weights?: 'nominal' | 'capped' | 'root';
    combine?: 'mean' | 'max' | 'rms' };
  /** Ex-post audit sensitivity. Never include as a tradable signal. */
  cleanLookback?: 21 | 63 | 253;
  cleanSeverity?: 'all' | 'severe' | 'limited';
  maxAdvPct?: number;
  /** Weekly gross exposure ceiling based on the realized account return series. */
  accountVol?: { days: 10 | 21 | 42 | 63; targetPct: number; squared?: boolean; entryOnly?: boolean };
  rankBy?: PersistenceMode;
  confirmation?: {
    contractBonus?: number; growthWeight?: number; coolingOnly?: boolean;
    noContraction?: number; crowded?: { over: number; factor: number };
    histogramBonus?: number;
    /** Fixed ex-ante guard band. It is identical across stocks and dates and uses no vendor flags. */
    minUpSharePct?: number;
  };
  reserve?: ReserveRules;
  entry: 'fib' | 'recovery' | 'trend' | 'original';
  volume: 'confirm' | 'bonus' | 'off' | 'chip';
  exitWeeks: number;
  /** SPY 收盘低于周 EMA20 时，仅缩短已弱于自身周 EMA20 的股票的退出确认时间。 */
  weakExitWeeks?: number;
  /** 仅在股价已跌破周 EMA20 且指定动量转弱时，缩短退出确认时间。 */
  fadingExit?: { weeks: number; indicator: 'half' | 'quarter' | 'year' | 'histogram' };
  marketFilter: boolean;
  /** 大盘尚低于周 EMA20 时，如收复指定日均线则允许较早恢复新仓。 */
  marketRecovery?: { above: 20 | 50 | 100; factor: number };
  entryMarketTrend?: 'sma200' | 'sma50Above200' | 'both';
  /** 只对信号日新订单生效。指数单月波动偏高或上涨过快时降低风险。 */
  marketEntry?: { volPct?: number; risePct?: number; factor: number };
  /** 周末大盘中长期涨幅非正或组合仍处于回撤期时，压低新仓规模。 */
  reentryRisk?: { days?: 126 | 200 | 252; drawdownPct?: number; factor: number };
  stopLossPct: number;
  /** 用信号日的波动确定保护幅度，买入后不再放宽。stopLossPct 作为上限。 */
  stopByVol?: { floorPct: number; multiplier: number; downside?: boolean };
  positionPct?: number;
  /** 持仓数量上限，未指定时沿用 10 只。 */
  maxHoldings?: number;
  /** 每周开盘只买入前若干个可成交的新标的，余者下周重新筛选。 */
  maxNewPerWeek?: number;
  /** 以信号日权益限制新仓总额度，预留已安排的退出或减仓。不强制压低上涨后的仓位。 */
  entryExposurePct?: number;
  /** 周末单股权重超过此值时，按当时收盘价计算下周开盘的减仓股数。 */
  trimAbovePct?: number;
  /** For uncapped stocks in normal markets, rebalance half a band above or below target. */
  trimTo?: 'inside' | 'below';
  /** 周末满足所列全部条件时，同步降低新仓目标和已有仓位的减仓线。 */
  defense?: { weakMarket?: boolean; drawdownPct?: number; factor: number };
  /** 单股年化波动率乘以入场权重。默认跟随排序的风险口径，且仅约束新仓。 */
  entryVolBudgetPct?: number;
  /** 独立于排序选择仓位风险口径。周末复核仅在超重时向下调整，不主动补仓。 */
  sizingVol?: { measure: 'quarter' | 'larger'; weekly: boolean };
  /** 以信号日之前（含当日）一年最大收盘回撤限制单笔新仓的压力损失。 */
  entryDrawdownBudgetPct?: number;
  /** 可用较长波动率窗口稳定排序，或只衡量下行风险。默认仍用 63 日日收益。 */
  riskMeasure?: 'halfYear' | 'year' | 'downside' | 'larger';
  scaleMomentumByVol?: boolean;
  /** 周末排序与新仓规模，均不读未来收益或最终的盈利贡献。 */
  /** Limit removal of market exposure to bull periods or the portion of beta above one. */
  relativeFocus?: 'rally' | 'excess' | 'excessRally';
  balance?: { smooth?: number; relative?: number; betaPenalty?: number; betaBudgetPct?: number;
    correlationPenalty?: number; stability?: number; };
  /** 按当前情景的可用股票计算，剔除的标的不能影响市场广度。 */
  breadth?: { belowPct?: number; abovePct?: number; fallPct?: number; factor: number; trim?: boolean };
  /** 仅在周末以已持有期间的收盘高点判断一次。 */
  protectGain?: { startPct: number; retracePct: number; retain: number };
  /** 在通过双动量过滤后，允许调整两期权重或给稳定上涨的月份加分。 */
  momentumMix?: { halfWeight?: number; monthBonus?: number; capPct?: number;
    /** 仅影响候选排序，分别扣除价格离周均线过远和短期成交量偏热的分数。 */
    stretchPenalty?: number; volumePenalty?: number };
  /** 弱化周线入场的额外确认，保留 EMA20 > EMA120 和收盘在 EMA20 以上。 */
  trendGate?: 'price';
  momentumGate?: 'mean' | 'halfYear' | 'current';
  /** 入场质量只使用信号日收盘及之前的数据。月度统计与 12−1 动量用相同端点。 */
  entryQuality?: { minHalfPct?: number; minUpMonths?: number; monthDays?: 20 | 22 | 'median';
    minDipPct?: number; maxStretch?: number };
  /** 周末收盘创阶段新高且近五日均量放大时，允许不等回踩，仍要求原有动量与量能确认。 */
  breakout?: { days: 63 | 126 | 252; ratio: number };
  /** 截至 21 日前，额外要求过去 2 或 3 年的几何年化动量达到下限。 */
  longTrend?: { years: 2 | 3; minPct: number };
  /** 保留中长线趋势与双动量过滤，在强势股票中优先买入短期回调。 */
  pullback?: { days: 5 | 21; penalty: number; requireDip?: boolean };
  /** 前收盘确定下单股数，实际成交价随下一个开盘变化。 */
  preSizeAtClose?: boolean;
  wholeShares?: boolean;
  /** 仅在新开仓时检查日收益相关性，不强制卖出原持仓。 */
  correlationLimit?: { days: number; threshold: number; blockAt: number };
  /** 研究分组固定在回测参数中，统一限制同组持仓数量。 */
  industryLimit?: { max: number; groups: Record<string, string[]>; limits?: Record<string, number>;
    /** 该组每只股票的目标权重上限，超重减仓线按同比例收紧。 */
    positionCaps?: Record<string, number>;
    /** Reduce new target weights as the projected number of industry peers increases. */
    peerScale?: { normal: number; method: 'equal' | 'root' } };
  /** 每日收盘检查大盘或组合，条件由假转真时安排一次减仓。 */
  marketBrake?: { dropPct?: number; volPct?: number; volDays?: 5 | 10 | 21 | 42; below?: 20 | 50 | 100 | 200; factor: number;
    /** 标准差在连续同向波动时可能较小，另对照不减均值的均方根和下行偏差。 */
    volMode?: 'rms' | 'downside';
    /** 大盘低于指定均线的最小距离。正数用于过滤小幅跌破。 */
    bufferPct?: number;
    /** 最后一个触发日后继续暂停的交易日数。 */
    cooldownDays?: number;
    /** 与波动率条件并行的快速下跌保护。 */
    shock?: { days: 1 | 2 | 5; dropPct: number };
    /** Additional close-to-next-open position cut when realized portfolio risk is elevated. */
    realized?: { days: number; volPct: number; factor: number; below?: 20 | 50 | 100; rising?: boolean;
      measure?: 'rms' | 'loss' | 'weighted' | 'weightedLoss' };
    portfolio?: { days: number; dropPct: number; volPct?: number; factor?: number; below?: 20 | 50 | 100 } };
}
export interface MomentumSnapshot {
  persistence?: ReturnType<typeof persistenceAt>;
  symbol: string;
  close: number;
  ema20: number;
  ema120: number;
  below: number;
  trend: boolean;
  histogram: number;
  mom6: number;
  mom12: number;
  mom3?: number;
  path?: { beta: number; market: number; quality: number; stable: number };
  upMonths?: number;
  upMonthsAlt?: Record<20 | 22 | 'median', number>;
  dipPct?: number;
  priorHigh?: Record<63 | 126 | 252, number>;
  volumeRatio?: number;
  recentPct?: Record<5 | 21, number>;
  longReturnPct?: Partial<Record<2 | 3, number>>;
  adv20?: number;
  cleanDays?: number;
  annualVolPct?: number;
  yearDrawdownPct?: number;
  otherVolPct?: Record<NonNullable<MomentumRules['riskMeasure']>, number>;
  upShare: number;
  contraction: boolean;
  chip: boolean;
  recovery: boolean;
  node?: { label: string; price: number };
}
export interface MomentumDay {
  /** Historical constituents at this close. Leave absent for the legacy fixed universe. */
  members?: ReadonlySet<string>;
  mergerTerms?: ReadonlyMap<string, { cash: number; stock: number; payable: string; source: string }>;
  distributions?: Map<string, Distribution>;
  volatility?: VolReading;
  cashRate?: RateQuote;
  funds?: FundSnapshot[];
  monthEnd?: boolean;
  date: string;
  spy: Candlestick;
  bars: Map<string, Candlestick>;
  /** 单股在统一前复权账本中对应的数量。缺省沿用旧研究的复权股数。 */
  lots?: Map<string, number>;
  /** 当天拆股或分派，由交易日历提供，绝不用于选股或择时。 */
  actions?: Map<string, { ratio: number; distribution: boolean }>;
  originalEntries?: BacktestSignal[];
  week?: { marketStrong: boolean; stocks: MomentumSnapshot[];
    benchMomentum?: { mom6: number; mom12: number };
    exitMarket?: { crossings: number; weakWeeks: number; quarter: number } };
  marketRisk?: { dropPct: number; volPct: number; sma50: number; sma200: number; sma20?: number; sma100?: number;
    returnsPct?: Partial<Record<1 | 2 | 5 | 21 | 126 | 200 | 252, number>>;
    volByDays?: Partial<Record<number, number>>; rms?: Record<number, number>; downside?: Record<number, number> };
}
export const dateOf = (bar: Pick<Candlestick, 'timestamp'>) => new Date(bar.timestamp * 1000).toISOString().slice(0, 10);
export const originalConfig = { ...fib, completedWeeksOnly: true, exactNodesAndAbovePeak: true };

/** 取信号日及之前的简单日收益。输入已通过 prepareMomentumDays 的交易日检查。 */
export function makeCorrelationReader(instruments: { symbol: string; bars: Candlestick[] }[], benchmark?: Candlestick[]) {
  const history = new Map(instruments.map(({ symbol, bars }) => [symbol, {
    indices: new Map(bars.map((b, i) => [dateOf(b), i])),
    changes: Float64Array.from(bars, (b, i) => i ? b.close / bars[i - 1].close - 1 : 0),
  }]));
  const market = benchmark && {
    indices: new Map(benchmark.map((b, i) => [dateOf(b), i])),
    changes: Float64Array.from(benchmark, (b, i) => i ? b.close / benchmark[i - 1].close - 1 : 0),
  };
  return (symbol: string, held: string, asOf: string, days: number, measure?: Exclude<CoMovement, 'blend'>): number => {
    const x = history.get(symbol), y = history.get(held);
    const a = x?.indices.get(asOf), b = y?.indices.get(asOf);
    if (!x || !y || a === undefined || b === undefined || !Number.isInteger(days) || days < 2 ||
      a < days || b < days) throw new RangeError('Missing daily correlation history');
    const useIndex = measure === 'residual' || measure === 'marketLoss';
    const k = useIndex && market ? market.indices.get(asOf) : undefined;
    if (useIndex && (k === undefined || k < days)) throw new RangeError('Missing benchmark history');
    let sx = 0, sy = 0, xx = 0, yy = 0, xy = 0, n = 0, sm = 0, mm = 0, xm = 0, ym = 0;
    for (let j = 0; j < days; j++) {
      const m = useIndex ? market!.changes[k! - j] : 0;
      if (measure === 'marketLoss' && m >= 0) continue;
      let u = x.changes[a - j], v = y.changes[b - j];
      if (measure === 'negative') { u = Math.min(u, 0); v = Math.min(v, 0); }
      sx += u; sy += v; xx += u * u; yy += v * v; xy += u * v;
      ++n;
      if (measure === 'residual') { sm += m; mm += m * m; xm += u * m; ym += v * m; }
    }
    let vx = xx - sx * sx / n, vy = yy - sy * sy / n, covariance = xy - sx * sy / n;
    if (measure === 'residual') {
      const variance = mm - sm * sm / n;
      if (!(variance > 0)) throw new RangeError('Undefined benchmark variance');
      const cx = xm - sx * sm / n, cy = ym - sy * sm / n;
      vx -= cx * cx / variance;
      vy -= cy * cy / variance;
      covariance -= cx * cy / variance;
    }
    if (n < 2 || !(vx > 0 && vy > 0)) throw new RangeError('Undefined return correlation');
    return Math.max(-1, Math.min(1, covariance / Math.sqrt(vx * vy)));
  };
}

/** 跨期持仓时不重置指标。两份历史的重叠区间必须有相同的开高低收和成交量。 */
export function joinMomentumBars(early: Candlestick[], recent: Candlestick[]): Candlestick[] {
  const idx = early.findIndex(b => b.timestamp === recent[0]?.timestamp);
  const overlap = early.length - idx;
  if (idx < 0 || overlap >= recent.length || recent.slice(0, overlap).some((b, i) => {
    const a = early[idx + i];
    return a.timestamp !== b.timestamp || a.open !== b.open || a.close !== b.close ||
      a.high !== b.high || a.low !== b.low || a.volume !== b.volume;
  })) throw new RangeError('Inconsistent overlapping bars');
  return early.concat(recent.slice(overlap));
}

function meanVolume(bars: readonly Candlestick[], end: number, n: number) {
  let sum = 0;
  for (let j = end - n + 1; j <= end; j++) sum += bars[j].volume;
  return sum / n;
}

/** 价格动量跳过最近约一个月，近期 K 线只负责确认入场。 */
export function momentumAt(bars: readonly Candlestick[], i: number) {
  if (i < 252 || i >= bars.length) throw new RangeError('Need 253 daily bars');
  const base = bars[i - 21].close;
  let up = 0, total = 0, sum = 0, sumSquares = 0;
  for (let j = i - 62; j <= i; j++) {
    if (bars[j].close > bars[j - 1].close) up += bars[j].volume;
    total += bars[j].volume;
    const ret = bars[j].close / bars[j - 1].close - 1;
    sum += ret;
    sumSquares += ret * ret;
  }
  return { mom6: base / bars[i - 126].close - 1, mom12: base / bars[i - 252].close - 1,
    annualVolPct: 100 * Math.sqrt(Math.max(0, sumSquares - sum * sum / 63) * 252 / 62),
    upShare: total ? up / total : 0 };
}

export function stockVol(s: MomentumSnapshot, metric?: MomentumRules['riskMeasure']) {
  const value = metric ? s.otherVolPct?.[metric] : s.annualVolPct;
  if (value === undefined || !Number.isFinite(value) || value < 0) {
    throw new RangeError('Missing stock volatility');
  }
  return value;
}

/** 126 日市场敏感度。路径质量和累计正周占比与跳过最近一个月的 12 月动量同区间。 */
export function momentumPath(stock: readonly Candlestick[], i: number, spy: readonly Candlestick[], b: number) {
  if (i < 252 || b < 252 || dateOf(stock[i]) !== dateOf(spy[b])) throw new RangeError('Momentum path calendar');
  let sx = 0, sy = 0, xx = 0, xy = 0;
  for (let n = 0; n < 126; n++) {
    const x = spy[b - n].close / spy[b - n - 1].close - 1;
    const y = stock[i - n].close / stock[i - n - 1].close - 1;
    sx += x; sy += y; xx += x * x; xy += x * y;
  }
  const variance = xx - sx * sx / 126;
  const beta = variance > 1e-12 ? (xy - sx * sy / 126) / variance : 0;
  const market = 0.5 * (spy[b - 21].close / spy[b - 126].close + spy[b - 21].close / spy[b - 252].close) - 1;
  // 回归含常数项。对数价相对第一天作差，避免复权价格水平影响数值精度。
  const count = 232, avg = (count - 1) / 2, base = stock[i - 252].close;
  let sum = 0, squares = 0, cross = 0, ups = 0;
  for (let n = 0; n < count; n++) {
    const close = stock[i - 252 + n].close;
    const value = Math.log(close / base);
    sum += value; squares += value * value; cross += (n - avg) * value;
    if ((count - 1 - n) % 5 === 0 && n >= 5 && close > stock[i - 252 + n - 5].close) ups++;
  }
  const denom = count * (count * count - 1) / 12 * (squares - sum * sum / count);
  const quality = denom > 1e-12 && cross > 0 ? Math.min(1, cross * cross / denom) : 0;
  return { beta, market, quality, stable: ups / 46 };
}

export function alternativeVolatility(bars: readonly Candlestick[], i: number, shortVol: number) {
  if (i < 252 || i >= bars.length) throw new RangeError('Need full year of returns');
  let sum = 0, squares = 0, losses = 0, halfYear = 0;
  const annualized = (n: number) => 100 * Math.sqrt(252 * Math.max(0, squares - sum * sum / n) / (n - 1));
  for (let n = 1; n <= 252; n++) {
    const change = bars[i - n + 1].close / bars[i - n].close - 1;
    sum += change;
    squares += change * change;
    if (n <= 63 && change < 0) losses += change * change;
    if (n === 126) halfYear = annualized(n);
  }
  const year = annualized(252);
  return { halfYear, year, larger: Math.max(shortVol, year), downside: 100 * Math.sqrt(2 * 252 * losses / 63) };
}

export function entryStopPct(s: MomentumSnapshot, rules: MomentumRules): number {
  const limits = rules.stopByVol;
  if (!limits) return rules.stopLossPct;
  const vol = stockVol(s, limits.downside ? 'downside' : undefined);
  return Math.min(rules.stopLossPct, Math.max(limits.floorPct, limits.multiplier * vol));
}

export function entryWeight(s: MomentumSnapshot, rules: MomentumRules): number {
  let base = (rules.positionPct ?? 10) / 100;
  if (rules.balance?.betaBudgetPct) {
    if (!s.path) throw new RangeError('Missing beta');
    base = Math.min(base, rules.balance.betaBudgetPct / (100 * Math.max(0.25, s.path.beta)));
  }
  if (rules.entryDrawdownBudgetPct !== undefined) {
    const loss = s.yearDrawdownPct;
    if (loss === undefined || !Number.isFinite(loss) || loss < 0 || loss >= 100) throw new RangeError('Missing stock drawdown');
    if (loss > 0) base = Math.min(base, rules.entryDrawdownBudgetPct / loss);
  }
  return Math.min(base, volatilityCap(s, rules));
}

export function sizingVolatility(s: MomentumSnapshot, rules: MomentumRules): number {
  const metric = rules.sizingVol?.measure ?? rules.riskMeasure;
  return stockVol(s, metric === 'quarter' ? undefined : metric);
}

export function volatilityCap(s: MomentumSnapshot, rules: MomentumRules): number {
  if (rules.entryVolBudgetPct === undefined) return 1;
  const annual = sizingVolatility(s, rules);
  return annual ? Math.min(1, rules.entryVolBudgetPct / annual) : 1;
}

function checkSeries(symbol: string, bars: Candlestick[]) {
  validateBars(bars);
  if (!bars.length || bars.some((b, i) => !Number.isFinite(b.volume) || b.volume < 0 ||
    (i && dateOf(bars[i - 1]) === dateOf(b)))) throw new RangeError('Invalid daily series: ' + symbol);
}

/** 仅依赖当日及此前数据，先用历史行情预热，再截取实际账户日期。 */
export function spyRiskAt(spy: Candlestick[], i: number): MomentumDay['marketRisk'] {
  if (i < 199) return undefined;
  let sum = 0, last20 = 0, last50 = 0, last100 = 0, high = 0, changes = 0, squares = 0;
  let losses = 0;
  const volByDays: Record<number, number> = {}, rms: Record<number, number> = {}, downside: Record<number, number> = {};
  for (let j = 0; j < 200; j++) {
    const price = spy[i - j].close;
    sum += price;
    if (j < 20) last20 += price;
    if (j < 50) last50 += price;
    if (j < 100) last100 += price;
    if (j < 63) high = Math.max(high, price);
    if (j < 42) {
      const change = price / spy[i - j - 1].close - 1;
      changes += change;
      squares += change * change;
      if (change < 0) losses += change * change;
      const n = j + 1;
      if (n === 5 || n === 10 || n === 21 || n === 42) {
        volByDays[n] = 100 * Math.sqrt(252 * Math.max(0, squares - changes * changes / n) / (n - 1));
        rms[n] = 100 * Math.sqrt(252 * squares / n);
        downside[n] = 100 * Math.sqrt(252 * losses / n);
      }
    }
  }
  const returnsPct: Partial<Record<1 | 2 | 5 | 21 | 126 | 200 | 252, number>> = {};
  for (const n of [1, 2, 5, 21, 126, 200, 252] as const) if (i >= n) returnsPct[n] = (spy[i].close / spy[i - n].close - 1) * 100;
  return { dropPct: 100 * (high - spy[i].close) / high, sma50: last50 / 50, sma200: sum / 200, returnsPct,
    sma20: last20 / 20, sma100: last100 / 100, volPct: volByDays[21], volByDays, rms, downside };
}

/** SPY 的交易日是本组合的日历。拒绝中途缺失、重复日期及尾部过期行情，允许晚上市。 */
export function prepareMomentumDays(spy: Candlestick[], instruments: { symbol: string; bars: Candlestick[] }[],
  includeOriginal = false, historicalListings = false): MomentumDay[] {
  checkSeries('SPY', spy);
  if (!instruments.length || new Set(instruments.map(s => s.symbol)).size !== instruments.length) {
    throw new RangeError('Expected distinct instruments');
  }
  const spyCtx = createSymbolContext(spy);
  const days: MomentumDay[] = spy.map((bar, i) => ({
    date: dateOf(bar), spy: bar, bars: new Map(), originalEntries: includeOriginal ? [] : undefined,
    marketRisk: spyRiskAt(spy, i),
    // 仅用日历确定本周最后一个交易日。数据最后一根不生成无法成交的信号。
    week: i + 1 < spy.length && weekKey(bar.timestamp) !== weekKey(spy[i + 1].timestamp)
      ? { marketStrong: bar.close >= spyCtx.weekly.stateAt(i).emaFast, stocks: [] } : undefined,
  }));
  for (const { symbol, bars } of instruments) {
    checkSeries(symbol, bars);
    // Historical listings may end before the benchmark. No extension past suspension or delisting.
    const offset = historicalListings ? days.findIndex(d => d.date === dateOf(bars[0])) : days.length - bars.length;
    const ctx = createSymbolContext(bars);
    const { weekOf, weekEnd } = buildWeeklyIndex(bars);
    let below = 0;
    for (let i = 0; i < bars.length; i++) {
      const day = days[offset + i];
      if (!day || dateOf(bars[i]) !== day.date) throw new RangeError('Misaligned calendar: ' + symbol);
      day.bars.set(symbol, bars[i]);
      if (day.originalEntries && i < bars.length - 1) {
        const entry = evaluateFibPullback(ctx, i, originalConfig);
        if (entry) {
          const { swing, weekly, chip } = entry;
          const level = Math.abs(swing.pullbackLow / swing.level50 - 1) <= fib.fibTolerancePct / 100 ? '50%' : '61.8%';
          day.originalEntries.push({ symbol, date: day.date, action: 'pending', marker: level + ' 回踩金叉',
            fields: { 收盘: entry.close, 回踩节点: level, 回踩低点: swing.pullbackLow, 周柱: weekly.histogram,
              周EMA20: weekly.emaFast, 周EMA120: weekly.emaSlow, '筹码主峰占比%': 100 * chip!.peakShare },
            levels: [{ label: '50%', price: swing.level50 }, { label: '61.8%', price: swing.level618 }] });
        }
      }
      if (!day.week) continue;
      const w = ctx.weekly.stateAt(i);
      const close = bars[i].close;
      below = close < w.emaFast ? below + 1 : 0;
      if (w.weekCount < fib.minWeeklyBars || i < 252) continue;
      const rising = w.emaFast > ctx.weekly.stateAt(weekEnd[weekOf[i] - 4]).emaFast;
      const trend = rising && w.emaFast > w.emaSlow && w.dif > 0 && close > w.emaFast;
      const factors = momentumAt(bars, i);
      const countUp = (length: number) => {
        let count = 0;
        for (let k = i - 21; k > i - 21 - 11 * length; k -= length) if (bars[k].close > bars[k - length].close) count++;
        return count;
      };
      const upMonths = countUp(21);
      const short = countUp(20), long = i >= 263 ? countUp(22) : 0;
      const upMonthsAlt = i >= 263 ? { 20: short, 22: long, median: [short, upMonths, long].sort((a, b) => a - b)[1] } : undefined;
      let high = 0;
      if (i >= 272) for (let k = i - 21; k > i - 273; k--) high = Math.max(high, bars[k].close);
      const dipPct = high > 0 ? 100 * (1 - bars[i - 21].close / high) : undefined;
      const longReturnPct: MomentumSnapshot['longReturnPct'] = {};
      for (const n of [2, 3] as const) {
        const start = i - 21 - n * 252;
        if (start >= 0) longReturnPct[n] = 100 * ((bars[i - 21].close / bars[start].close) ** (1 / n) - 1);
      }
      const recentPct = { 5: 100 * (close / bars[i - 5].close - 1), 21: 100 * (close / bars[i - 21].close - 1) };
      const s: MomentumSnapshot = { symbol, close, ema20: w.emaFast, ema120: w.emaSlow, below, trend, recentPct,
        path: momentumPath(bars, i, spy, offset + i), adv20: meanVolume(bars, i, 20),
        histogram: w.histogram, ...factors, mom3: close / bars[i - 63].close - 1,
        upMonths, upMonthsAlt, dipPct, longReturnPct, contraction: false, chip: false, recovery: false };
      day.week.stocks.push(s);
      // 旧仓跌破周均线后仍可能持有数周，仓位预算在这些周也需要波动率。
      s.otherVolPct = alternativeVolatility(bars, i, factors.annualVolPct);
      if (close <= w.emaFast || w.emaFast <= w.emaSlow) continue;
      let trough = close, worst = 0;
      const priorHigh = { 63: 0, 126: 0, 252: 0 };
      let peak = 0;
      for (let n = 1; n <= 252; n++) {
        const prior = bars[i - n].close;
        peak = Math.max(peak, prior);
        worst = Math.max(worst, 1 - trough / prior);
        trough = Math.min(trough, prior);
        if (n === 63 || n === 126 || n === 252) priorHigh[n] = peak;
      }
      s.yearDrawdownPct = 100 * worst;
      s.priorHigh = priorHigh;
      const priorVolume = meanVolume(bars, i - 5, 50);
      s.volumeRatio = priorVolume > 0 ? meanVolume(bars, i, 5) / priorVolume : 0;
      const chip = checkChipSinglePeak(bars, i, fib);
      s.chip = chip.pass && close >= chip.peakPrice;
      if (ctx.macdDelta[i] <= 0) continue;
      // 最近一个月最后一次日 MACD 金叉。仅在金叉当天回看波段，避免之后的新高抹掉回踩。
      let cross = i;
      while (cross > i - 21 && !isGoldenCross(ctx.macdDelta, cross)) cross--;
      if (cross === i - 21) continue;
      const swing = findFibPullback(bars, cross, fib);
      if (swing && cross - swing.pullbackLowIndex <= fib.crossWithinDays) {
        const levels = [{ label: '50%', price: swing.level50 }, { label: '61.8%', price: swing.level618 }];
        s.node = levels.find(level => Math.abs(swing.pullbackLow / level.price - 1) <= fib.fibTolerancePct / 100);
      }
      // 另一类是强势股的浅回调，金叉前 10 日触及当日 20 日均线后重新站上。
      let dip = -1;
      for (let j = cross - 10; j <= cross; j++) {
        let sum = 0;
        for (let k = j - 19; k <= j; k++) sum += bars[k].close;
        if (bars[j].low <= sum / 20 && (dip < 0 || bars[j].low < bars[dip].low)) dip = j;
      }
      if (s.node && swing) dip = swing.pullbackLowIndex;
      s.recovery = dip >= 0 && close >= bars.slice(i - 19, i + 1).reduce((x, b) => x + b.close, 0) / 20;
      s.contraction = dip >= 0 && meanVolume(bars, dip, 5) < meanVolume(bars, dip - 5, 20);
    }
  }
  return days;
}

export function positiveMonths(s: MomentumSnapshot, rules: MomentumRules) {
  return rules.entryQuality?.monthDays ? s.upMonthsAlt?.[rules.entryQuality.monthDays] : s.upMonths;
}

/** Peers are computed from the current eligible window after all exclusions. */
export function sectorReference(stock: MomentumSnapshot, pool: readonly MomentumSnapshot[], groups: ReadonlyMap<string,string>) {
  const group=groups.get(stock.symbol);
  if(!group || !stock.path)throw Error('Missing industry or market path');
  const values=pool.filter(x=>x.symbol!==stock.symbol && groups.get(x.symbol)===group)
    .map(x=>(x.mom6+x.mom12)/2).sort((a,b)=>a-b);
  const mid=Math.floor(values.length/2);
  const value=values.length<3 ? stock.path.beta*stock.path.market :
    (values[mid]+values[Math.floor((values.length-1)/2)])/2;
  if(!Number.isFinite(value))throw Error('Invalid peer momentum');
  return {value, count:values.length};
}

export function entryScore(s: MomentumSnapshot, rules: MomentumRules, peerReturn?:number): number | null {
  if (rules.cleanLookback) {
    if (s.cleanDays === undefined) throw new Error('Missing supplier checks');
    if (s.cleanDays < rules.cleanLookback) return null;
  }
  if (rules.entry === 'original') return null; // 严格版由日线直接生成入场指令
  if (rules.trendGate === 'price' ? s.ema20 <= s.ema120 || s.close <= s.ema20 : !s.trend) return null;
  const factor = rules.momentumGate === 'current' ? 1 + (s.recentPct?.[21] ?? NaN) / 100 : 1;
  if (!Number.isFinite(factor)) throw new RangeError('Missing last month return');
  const m6 = factor === 1 ? s.mom6 : (1 + s.mom6) * factor - 1;
  const m12 = factor === 1 ? s.mom12 : (1 + s.mom12) * factor - 1;
  if (rules.momentumGate === 'mean' ? m6 + m12 <= 0 :
    m6 <= 0 || (rules.momentumGate !== 'halfYear' && m12 <= 0)) return null;
  if (rules.consistentMomentum) {
    if (!s.persistence) throw Error('Missing two-stage total returns');
    if (!(s.persistence.total6>0 && s.persistence.total12>s.persistence.total6)) return null;
  }
  const q = rules.entryQuality;
  if (q) {
    if (q.minHalfPct !== undefined && 100 * m6 < q.minHalfPct) return null;
    if (q.minUpMonths !== undefined && !((positiveMonths(s, rules) ?? -1) >= q.minUpMonths)) return null;
    if (q.minDipPct !== undefined && !((s.dipPct ?? -1) >= q.minDipPct)) return null;
    if (q.maxStretch !== undefined && 100 * (s.close / s.ema20 - 1) > q.maxStretch * stockVol(s)) return null;
  }
  if (rules.longTrend) {
    const value = s.longReturnPct?.[rules.longTrend.years];
    if (value === undefined || !Number.isFinite(value) || value < rules.longTrend.minPct) return null;
  }
  if (rules.entry === 'fib' && !s.node) return null;
  if (rules.entry === 'recovery' && !s.node && !s.recovery) {
    const breakout = rules.breakout;
    if (!breakout || !s.priorHigh || !(s.close > s.priorHigh[breakout.days]) || (s.volumeRatio ?? 0) < breakout.ratio) return null;
  }
  const minUp = rules.confirmation?.minUpSharePct ?? 50;
  if (!(minUp >= 50 && minUp <= 100)) throw new RangeError('Invalid rising-volume threshold');
  if (rules.volume === 'confirm' && s.upShare < minUp / 100 && !s.contraction) return null;
  const chip = rules.volume !== 'off' && s.chip ? 2 : 0;
  let volume = chip + (rules.volume === 'off' || rules.volume === 'chip' ? 0 :
    (s.contraction ? 3 : 0) + 20 * (s.upShare - 0.5));
  const scale = rules.scaleMomentumByVol ? 30 / Math.max(10, stockVol(s, rules.riskMeasure)) : 1;
  let base = 50 * (m6 + m12);
  if (rules.rankBy) {
    if (!s.persistence || rules.momentumMix || rules.momentumGate) throw new Error('Invalid alternative ranking');
    base = persistenceScore(s.persistence, rules.rankBy);
  }
  if (rules.momentumMix) {
    const { halfWeight = 0.5, monthBonus = 0, capPct = Infinity } = rules.momentumMix;
    const months = positiveMonths(s, rules);
    if (monthBonus && months === undefined) throw new RangeError('Missing up month count');
    base = halfWeight * Math.min(capPct, 100 * m6) + (1 - halfWeight) * Math.min(capPct, 100 * m12) +
      ((months ?? 6) - 6) * monthBonus;
    const { stretchPenalty, volumePenalty } = rules.momentumMix;
    if (stretchPenalty) base -= stretchPenalty * 100 * (s.close / s.ema20 - 1);
    if (volumePenalty) {
      if (s.volumeRatio === undefined || !Number.isFinite(s.volumeRatio) || s.volumeRatio < 0) {
        throw new RangeError('Missing weekly volume ratio');
      }
      volume -= volumePenalty * Math.log2(Math.max(0.5, Math.min(s.volumeRatio, 2)));
    }
  }
  if (rules.pullback) {
    const pct = s.recentPct?.[rules.pullback.days];
    if (pct === undefined || !Number.isFinite(pct)) throw new RangeError('Missing recent return');
    if (rules.pullback.requireDip && pct >= 0) return null;
    base -= rules.pullback.penalty * pct;
  }
  const balance = rules.balance;
  if (balance) {
    if (!s.path) throw new RangeError('Missing momentum path');
    const { beta, market, quality, stable } = s.path;
    const removeBeta = rules.relativeFocus === 'excess' || rules.relativeFocus === 'excessRally' ?
      Math.max(0, beta - 1) : beta;
    const indexReturn = rules.relativeFocus === 'rally' || rules.relativeFocus === 'excessRally' ?
      Math.max(0, market) : market;
    base -= (balance.relative ?? 0) * 100 * removeBeta * indexReturn;
    if(rules.sectorStrength){
      if(!Number.isFinite(peerReturn))throw Error('Missing sector return');
      base-=50*peerReturn!;
    }
    if(rules.qualityPenalty)base-=Math.abs(base)*(balance.smooth??0)*(1-quality);
    else base *= 1 - (balance.smooth ?? 0) * (1 - quality);
    base += (balance.stability ?? 0) * (stable - 0.5);
    base -= (balance.betaPenalty ?? 0) * Math.max(0, beta - 1);
  }
  const confirm = rules.confirmation;
  if (confirm?.coolingOnly && !s.contraction) return null;
  if (confirm?.growthWeight) {
    if (!s.persistence) throw new Error('Missing trailing stock returns');
    base += confirm.growthWeight * 100 * (s.persistence.total12 - s.persistence.total6);
  }
  if (s.contraction) volume += confirm?.contractBonus ?? 0;
  return base * scale + volume + (s.histogram > 0 ? (confirm?.histogramBonus ?? 3) : 0) + (s.node ? 5 : 0);
}
