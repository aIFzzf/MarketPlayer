/** Offline diagnostics and a pure opening-price guard. No order or ledger writes. */
import type { BacktestRunRecord } from './backtest-registry';
import { buildBalancedPortfolioCurve, computePortfolioMetrics, type CurvePoint, type PortfolioMetrics } from './balanced-portfolio';
import { CashSweepLedger } from './cash-sweep';
import type { RateQuote } from './momentum-cash';
import type { PaperTrade } from './paper-trader';
import {
  detectCorporateActionGap, eventKey, eventExposure, GAP_RULES, repriceFrozenIncome, unconfirmed,
  type ActionBar, type DividendSource, type Split,
} from './shadow-longterm-corporate-actions';

export const DIAGNOSTIC = 'diagnostic_only_not_for_baseline_override';
const positive = (n: number) => Number.isFinite(n) && n > 0;
const validDate = (s: string) => typeof s === 'string' && /^\d{4}-\d\d-\d\d$/.test(s) &&
  Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;
function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

export interface SpinOffStopInput {
  symbol: string;
  previousDate: string;
  date: string;
  previousClose: number;
  open: number;
  /** In the same units as previousClose. Distribution amounts are per current share. */
  stop: number;
  distribution?: DividendSource;
  split?: Split & { status: 'confirmed' | 'pending' | 'unconfirmed' };
  panelCash?: number;
  /** For pending events without terms, or an independent alert already available at the open. */
  suspectedAction?: boolean;
}

/** No same-day high, low, close or volume is available at the open. Only apply the
 * opening thresholds of the gap screen here. Structural close alerts are ex post. */
export function evaluateSpinOffStopGuard(input: Readonly<SpinOffStopInput>) {
  const { symbol, previousDate, date, previousClose, open, stop, distribution, split, panelCash, suspectedAction } = input;
  check(typeof symbol === 'string' && /^[A-Z0-9][A-Z0-9.-]*$/i.test(symbol) &&
    validDate(previousDate) && validDate(date) && previousDate < date, 'Invalid symbol or session dates');
  check(positive(previousClose) && positive(open) && Number.isFinite(stop) && stop >= 0 &&
    (panelCash === undefined || (Number.isFinite(panelCash) && panelCash >= 0)) &&
    (suspectedAction === undefined || typeof suspectedAction === 'boolean'), 'Invalid opening inputs');
  const key = eventKey(symbol, date);
  if (distribution !== undefined) {
    check(distribution && validDate(distribution.ex) && validDate(distribution.payable) &&
      distribution.payable >= date && eventKey(distribution.symbol, distribution.ex) === key &&
      positive(distribution.perShare) && typeof distribution.source === 'string' && distribution.source.trim() &&
      (distribution.evidence === undefined || Array.isArray(distribution.evidence) ||
        (typeof distribution.evidence === 'string' && distribution.evidence.trim())), 'Invalid distribution');
  }
  if (split !== undefined) {
    check(split && validDate(split.date) && eventKey(split.symbol, split.date) === key &&
      positive(split.newSharesPerOld) && ['raw', 'split_adjusted'].includes(split.priceBasis) &&
      ['pending', 'unconfirmed', 'confirmed'].includes(split.status), 'Invalid split');
  }
  const pendingSplit = !!split && split.status !== 'confirmed';
  const ratio = split?.priceBasis === 'raw' && !pendingSplit ? split.newSharesPerOld : 1;
  const splitStop = stop / ratio, reference = previousClose / ratio;
  const conflict = !!panelCash && (!distribution || Math.abs(panelCash - distribution.perShare) > 0.00056);
  const pendingCash = !!distribution && unconfirmed(distribution);
  const confirmedCash = distribution && !pendingCash && !conflict ? distribution.perShare : 0;
  const candidateDistribution = distribution?.perShare ?? (panelCash || null);
  const openPlusCandidate = candidateDistribution === null ? null : open + candidateDistribution;
  const adjustedStop = Math.max(0, splitStop - confirmedCash);
  const gapPct = 100 * (open / previousClose - 1);
  const residualOpenPct = 100 * ((open + confirmedCash) / reference - 1);
  check(positive(reference) && (stop === 0 || positive(splitStop)) &&
    [gapPct, residualOpenPct, openPlusCandidate ?? 0].every(Number.isFinite),
    'Nonfinite adjusted reference');
  const severity = residualOpenPct <= -GAP_RULES.critical + 1e-10 ? 'critical_spinoff_suspect' :
    residualOpenPct <= -GAP_RULES.large + 1e-10 ? 'warning_corporate_action_gap' : null;
  const unadjustedBreach = open <= stop, adjustedBreach = open <= adjustedStop;
  // Confirmed terms govern an ordinary residual loss. A separate unresolved
  // alert, conflicting feed or pending event always takes priority.
  const confirmedAction = confirmedCash > 0 || (ratio !== 1 && !pendingSplit);
  const review = (unadjustedBreach || adjustedBreach) &&
    (pendingSplit || pendingCash || conflict || suspectedAction || (!confirmedAction && severity));
  const decision = review ? 'hold_for_corporate_action_review' :
    adjustedBreach ? 'allow_stop' : 'hold_adjusted_stop_not_breached';
  return {
    decision, symbol, date, previousDate, previousClose, open, stop, unadjustedBreach, adjustedBreach,
    appliedSplitRatio: ratio, splitStop, confirmedCash, adjustedStop, gapPct, residualOpenPct, severity,
    pendingSplit, pendingCash, suspectedAction: !!suspectedAction, conflict, panelCash: panelCash ?? null,
    source: distribution?.source ?? null, candidateDistribution, openPlusCandidate,
    candidateClearsStop: openPlusCandidate === null ? null : openPlusCandidate > splitStop,
  } as const;
}

