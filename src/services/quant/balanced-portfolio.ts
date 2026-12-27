/**
 * Track A Balanced Portfolio Template (`20% SPY TR + 80% H1 + cashSweep`) and Unified Report Module.
 *
 * Primary evaluation metrics (zero-rate Sharpe > 1.5 is formally deprecated as a gate):
 * - excessSharpe: daily annualized excess return Sharpe vs lagged H.15 3M T-bill
 * - cagrPct: net annualized return (calendar days / 365.25), both w/ sweep and 0% cash
 * - maxDrawdownPct: max close-to-close drawdown (%)
 */
import { dailyRisk } from './backtest-metrics';
import {
  applyCashSweepOverlay,
  DEFAULT_SWEEP_SPREAD_BPS,
  SWEEP_SPREAD_SENSITIVITY_BPS,
  type SweepPoint,
} from './cash-sweep';
import type { RateQuote } from './momentum-cash';

export const BALANCED_TEMPLATE = {
  id: 'balanced-20spy-80h1-sweep',
  name: '20% SPY (TR) + 80% H1 + cashSweep (Rf-35bp)',
  spyWeight: 0.2,
  h1Weight: 0.8,
  cashSpreadBps: DEFAULT_SWEEP_SPREAD_BPS,
  rebalance: 'month_end' as const,
  driftBandPct: 5,
  normalExcessSharpeFloor: 0.75,
  maxCloseDrawdownAlertPct: 15,
  maxCloseDrawdownLimitPct: 16,
} as const;

export const REPORT_WINDOWS = [
  { label: '2007–2026', start: '2007-01-03' },
  { label: '2012–2026', start: '2012-01-03' },
  { label: '2015–2026', start: '2015-01-02' },
  { label: '2022–2026', start: '2022-01-03' },
] as const;

export interface CurvePoint {
  date: string;
  equity: number;
}

export interface RebalanceEvent {
  date: string;
  preSpyWeightPct: number;
  postSpyWeightPct: number;
  tradedNotional: number;
  cost: number;
}

export interface BalancedPortfolioOptions {
  spyWeight?: number;
  initialCapital?: number;
  mode?: 'month_end' | 'drift_band';
  driftBandPct?: number;
  rebalanceCostBps?: number;
}

export interface BalancedPortfolioResult {
  mode: 'month_end' | 'drift_band';
  spyWeight: number;
  h1Weight: number;
  driftBandPct: number;
  rebalanceCostBps: number;
  curve: CurvePoint[];
  rebalanceEvents: RebalanceEvent[];
  totalRebalanceCost: number;
}

export interface PortfolioMetrics {
  start: string;
  end: string;
  sessions: number;
  startEquity: number;
  endEquity: number;
  totalReturnPct: number;
  cagrPct: number;
  annualVolPct: number;
  maxDrawdownPct: number;
  excessSharpe: number;
  zeroSharpe: number;
}

export interface SweepSensitivityRow {
  strategy: string;
  spreadBps: number;
  label: string;
  totalInterest: number;
  metricsByWindow: Record<string, PortfolioMetrics>;
}

export interface TrackAReport {
  generatedAt: string;
  template: typeof BALANCED_TEMPLATE;
  cashStats: {
    hgAvgIdleCashPct: number;
    h1AvgIdleCashPct: number;
  };
  windows: Array<{ label: string; start: string; end: string; sessions: number }>;
  strategies: Record<string, Record<string, PortfolioMetrics>>;
  rebalanceDiagnostics: {
    monthEndCount: number;
    driftBandCount: number;
    driftBandEvents: RebalanceEvent[];
  };
  sensitivity: SweepSensitivityRow[];
}

function isMonthEnd(dates: string[], index: number): boolean {
  if (index >= dates.length - 1) return false;
  return dates[index].slice(0, 7) !== dates[index + 1].slice(0, 7);
}

