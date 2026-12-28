/** Offline diagnostics only. No order generation, strategy selection or forward-ledger writes. */
import { createHash } from 'crypto';
import type { BacktestRunRecord } from './backtest-registry';
import {
  buildBalancedPortfolioCurve, computePortfolioMetrics, type CurvePoint, type PortfolioMetrics, type TrackAReport,
} from './balanced-portfolio';
import { applyCashSweepOverlay, reconstructIdleCashFromRun } from './cash-sweep';
import type { RateQuote } from './momentum-cash';
import type { Distribution, IncomeFlow } from './momentum-income';

export type FrozenRun = Pick<BacktestRunRecord, 'initialCapital' | 'trades' | 'equityCurve' | 'incomeLedger'>;
export interface DividendSource extends Distribution {
  source: string;
  /** Raw nonempty provider tuples are preserved verbatim. [] explicitly means no evidence. */
  evidence?: readonly unknown[] | string;
  sourceRow?: number;
  evidenceRow?: number;
}
export interface ActionBar {
  symbol: string;
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  /** Historical lot factor on split-adjusted OHLC. Never apply it to those prices a second time. */
  lotFactor?: number;
  panelCash?: number;
}
export interface Split {
  symbol: string;
  date: string;
  newSharesPerOld: number;
  priceBasis: 'raw' | 'split_adjusted';
}

const ticker = (s: string) => s.trim().toUpperCase().replace(/\.US$/, '');
export const eventKey = (symbol: string, date: string) => ticker(symbol) + ':' + date;
const key = (d: Distribution) => eventKey(d.symbol, d.ex);
const sumNet = (rows: IncomeFlow[]) => rows.reduce((s, d) => s + d.net, 0);
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const positive = (x: number) => Number.isFinite(x) && x > 0;
const closeEnough = (a: number, b: number) => Math.abs(a - b) < 1e-7;
const knownCash = new Set(['matched', 'verified', 'confirmed', 'supplement', 'history', 'issuer', 'issuerRecord']);
export function emptyEvidence(d: DividendSource) {
  return d.evidence !== undefined && (d.evidence.length === 0 ||
    (typeof d.evidence === 'string' && /^\s*\[\s*\]\s*$/.test(d.evidence)));
}
export function unconfirmed(d: DividendSource) {
  return !knownCash.has(d.source) || d.evidenceRow !== undefined || emptyEvidence(d);
}

// Fixed screening limits, in percent. Alerts are review candidates, never proof of a spin-off.
export const GAP_RULES = { critical: 30, large: 15, structural: 7, highBelowPrior: 3, volumeMultiple: 2 } as const;
function validBar(b: ActionBar) {
  return [b.open, b.high, b.low, b.close, b.volume, b.lotFactor ?? 1].every(positive) &&
    (b.panelCash === undefined || (Number.isFinite(b.panelCash) && b.panelCash >= 0)) &&
    b.low <= Math.min(b.open, b.close) && b.high >= Math.max(b.open, b.close);
}
const validSplit = (s: Split) => positive(s.newSharesPerOld) && ['raw', 'split_adjusted'].includes(s.priceBasis);
const cashConflict = (bar: ActionBar, d?: DividendSource) =>
  !!bar.panelCash && (!d || Math.abs(d.perShare - bar.panelCash) > 0.00056); // M03H matching tolerance