type Rates = (RateQuote | undefined)[];
type Costs = { commissionBps: number; minimumCommission: number; slippageBps: number };
type Bar = Required<ActionBar>;
export interface SpinOffCase {
  sleeve: 'HG' | 'H1';
  tradeId: number;
  symbol: string;
  ex: string;
  quantity: number;
  wikiPerShare: number;
  bars: Bar[];
  distributions: DividendSource[];
}

const day = (t: PaperTrade) => new Date(t.timestamp * 1000).toISOString().slice(0, 10);
const near = (x: number, y: number) => Math.abs(x - y) < 1e-8;
const pct = (end: number, start: number) => 100 * (end / start - 1);
const netSale = (t: Pick<PaperTrade, 'fillPrice' | 'quantity' | 'commission'>) => t.quantity * t.fillPrice - t.commission;

function execution(referencePrice: number, quantity: number, side: PaperTrade['side'], costs: Costs) {
  const fillPrice = referencePrice * (1 + (side === 'buy' ? 1 : -1) * costs.slippageBps / 10000);
  const commission = Math.max(costs.minimumCommission, quantity * fillPrice * costs.commissionBps / 10000);
  return { referencePrice, quantity, fillPrice, commission };
}

function reconcile(run: BacktestRunRecord, target: SpinOffCase) {
  const { tradeId, symbol, ex, quantity, bars, distributions } = target;
  const params = run.params!;
  const costs: Costs = { commissionBps: Number(params.commissionBps), minimumCommission: Number(params.minimumCommission),
    slippageBps: Number(params.slippageBps) };
  const stopLossPct = Number(params.stopLossPct), payoutPct = params.payoutPct;
  check(!params.stopByVol && stopLossPct > 0 && stopLossPct < 100 && payoutPct === 100, 'Unexpected stop or payout');
  const exit = run.trades[tradeId - 1];
  const exposure = eventExposure(run, symbol, ex);
  check(exit.id === tradeId && exit.symbol === symbol && day(exit) === ex && exit.reason === 'stop_loss' &&
    exit.side === 'sell' && exit.quantity === quantity && exposure.priorCloseShares === quantity &&
    exposure.sameDayTrades === 1 && exposure.incomeRows === 1, 'Exit mismatch ' + tradeId);
  // All three target lots have a single buy from flat with no intervening trims or adds.
  const entry = run.trades.slice(0, tradeId - 1).filter(t => t.symbol === symbol).at(-1);
  check(entry && entry.side === 'buy' && entry.quantity === quantity &&
    eventExposure(run, symbol, day(entry)).priorCloseShares === 0, 'Ambiguous entry');
  const entryIndex = run.equityCurve.findIndex(p => p.date === day(entry));
  const signal = run.signals.filter(s => s.symbol === symbol && s.action === 'entered' &&
    s.date === run.equityCurve[entryIndex - 1].date);
  const fields = signal[0]?.fields;
  const level = signal[0]?.levels?.find(l => l.label === '保护止损');
  const averageCost = entry.quantity * entry.fillPrice / quantity;
  const stop = averageCost * (1 - stopLossPct / 100);
  check(signal.length === 1 && fields?.退出依据 === '跳空止损' && fields.成交实股 === quantity &&
    level && near(level.price, stop), 'Protective signal mismatch');
  const start = bars.findIndex(b => b.date === day(entry)), at = bars.findIndex(b => b.date === ex);
  const window = bars.slice(start, at + 253);
  check(start >= 0 && at > start && window.length === at - start + 253 && window.every((b, i) =>
    b.date === run.equityCurve[entryIndex + i].date && b.symbol === symbol && b.lotFactor === 1 &&
    positive(b.low) && b.low <= Math.min(b.open, b.close) && b.high >= Math.max(b.open, b.close) &&
    positive(b.high) && positive(b.volume) && Number.isFinite(b.panelCash) && b.panelCash >= 0), 'Panel alignment or units');
  const minPreExLow = Math.min(...bars.slice(start, at).map(b => b.low));
  const previous = bars[at - 1], bar = bars[at];
  check(minPreExLow > stop && bar.open <= stop, 'Stop timing mismatch');
  for (const [trade, quote] of [[entry, bars[start]], [exit, bar]] as const) {
    const fill = execution(quote.open, quantity, trade.side, costs);
    check(trade.referencePrice === quote.open && trade.fillPrice === fill.fillPrice &&
      trade.commission === fill.commission, 'Trade execution mismatch ' + trade.id);
  }
  const costBasis = quantity * entry.fillPrice + entry.commission;
  const proceeds = netSale(exit);
  check(proceeds - costBasis === exit.realizedPnl, 'Realized PnL mismatch');
  const events = distributions.filter(d => d.ex > day(entry) && d.ex <= window.at(-1)!.date);
  check(events.length === window.slice(1).filter(b => b.panelCash > 0).length &&
    events.every(d => window.find(b => b.date === d.ex)?.panelCash === d.perShare), 'Distribution mismatch');
  const income = events.map(d => ({ ...d, quantity, net: d.perShare * quantity * payoutPct / 100, confirmed: !unconfirmed(d) }));
  const accrued = income.filter(d => d.ex <= ex);
  const ledger = run.incomeLedger!.filter(d => d.symbol === symbol && d.ex > day(entry) && d.ex <= ex);
  check(ledger.length === accrued.length && accrued.every((d, i) => ledger[i].quantity === quantity &&
    ledger[i].ex === d.ex && ledger[i].payable === d.payable && ledger[i].perShare === d.perShare &&
    ledger[i].net === d.net), 'Frozen income mismatch');
  const imputed = accrued.at(-1)!;
  check(imputed.ex === ex && imputed.source === 'estimate45' && !imputed.confirmed &&
    Array.isArray(imputed.evidence) && !imputed.evidence.length &&
    Date.parse(imputed.payable) - Date.parse(ex) === 45 * 86400000, 'Expected empty-evidence estimate45');
  const combinedEconomicPnl = exit.realizedPnl + imputed.net;
  const roundTrip = run.roundTripLedger!.find(t => t.id === exit.id);
  check(roundTrip && near(roundTrip.realizedPnl, exit.realizedPnl + accrued.reduce((s, d) => s + d.net, 0)),
    'Income-inclusive round trip mismatch');
  const guard = evaluateSpinOffStopGuard({ symbol, date: ex, previousDate: previous.date, previousClose: previous.close,
    open: bar.open, stop, distribution: imputed, panelCash: bar.panelCash });
  const historicalGap = detectCorporateActionGap(previous, bar, imputed);
  check(guard.decision === 'hold_for_corporate_action_review' && guard.severity === historicalGap?.severity, 'Review mismatch');
  return {
    reconciliation: { entry: { date: day(entry), ...entry }, costBasis, averageCost, costs,
      signal: { date: signal[0].date, level, shares: fields.成交实股, reason: fields.退出依据 },
      stopLossPct, stop, minPreExLow, previousClose: previous.close, previousDate: previous.date, bar,
      exit: { date: ex, ...exit }, proceeds, imputed, imputedSettlementSession: run.equityCurve.find(p => p.date >= imputed.payable)!.date,
      combinedEconomicPnl, earlierEntitlements: accrued.slice(0, -1), roundTripPnlIncludingEarlierIncome: roundTrip.realizedPnl,
      guard, historicalGap },
    post: income.filter(d => d.ex > ex), sessions: bars.slice(at, at + 253), index: entryIndex + at - start,
  };
}