/** Combine two aligned curves (e.g. SPY TR + H1+sweep) with month-end or ±drift-band rebalancing. */
export function buildBalancedPortfolioCurve(
  spyCurve: CurvePoint[],
  h1Curve: CurvePoint[],
  options: BalancedPortfolioOptions = {},
): BalancedPortfolioResult {
  if (spyCurve.length < 2 || spyCurve.length !== h1Curve.length) {
    throw new RangeError('SPY and H1 curves must be aligned and contain at least 2 points');
  }
  const spyWeight = options.spyWeight ?? BALANCED_TEMPLATE.spyWeight;
  const h1Weight = 1 - spyWeight;
  if (!(spyWeight >= 0 && spyWeight <= 1)) {
    throw new RangeError(`Invalid spyWeight: ${spyWeight}`);
  }
  const initialCapital = options.initialCapital ?? 100000;
  const mode = options.mode ?? BALANCED_TEMPLATE.rebalance;
  const driftBandPct = options.driftBandPct ?? BALANCED_TEMPLATE.driftBandPct;
  const rebalanceCostBps = options.rebalanceCostBps ?? 0;

  if (rebalanceCostBps < 0 || !Number.isFinite(rebalanceCostBps)) {
    throw new RangeError(`Invalid rebalanceCostBps: ${rebalanceCostBps}`);
  }

  const dates = spyCurve.map((p) => p.date);
  for (let i = 0; i < dates.length; i++) {
    if (h1Curve[i].date !== dates[i]) {
      throw new Error(`Date mismatch at index ${i}: ${dates[i]} vs ${h1Curve[i].date}`);
    }
    if (!(spyCurve[i].equity > 0 && h1Curve[i].equity > 0)) {
      throw new RangeError(`Non-positive equity at ${dates[i]}`);
    }
  }

  let spyVal = initialCapital * spyWeight;
  let h1Val = initialCapital * h1Weight;
  const curve: CurvePoint[] = [{ date: dates[0], equity: spyVal + h1Val }];
  const rebalanceEvents: RebalanceEvent[] = [];
  let totalRebalanceCost = 0;

  for (let i = 1; i < dates.length; i++) {
    spyVal *= spyCurve[i].equity / spyCurve[i - 1].equity;
    h1Val *= h1Curve[i].equity / h1Curve[i - 1].equity;
    let total = spyVal + h1Val;

    if (isMonthEnd(dates, i)) {
      const currentSpyW = spyVal / total;
      const absDrift = Math.abs(currentSpyW - spyWeight);
      const shouldRebalance = mode === 'month_end' || absDrift > driftBandPct / 100 + 1e-12;
      if (shouldRebalance && absDrift > 1e-12) {
        const tradedNotional = absDrift * total;
        const cost = (tradedNotional * rebalanceCostBps) / 10000;
        const netTotal = total - cost;
        spyVal = netTotal * spyWeight;
        h1Val = netTotal * h1Weight;
        total = spyVal + h1Val;
        totalRebalanceCost += cost;
        rebalanceEvents.push({
          date: dates[i],
          preSpyWeightPct: +(100 * currentSpyW).toFixed(4),
          postSpyWeightPct: +(100 * spyWeight).toFixed(4),
          tradedNotional,
          cost,
        });
      }
    }

    curve.push({ date: dates[i], equity: total });
  }

  return {
    mode,
    spyWeight,
    h1Weight,
    driftBandPct,
    rebalanceCostBps,
    curve,
    rebalanceEvents,
    totalRebalanceCost,
  };
}

/**
 * Compute unified performance metrics over a curve slice starting at the first session `>= windowStart`.
 * Uses lagged H.15 3-month Treasury yields for excess Sharpe (252 trading days, sample std).
 */
export function computePortfolioMetrics(
  curve: CurvePoint[],
  rates: Array<RateQuote | undefined>,
  windowStart?: string,
): PortfolioMetrics {
  if (curve.length !== rates.length || curve.length < 2) {
    throw new RangeError('Curve and rates must be aligned and contain at least 2 points');
  }
  const startIdx = windowStart ? curve.findIndex((p) => p.date >= windowStart) : 0;
  if (startIdx < 0 || curve.length - startIdx < 2) {
    throw new RangeError(`Insufficient sessions for windowStart=${windowStart}`);
  }

  const slice = curve.slice(startIdx);
  const startEquity = slice[0].equity;
  const endEquity = slice[slice.length - 1].equity;
  const calDays = (Date.parse(slice[slice.length - 1].date) - Date.parse(slice[0].date)) / 86400000;
  const ratio = endEquity / startEquity;
  const cagrPct = 100 * (ratio ** (365.25 / calDays) - 1);

  let peak = startEquity;
  let maxDd = 0;
  let excessEquity = 1;
  const excessCurve: CurvePoint[] = [];
  const dailyRets: number[] = [];

  for (let i = 0; i < slice.length; i++) {
    const eq = slice[i].equity;
    peak = Math.max(peak, eq);
    maxDd = Math.max(maxDd, 1 - eq / peak);
    if (i > 0) {
      const prev = slice[i - 1].equity;
      const ret = eq / prev - 1;
      dailyRets.push(ret);
      const rate = rates[startIdx + i];
      if (!rate) throw new Error(`Missing lagged Treasury rate on ${slice[i].date}`);
      if (!(rate.asOf < slice[i - 1].date)) {
        throw new Error(`Non-lagged Treasury rate on ${slice[i].date}: asOf=${rate.asOf}`);
      }
      excessEquity *= (1 + ret) - (rate.days * rate.yieldPct) / 36500;
    }
    excessCurve.push({ date: slice[i].date, equity: excessEquity });
  }

  const mean = dailyRets.reduce((s, r) => s + r, 0) / dailyRets.length;
  const variance = dailyRets.reduce((s, r) => s + (r - mean) ** 2, 0) / (dailyRets.length - 1);
  const annualVolPct = 100 * Math.sqrt(252 * variance);

  return {
    start: slice[0].date,
    end: slice[slice.length - 1].date,
    sessions: slice.length,
    startEquity,
    endEquity,
    totalReturnPct: 100 * (ratio - 1),
    cagrPct,
    annualVolPct,
    maxDrawdownPct: 100 * maxDd,
    excessSharpe: dailyRisk(excessCurve).sharpe(),
    zeroSharpe: dailyRisk(slice).sharpe(),
  };
}