/** Inputs represent adjacent sessions for one security. Cash is per current share. */
export function detectCorporateActionGap(previous: ActionBar, bar: ActionBar, dividend?: DividendSource, split?: Split) {
  if (!validBar(previous) || !validBar(bar) || !ticker(bar.symbol) || ticker(previous.symbol) !== ticker(bar.symbol) ||
      !(previous.date < bar.date)) throw new Error('Invalid or unordered price pair');
  if (dividend && (key(dividend) !== eventKey(bar.symbol, bar.date) || !positive(dividend.perShare))) {
    throw new Error('Mismatched cash event');
  }
  if (split && (eventKey(split.symbol, split.date) !== eventKey(bar.symbol, bar.date) || !validSplit(split))) {
    throw new Error('Mismatched split');
  }

  const lotRatio = (previous.lotFactor ?? 1) / (bar.lotFactor ?? 1);
  const factorChanged = !closeEnough(lotRatio, 1);
  const volumeRatio = bar.volume / previous.volume;
  const reference = previous.close / (split?.priceBasis === 'raw' ? split.newSharesPerOld : 1);
  const cash = dividend && !unconfirmed(dividend) && !cashConflict(bar, dividend) ? dividend.perShare : 0;
  const residual = (price: number) => 100 * ((price + cash) / reference - 1);
  const open = residual(bar.open), close = residual(bar.close);
  const worst = Math.min(open, close);
  const dropped = (pct: number, limit: number) => pct <= -limit + 1e-10;
  const dislocated = dropped(open, GAP_RULES.structural) && dropped(residual(bar.high), GAP_RULES.highBelowPrior);
  const structural = dropped(close, GAP_RULES.structural) &&
    (dislocated || (factorChanged && volumeRatio >= GAP_RULES.volumeMultiple));
  if (!dropped(worst, GAP_RULES.large) && !structural) return null;
  const severity = dropped(worst, GAP_RULES.critical) ? 'critical_spinoff_suspect' : 'warning_corporate_action_gap';
  return {
    symbol: bar.symbol, date: bar.date, severity,
    reason: dropped(worst, GAP_RULES.large) ? 'large_unexplained_drop' :
      dislocated ? 'persistent_overnight_gap' : 'lot_factor_change_with_volume_spike',
    previousDate: previous.date, previousClose: previous.close, open: bar.open, close: bar.close,
    closeToOpenPct: 100 * (bar.open / previous.close - 1), closeToClosePct: 100 * (bar.close / previous.close - 1),
    residualOpenPct: open, residualClosePct: close, high: bar.high, low: bar.low, volumeRatio, lotRatio,
    split: split ?? null, panelCash: bar.panelCash ?? null, cashSource: dividend?.source ?? null, confirmedCash: cash,
    cashConflict: cashConflict(bar, dividend),
  } as const;
}

/** Call before posting a close. Only confirmed ex-date amounts may explain a price gap.
 * Also check the first settlement session on/after a payable date, including weekends. */
export function screenForwardBar(history: readonly ActionBar[], bar: ActionBar,
  dividends: readonly DividendSource[] = [], splits: readonly Split[] = []) {
  const previous = history.at(-1);
  const invalid = { allowAutoPost: false, alerts: [{ severity: 'invalid_input', symbol: bar.symbol, date: bar.date }] };
  const validDate = (d: string) => Number.isFinite(Date.parse(d)) && new Date(d).toISOString().slice(0, 10) === d;
  if (!previous || !validBar(bar) || !validDate(bar.date) || !ticker(bar.symbol) || previous.date >= bar.date ||
      history.some((p, i) => !validBar(p) || !validDate(p.date) || ticker(p.symbol) !== ticker(bar.symbol) ||
        (i > 0 && p.date <= history[i - 1].date))) return invalid;
  const relevant = dividends.filter(d => ticker(d.symbol) === ticker(bar.symbol));
  const ex = relevant.filter(d => d.ex === bar.date);
  const split = splits.filter(s => eventKey(s.symbol, s.date) === eventKey(bar.symbol, bar.date));
  if (ex.length > 1 || split.length > 1 || split.some(s => !validSplit(s)) ||
      relevant.some(d => !validDate(d.ex) || !validDate(d.payable) || d.payable < d.ex || !positive(d.perShare))) return invalid;
  const gap = detectCorporateActionGap(previous, bar, ex[0], split[0]);
  const warnings = relevant.filter(d => unconfirmed(d) &&
    (d.ex === bar.date || (previous.date < d.payable && d.payable <= bar.date)))
    .map(d => ({ severity: 'unconfirmed_dividend', symbol: bar.symbol, date: bar.date, dividend: d }));
  const alerts = [
    ...(gap ? [gap] : []), ...warnings,
    ...(cashConflict(bar, ex[0]) ? [{ severity: 'unverified_panel_cash', symbol: bar.symbol, date: bar.date,
      panelCash: bar.panelCash, sourceCash: ex[0]?.perShare ?? null }] : []),
  ];
  return { allowAutoPost: !alerts.length, alerts };
}

/** Trades use the same split-adjusted share units as the archived income ledger. */
export function eventExposure(run: FrozenRun, symbol: string, date: string) {
  let priorCloseShares = 0, sameDayTrades = 0, allPeriodTrades = 0;
  for (const t of run.trades) {
    if (ticker(t.symbol) !== ticker(symbol)) continue;
    allPeriodTrades++;
    const session = new Date(t.timestamp * 1000).toISOString().slice(0, 10);
    if (session < date) priorCloseShares += t.side === 'buy' ? t.quantity : -t.quantity;
    if (session === date) sameDayTrades++;
  }
  return { priorCloseShares, sameDayTrades, allPeriodTrades,
    incomeRows: (run.incomeLedger ?? []).filter(d => ticker(d.symbol) === ticker(symbol) && d.ex === date).length };
}