type Lot = ReturnType<typeof reconcile>;
type Entitlement = Lot['post'][number];

function stopComparison(lot: Lot, perShare: number) {
  const { stop, bar, exit } = lot.reconciliation;
  const adjustedStop = Math.max(0, stop - perShare);
  function breaches(bars: Bar[], reference: number) {
    const count = (field: 'low' | 'close') => {
      const hits = bars.filter(b => b[field] <= reference);
      return { count: hits.length, first: hits[0]?.date ?? null, min: Math.min(...bars.map(b => b[field])) };
    };
    return { low: count('low'), close: count('close') };
  }
  return { mode: DIAGNOSTIC, perShare, net: perShare * exit.quantity, adjustedStop,
    combinedEconomicPnl: exit.realizedPnl + perShare * exit.quantity,
    openPlusDistribution: bar.open + perShare, marginOverStop: bar.open + perShare - stop,
    clearsStop: bar.open + perShare > stop,
    exDate: { lowBreached: bar.low <= stop, closeBreached: bar.close <= stop,
      adjustedLowBreached: bar.low <= adjustedStop, adjustedCloseBreached: bar.close <= adjustedStop },
    following: [20, 63].map(through => {
      const bars = lot.sessions.slice(1, through + 1);
      return { from: 1, through, firstDate: bars[0].date, lastDate: bars.at(-1)!.date,
        unadjusted: breaches(bars, stop), adjusted: breaches(bars, adjustedStop) };
    }) };
}