/** Build the complete Track A reconciliation and sensitivity report across standard windows. */
export function buildTrackAReport(input: {
  spyTrCurve: CurvePoint[];
  sixtyFortyTrCurve: CurvePoint[];
  hgPureCurve: SweepPoint[];
  hgIdleCash: number[];
  h1PureCurve: SweepPoint[];
  h1IdleCash: number[];
  rates: Array<RateQuote | undefined>;
  rebalanceCostBps?: number;
  windows?: ReadonlyArray<{ label: string; start: string }>;
}): TrackAReport {
  const windows = input.windows ?? REPORT_WINDOWS;
  const costBps = input.rebalanceCostBps ?? 0;

  const hgSweep35 = applyCashSweepOverlay(input.hgPureCurve, input.hgIdleCash, input.rates, DEFAULT_SWEEP_SPREAD_BPS);
  const h1Sweep35 = applyCashSweepOverlay(input.h1PureCurve, input.h1IdleCash, input.rates, DEFAULT_SWEEP_SPREAD_BPS);

  const balancedMonthEnd = buildBalancedPortfolioCurve(input.spyTrCurve, h1Sweep35.sweptCurve, {
    mode: 'month_end',
    rebalanceCostBps: costBps,
  });
  const balancedDriftBand = buildBalancedPortfolioCurve(input.spyTrCurve, h1Sweep35.sweptCurve, {
    mode: 'drift_band',
    driftBandPct: BALANCED_TEMPLATE.driftBandPct,
    rebalanceCostBps: costBps,
  });

  const seriesMap: Record<string, CurvePoint[]> = {
    'SPY TR': input.spyTrCurve,
    '60/40 TR': input.sixtyFortyTrCurve,
    'HG (0% cash)': input.hgPureCurve,
    'HG + sweep (Rf-35bp)': hgSweep35.sweptCurve,
    'H1 (0% cash)': input.h1PureCurve,
    'H1 + sweep (Rf-35bp)': h1Sweep35.sweptCurve,
    '20% SPY + 80% H1 + sweep (month-end)': balancedMonthEnd.curve,
    '20% SPY + 80% H1 + sweep (±5% band)': balancedDriftBand.curve,
  };

  const strategies: Record<string, Record<string, PortfolioMetrics>> = {};
  for (const [name, curve] of Object.entries(seriesMap)) {
    strategies[name] = {};
    for (const w of windows) {
      strategies[name][w.label] = computePortfolioMetrics(curve, input.rates, w.start);
    }
  }

  const balPure = buildBalancedPortfolioCurve(input.spyTrCurve, input.h1PureCurve, {
    mode: 'month_end',
    rebalanceCostBps: costBps,
  });
  const sensitivity: SweepSensitivityRow[] = [];
  for (const spreadBps of SWEEP_SPREAD_SENSITIVITY_BPS) {
    const hgOv = applyCashSweepOverlay(input.hgPureCurve, input.hgIdleCash, input.rates, spreadBps);
    const h1Ov = applyCashSweepOverlay(input.h1PureCurve, input.h1IdleCash, input.rates, spreadBps);
    const balOv = buildBalancedPortfolioCurve(input.spyTrCurve, h1Ov.sweptCurve, {
      mode: 'month_end',
      rebalanceCostBps: costBps,
    });
    const balActualInterest = balOv.curve[balOv.curve.length - 1].equity - balPure.curve[balPure.curve.length - 1].equity;

    const rows: Array<{ strategy: string; curve: CurvePoint[]; interest: number }> = [
      { strategy: 'HG', curve: hgOv.sweptCurve, interest: hgOv.totalInterest },
      { strategy: 'H1', curve: h1Ov.sweptCurve, interest: h1Ov.totalInterest },
      { strategy: '20% SPY + 80% H1', curve: balOv.curve, interest: balActualInterest },
    ];
    for (const r of rows) {
      const metricsByWindow: Record<string, PortfolioMetrics> = {};
      for (const w of windows) {
        metricsByWindow[w.label] = computePortfolioMetrics(r.curve, input.rates, w.start);
      }
      sensitivity.push({
        strategy: r.strategy,
        spreadBps,
        label: `Rf - ${spreadBps}bp`,
        totalInterest: r.interest,
        metricsByWindow,
      });
    }
  }

  const windowSummaries = windows.map((w) => {
    const m = strategies['SPY TR'][w.label];
    return { label: w.label, start: m.start, end: m.end, sessions: m.sessions };
  });

  return {
    generatedAt: new Date().toISOString(),
    template: BALANCED_TEMPLATE,
    cashStats: {
      hgAvgIdleCashPct: hgSweep35.avgIdleCashPct,
      h1AvgIdleCashPct: h1Sweep35.avgIdleCashPct,
    },
    windows: windowSummaries,
    strategies,
    rebalanceDiagnostics: {
      monthEndCount: balancedMonthEnd.rebalanceEvents.length,
      driftBandCount: balancedDriftBand.rebalanceEvents.length,
      driftBandEvents: balancedDriftBand.rebalanceEvents,
    },
    sensitivity,
  };
}