export function indexDividends(sources: DividendSource[]) {
  const table = new Map<string, DividendSource>();
  for (const row of sources) {
    if (table.has(key(row)) || !positive(row.perShare) || !(row.payable >= row.ex)) {
      throw new Error('Invalid or duplicate dividend source ' + key(row));
    }
    table.set(key(row), row);
  }
  return table;
}

/** A missing match is a broken audit, never evidence that a payment was confirmed. */
export function auditDividendLedger(run: FrozenRun, sources: ReadonlyMap<string, DividendSource>, payoutPct = 100) {
  if (!run.incomeLedger || !(payoutPct > 0 && payoutPct <= 100)) throw new Error('Missing income ledger or payout');
  const totalNet = sumNet(run.incomeLedger);
  const seen = new Set<string>();
  const hits = run.incomeLedger.flatMap((flow, i) => {
    const id = key(flow), row = sources.get(id);
    if (!row || seen.has(id) || row.payable !== flow.payable || row.perShare !== flow.perShare ||
        !positive(flow.quantity) || !closeEnough(flow.net, flow.quantity * flow.perShare * payoutPct / 100)) {
      throw new Error('Unreconciled income ' + id);
    }
    seen.add(id);
    if (!unconfirmed(row)) return [];
    const exposure = eventExposure(run, flow.symbol, flow.ex);
    const index = run.equityCurve.findIndex(p => p.date === flow.ex);
    if (index < 1 || !closeEnough(exposure.priorCloseShares, flow.quantity)) throw new Error('Exposure mismatch ' + id);
    return [{ ...row, ...flow, ledgerIndex: i, emptyEvidence: emptyEvidence(row), ...exposure,
      settledOn: run.equityCurve.find(p => p.date >= flow.payable)?.date ?? null,
      pctOfLedgerNet: 100 * flow.net / totalNet, bpOfPriorNav: 10000 * flow.net / run.equityCurve[index - 1].equity }];
  });
  const summary = (rows: IncomeFlow[]) => ({
    count: rows.length, net: sumNet(rows), pctOfLedgerNet: totalNet ? 100 * sumNet(rows) / totalNet : 0,
  });
  return { ledgerCount: seen.size, totalNet, unconfirmed: summary(hits),
    emptyEvidence: summary(hits.filter(d => d.emptyEvidence)), hits };
}

/** Fixed fills, costs and quantities. Remove each entitlement exactly once from NAV on ex-date.
 * Filter the payment ledger separately so only settled cash affects the next sweep interval. */
export function repriceFrozenIncome(run: FrozenRun, removed: ReadonlySet<string>, rates: (RateQuote | undefined)[]) {
  if (!run.incomeLedger) throw new Error('Missing income ledger');
  const excluded = run.incomeLedger.filter(d => removed.has(key(d)));
  const remaining = run.incomeLedger.filter(d => !removed.has(key(d)));
  const dates = new Set(run.equityCurve.map(p => p.date));
  if (excluded.length !== removed.size || new Set(excluded.map(key)).size !== removed.size ||
      excluded.some(d => !dates.has(d.ex))) throw new Error('Unknown or duplicate removal');
  const accrual = new Map<string, number>();
  for (const d of excluded) accrual.set(d.ex, (accrual.get(d.ex) ?? 0) + d.net);
  let cumulative = 0;
  const pure = run.equityCurve.map(p => {
    cumulative += accrual.get(p.date) ?? 0;
    if (!positive(p.equity - cumulative)) throw new Error('Non-positive NAV on ' + p.date);
    return { date: p.date, equity: p.equity - cumulative };
  });
  const { idleCashSeries } = reconstructIdleCashFromRun({ ...run, equityCurve: pure, incomeLedger: remaining });
  const overlay = applyCashSweepOverlay(pure, idleCashSeries, rates, 35);
  // Track A floors the sweep base at zero. Disclose any deficits before flooring, without financing them.
  const cashFlows = [
    ...run.trades.map(t => ({ date: new Date(t.timestamp * 1000).toISOString().slice(0, 10),
      delta: (t.side === 'buy' ? -1 : 1) * t.fillPrice * t.quantity - t.commission })),
    ...remaining.map(d => ({ date: d.payable, delta: d.net })),
  ].sort((a, b) => a.date.localeCompare(b.date));
  let cash = run.initialCapital, cursor = 0, deficitSessions = 0, minCash = cash;
  for (const [i, p] of pure.entries()) {
    while (cursor < cashFlows.length && cashFlows[cursor].date <= p.date) cash += cashFlows[cursor++].delta;
    if (!closeEnough(Math.max(0, cash), idleCashSeries[i])) throw new Error('Cash mismatch on ' + p.date);
    if (cash < -1e-7) deficitSessions++;
    minCash = Math.min(minCash, cash);
  }
  return { pure, swept: overlay.sweptCurve, idleCashSeries,
    accounting: { removedCount: excluded.length, removedNet: cumulative, totalInterest: overlay.totalInterest,
      deficitSessions, minCash } };
}