const sum = (flows: Entitlement[]) => flows.reduce((total, d) => total + d.net, 0);

function sellAtClose(lot: Lot, offset: number) {
  const { exit, costs } = lot.reconciliation;
  const bar = lot.sessions[offset];
  const fill = execution(bar.close, exit.quantity, 'sell', costs);
  return { offset, date: bar.date, ...fill, proceeds: netSale(fill) };
}

/** Day zero opens ex-rights. Both sides already own the same day-zero claim.
 * Carry fixed shares and receivables separately from the reinvested TR index. */
function tracePath(lot: Lot, rates: Rates, wikiPerShare: number) {
  const { exit, bar, proceeds, imputed } = lot.reconciliation;
  const { quantity } = exit;
  const cash = new CashSweepLedger(35), common = new CashSweepLedger(35);
  const matched = new CashSweepLedger(35), estimated = new CashSweepLedger(35);
  let tr = bar.close / bar.open, confirmedTr = tr;
  const path = [];
  for (const [offset, session] of lot.sessions.entries()) {
    if (offset) {
      const prior = lot.sessions[offset - 1];
      const ex = lot.post.find(d => d.ex === session.date);
      const paid = lot.post.filter(d => d.payable <= prior.date);
      const dayRate = { date: session.date, cashRate: rates[lot.index + offset] };
      cash.step(dayRate, proceeds);
      common.step(dayRate, imputed.payable <= prior.date ? 1 : 0);
      matched.step(dayRate, sum(paid.filter(d => d.confirmed)));
      estimated.step(dayRate, sum(paid.filter(d => !d.confirmed)));
      tr *= (session.close + (ex?.perShare ?? 0)) / prior.close;
      confirmedTr *= (session.close + (ex?.confirmed ? ex.perShare : 0)) / prior.close;
    }
    if (![5, 20, 63, 126, 252].includes(offset)) continue;
    const accrued = lot.post.filter(d => d.ex <= session.date);
    const sale = sellAtClose(lot, offset);
    const marketValue = quantity * session.close;
    const cashSweep = proceeds + cash.cumulativeInterest;
    function holding(includeEstimates: boolean) {
      const claims = accrued.filter(d => includeEstimates || d.confirmed);
      const nav = marketValue + sum(claims);
      const interest = matched.cumulativeInterest + (includeEstimates ? estimated.cumulativeInterest : 0);
      const liquidation = sale.proceeds + sum(claims);
      return { mode: DIAGNOSTIC, chainedTrPct: 100 * ((includeEstimates ? tr : confirmedTr) - 1),
        fixedSharesTrPct: pct(nav, quantity * bar.open), nav, paid: sum(claims.filter(d => d.payable <= session.date)),
        receivable: sum(claims.filter(d => d.payable > session.date)), interest,
        markVsCash0: nav - proceeds, markVsSweep: nav + interest - cashSweep,
        liquidation, netVsCash0: liquidation - proceeds, netVsSweep: liquidation + interest - cashSweep,
        netReturnVsCash0Pct: pct(liquidation, proceeds), netReturnVsSweepPct: pct(liquidation + interest, cashSweep) };
    }
    path.push({ mode: DIAGNOSTIC, offset, date: session.date, close: session.close, lotFactor: session.lotFactor,
      marketValue, sale, confirmedNet: sum(accrued.filter(d => d.confirmed)),
      unconfirmedNet: sum(accrued.filter(d => !d.confirmed)), cash0: proceeds, cashSweep,
      sweepReturnPct: pct(cashSweep, proceeds), confirmedOnly: holding(false), includingEstimates: holding(true),
      sharedExClaim: { panel: imputed.net, wiki: wikiPerShare * quantity,
        wikiMinusPanelWithSweep: (wikiPerShare - imputed.perShare) * quantity * (1 + common.cumulativeInterest),
        timingDelta: 0 } });
  }
  return path;
}

type Baseline = Record<'HG' | 'H1' | 'HGsweep' | 'H1sweep' | 'balanced', PortfolioMetrics>;

function difference(m: PortfolioMetrics, base: PortfolioMetrics) {
  return { cagrBp: (m.cagrPct - base.cagrPct) * 100,
    maxDrawdownBp: (m.maxDrawdownPct - base.maxDrawdownPct) * 100,
    excessSharpe: m.excessSharpe - base.excessSharpe, endEquityUsd: m.endEquity - base.endEquity };
}

/** Substitute just one sale. Reconstruct idle cash separately from the ex-date
 * NAV adjustment so payable cash is never counted a second time in equity. */
function substitute(run: BacktestRunRecord, sleeve: 'HG' | 'H1', lot: Lot, offset: number, includeEstimates: boolean,
  spy: CurvePoint[], rates: Rates, baseline: Baseline) {
  const sale = sellAtClose(lot, offset);
  const { exit, proceeds } = lot.reconciliation;
  const extra = lot.post.filter(d => d.ex <= sale.date && (d.confirmed || includeEstimates));
  const endDelta = sale.proceeds - proceeds + sum(extra);
  const pure = run.equityCurve.map(({ date, equity }, i) => {
    const elapsed = i - lot.index;
    if (elapsed < 0) return { date, equity };
    const delta = elapsed >= offset ? endDelta :
      exit.quantity * lot.sessions[elapsed].close - proceeds + sum(extra.filter(d => d.ex <= date));
    return { date, equity: equity + delta };
  });
  // This synthetic date bucket is only used for close-of-day cash reconstruction.
  const trades = run.trades.map(t => t.id !== exit.id ? t : {
    ...t, timestamp: Date.parse(sale.date) / 1000, fillPrice: sale.fillPrice, commission: sale.commission,
    referencePrice: sale.referencePrice, realizedPnl: sale.proceeds - lot.reconciliation.costBasis,
  });
  const adjusted = repriceFrozenIncome({ initialCapital: run.initialCapital, equityCurve: pure,
    trades, incomeLedger: [...run.incomeLedger!, ...extra] }, new Set(), rates);
  const metrics = { ...baseline };
  metrics[sleeve] = computePortfolioMetrics(adjusted.pure, rates);
  metrics[sleeve === 'HG' ? 'HGsweep' : 'H1sweep'] = computePortfolioMetrics(adjusted.swept, rates);
  if (sleeve === 'H1') {
    const balanced = buildBalancedPortfolioCurve(spy, adjusted.swept);
    metrics.balanced = computePortfolioMetrics(balanced.curve, rates);
  }
  check(near(metrics[sleeve].endEquity - baseline[sleeve].endEquity, endDelta), 'Substitution NAV mismatch');
  const { minCash, deficitSessions, totalInterest } = adjusted.accounting;
  const delta = Object.fromEntries((Object.keys(metrics) as (keyof Baseline)[]).map(k => [k, difference(metrics[k], baseline[k])]));
  return { mode: DIAGNOSTIC, sale, incrementalIncome: includeEstimates ? 'panel_including_estimates' : 'confirmed_only',
    extraConfirmed: sum(extra.filter(d => d.confirmed)), extraUnconfirmed: sum(extra.filter(d => !d.confirmed)),
    idleCash: { floor: 0, minCash, deficitSessions, floorTriggered: deficitSessions > 0, totalInterest },
    endDeltaBeforeSweep: endDelta, delta };
}