const four = (n: number) => Number(n.toFixed(4));
export function metricChange(m: PortfolioMetrics, base: PortfolioMetrics) {
  return {
    endEquity: four(m.endEquity - base.endEquity),
    cagrPctPoints: four(m.cagrPct - base.cagrPct), cagrBp: four(100 * (m.cagrPct - base.cagrPct)),
    maxDrawdownPctPoints: four(m.maxDrawdownPct - base.maxDrawdownPct),
    maxDrawdownBp: four(100 * (m.maxDrawdownPct - base.maxDrawdownPct)),
    excessSharpe: four(m.excessSharpe - base.excessSharpe),
  };
}

export function measureIncomeScenario(hg: FrozenRun, h1: FrozenRun, spy: CurvePoint[], rates: (RateQuote | undefined)[],
  removedHG: ReadonlySet<string>, removedH1: ReadonlySet<string>) {
  for (const run of [hg, h1]) {
    if (run.equityCurve.length !== spy.length || run.equityCurve.some((p, i) =>
      p.date !== spy[i].date || (i > 0 && p.date <= spy[i - 1].date))) throw new Error('Session mismatch');
  }
  const g = repriceFrozenIncome(hg, removedHG, rates), one = repriceFrozenIncome(h1, removedH1, rates);
  const balanced = buildBalancedPortfolioCurve(spy, one.swept, { mode: 'month_end', spyWeight: 0.2, rebalanceCostBps: 0 });
  const measure = (curve: CurvePoint[]) => computePortfolioMetrics(curve, rates);
  return {
    accounting: { HG: g.accounting, H1: one.accounting, monthEndRebalances: balanced.rebalanceEvents.length },
    metrics: { HG: measure(g.pure), H1: measure(one.pure), HGsweep: measure(g.swept),
      H1sweep: measure(one.swept), balanced: measure(balanced.curve) },
  };
}

/** Reverse only fields independently recorded in Round 1. An unrelated byte change must fail the proof. */
export function reconcileLegacyJson(current: string, expectedLegacySha256: string, oldGeneratedAt: string,
  oldInterest: ReadonlyMap<number, number>, unsweptBalancedEnd: number) {
  const payload: { report: TrackAReport } = JSON.parse(current);
  const { report } = payload;
  const serialize = () => JSON.stringify(payload, null, 2) + '\n';
  if (serialize() !== current || !Number.isFinite(Date.parse(oldGeneratedAt))) throw new Error('Invalid report evidence');
  const generatedAt = { legacy: oldGeneratedAt, current: report.generatedAt };
  report.generatedAt = oldGeneratedAt;
  const fields = report.sensitivity.flatMap((row, i) => {
    if (row.strategy !== '20% SPY + 80% H1') return [];
    const legacy = oldInterest.get(row.spreadBps);
    const h1 = report.sensitivity.find(r => r.strategy === 'H1' && r.spreadBps === row.spreadBps);
    const end = row.metricsByWindow['2007–2026'].endEquity;
    if (!h1 || legacy === undefined || h1.totalInterest * 0.8 !== legacy ||
        end - unsweptBalancedEnd !== row.totalInterest) throw new Error('Interest evidence mismatch');
    const currentValue = row.totalInterest;
    row.totalInterest = legacy;
    return [{ field: 'report.sensitivity[' + i + '].totalInterest', spreadBps: row.spreadBps,
      legacy, current: currentValue, h1Interest: h1.totalInterest, sweptBalancedEnd: end }];
  });
  const reconstructedSha256 = sha(serialize());
  if (fields.map(f => f.spreadBps).join(',') !== '0,35,50' || reconstructedSha256 !== expectedLegacySha256) {
    throw new Error('Legacy JSON not fully reconciled');
  }
  return { expectedLegacySha256, reconstructedSha256, currentSha256: sha(current), exactLegacyMatch: true,
    generatedAt, fields, unsweptBalancedEnd, legacyFormula: '0.8 * H1.totalInterest',
    currentFormula: 'month-end balanced end equity with sweep minus month-end balanced end equity without sweep',
    conclusion: 'Only report.generatedAt and the three listed balanced interest totals changed. All other bytes reproduce Round 1.' };
}