export function auditSpinOffStop(run: BacktestRunRecord, target: SpinOffCase, spy: CurvePoint[], rates: Rates,
  baseline: Baseline) {
  const lot = reconcile(run, target);
  const { sleeve, wikiPerShare, symbol, ex, tradeId } = target;
  const { imputed, exit } = lot.reconciliation;
  // Vendor precision is twelve decimal places. Remove binary subtraction noise
  // only for this decimal quote difference, never for portfolio metrics.
  const differencePerShare = Number((wikiPerShare - imputed.perShare).toFixed(12));
  const substitutions = [0, 5, 20, 63].flatMap(offset => {
    const both = lot.post.some(d => !d.confirmed && d.ex <= lot.sessions[offset].date);
    return (both ? [true, false] : [true]).map(include =>
      substitute(run, sleeve, lot, offset, include, spy, rates, baseline));
  });
  return { mode: DIAGNOSTIC, sleeve, runId: run.runId, symbol, ex, tradeId, ...lot.reconciliation,
    panelComparison: stopComparison(lot, imputed.perShare),
    wikiSensitivity: symbol === 'MO.US' ? { ...stopComparison(lot, wikiPerShare),
      wikiMinusYahooPerShare: differencePerShare,
      wikiMinusYahooNet: Number((differencePerShare * exit.quantity).toFixed(12)) } : null,
    postExitDistributions: lot.post, path: tracePath(lot, rates, wikiPerShare), substitutions };
}
