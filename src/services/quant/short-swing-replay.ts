/**
 * Short-Term Track B: Active-capital daily swing replay engine.
 * RESEARCH ONLY: 100% active stock capital denominator (ZERO SHV dilution!).
 *
 * Strict execution & accounting invariants:
 * - Signal generated at close t fills strictly at open t+1.
 * - Zero same-day sale proceeds reuse (buys run before exits using settled start-of-day cash).
 * - Gap-at-open stops fill at open[d] (worse than stop price when gapping below).
 * - Trailing stop updates strictly at close d for session d+1 (never retroactive).
 * - Delisting write-off books 0.0 recovery (-100%); non-writeOff terminal exits at terminal close minus costs.
 * - Missing/halted mid-trade bars hold at last known mark without fabricating prices.
 * - Force close at panel end reconciles finalEquity === finalCash === initialCapital + sum(netPnl).
 */
import { isValidOhlc, isValidOpen, type BaseExitParams, type FactorId, type PreparedPanel, type SwingSignal } from './short-swing-factors';

export interface CostModel {
  name: string;
  feeBps: number;
  slipBps: number;
  minCommissionUsd: number;
}

export type OrderingMode = 'rankDesc' | 'rankAsc' | 'alphabetic' | 'reverse';

export interface ReplayConfig {
  initialCapitalUsd: number;
  maxPositions: number;
  slotTargetWeight: number;
  maxDailyEntries: number;
  cost: CostModel;
  ordering: OrderingMode;
}

export type ExitReason =
  | 'initial_stop'
  | 'trail_stop'
  | 'gap_stop'
  | 'time_exit'
  | 'terminal_exit'
  | 'terminal_missing_mark'
  | 'write_off'
  | 'panel_end';

export interface SwingTrade {
  tradeId: number;
  factor: FactorId;
  symbol: string;
  signalDate: string;
  entryDate: string;
  exitDate: string;
  entryIdx: number;
  exitIdx: number;
  holdSessions: number;
  shares: number;
  entryPrice: number;
  exitPrice: number;
  initialStop: number;
  finalStop: number;
  gapStop: boolean;
  exitReason: ExitReason;
  grossCost: number;
  grossProceeds: number;
  fees: number;
  slippageCost: number;
  netPnl: number;
  returnPct: number;
  entryEquityPct: number;
  rankScore: number;
}

export interface DailyMark {
  date: string;
  equity: number;
  cash: number;
  invested: number;
  exposurePct: number;
  drawdownPct: number;
  dailyReturnPct: number;
  activePositions: number;
  shvReturnPct: number;
}

export interface ReplayMetrics {
  startDate: string;
  endDate: string;
  sessions: number;
  initialCapital: number;
  finalEquity: number;
  totalReturnPct: number;
  cagrPct: number;
  annVolPct: number;
  sharpeZero: number;
  shvCagrPct: number;
  shvTotalReturnPct: number;
  excessReturnAnnualPct: number;
  excessSharpeVsShv: number;
  sortinoVsShv: number;
  maxCloseDrawdownPct: number;
  worstDayDate: string;
  worstDayPct: number;
  worstTradePct: number;
  worstTradeAccountImpactPct: number;
  closedTrades: number;
  winTrades: number;
  lossTrades: number;
  winRatePct: number;
  avgWinNetReturnPct: number;
  avgLossNetReturnPct: number;
  profitFactor: number;
  expectancyPct: number;
  avgHoldSessions: number;
  medianHoldSessions: number;
  maxHoldSessions: number;
  maxHoldExceededDueToHalt: number;
  avgExposurePct: number;
  maxExposurePct: number;
  maxSinglePosWeightPct: number;
  maxConsecutiveLosses: number;
  gapStopCount: number;
  writeOffCount: number;
  terminalExitCount: number;
  initialStopCount: number;
  trailStopCount: number;
  timeExitCount: number;
  panelEndCount: number;
  skippedMissingEntry: number;
  skippedTerminalEntry: number;
  totalFees: number;
  totalSlippage: number;
  reconciliationDiffUsd: number;
  top3Symbols: string[];
  top3NetPnl: number;
  pnlExclTop3: number;
  returnExclTop3Pct: number;
  avgWinExclTop3Pct: number;
  excessSkewness: number;
  excessExcessKurtosis: number;
  tStatVsShv: number;
  psrVsZeroPct: number;
  dsrN36Pct: number;
  dsrNHistoricalPct: number;
}

export interface ReplayResult {
  factor: FactorId;
  costModel: string;
  ordering: OrderingMode;
  metrics: ReplayMetrics;
  trades: SwingTrade[];
  days: DailyMark[];
}

interface OpenPos {
  tradeId: number;
  signal: SwingSignal;
  symbol: string;
  entryIdx: number;
  entryDate: string;
  shares: number;
  entryFill: number;
  entryGrossCost: number;
  entryFee: number;
  entrySlipCost: number;
  entryEquityPct: number;
  initialStop: number;
  activeStop: number;
  peakClose: number;
  lastClose: number;
  stockIdx: number;
}

const EULER_GAMMA = 0.5772156649015329;

/** Standard normal CDF via Abramowitz & Stegun approximation (max error < 7.5e-8). */
export function normalCdf(x: number): number {
  if (!Number.isFinite(x)) return x > 0 ? 1 : 0;
  const sign = x < 0 ? -1 : 1;
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * z);
  const a1 = 0.254829592, a2 = -0.284496736, a3 = 1.421413741, a4 = -1.453152027, a5 = 1.061405429;
  const erf = 1 - (((((a5 * t + a4) * t + a3) * t + a2) * t + a1) * t) * Math.exp(-z * z);
  return 0.5 * (1 + sign * erf);
}

/** Inverse standard normal CDF (Acklam rational approximation). */
export function normalInvCdf(p: number): number {
  if (p <= 0) return -Infinity;
  if (p >= 1) return Infinity;
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2, -3.066479806614716e1, 2.506628277459239];
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];
  const pLow = 0.02425, pHigh = 1 - pLow;
  if (p < pLow) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (p <= pHigh) {
    const q = p - 0.5, r = q * q;
    return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q /
      (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
  }
  const q = Math.sqrt(-2 * Math.log(1 - p));
  return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
    ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
}

/**
 * Bailey & López de Prado (2014) Probabilistic Sharpe Ratio (PSR) against benchmark SR0.
 * Uses daily excess-return Sharpe (`srDaily`), sample count `nObs`, skewness, and Pearson kurtosis.
 */
export function probabilisticSharpe(
  srDaily: number,
  sr0Daily: number,
  nObs: number,
  skew: number,
  kurtosis: number
): number {
  if (nObs < 4 || !Number.isFinite(srDaily) || !Number.isFinite(sr0Daily)) return 0;
  const denomSq = 1 - skew * srDaily + ((kurtosis - 1) / 4) * srDaily * srDaily;
  if (denomSq <= 1e-12) return 0;
  const z = ((srDaily - sr0Daily) * Math.sqrt(nObs - 1)) / Math.sqrt(denomSq);
  return normalCdf(z);
}

/**
 * Bailey & López de Prado (2014) Deflated Sharpe Ratio (DSR) for N independent trials.
 * `srStdAnnual` is the cross-sectional std of annualized Sharpe ratios across trials (fallback 0.5).
 */
export function deflatedSharpe(
  srDaily: number,
  nObs: number,
  skew: number,
  kurtosis: number,
  nTrials: number,
  srStdAnnual: number
): number {
  if (nTrials <= 1) return probabilisticSharpe(srDaily, 0, nObs, skew, kurtosis);
  const stdDaily = Math.max(1e-6, srStdAnnual) / Math.sqrt(252);
  const z1 = normalInvCdf(1 - 1 / nTrials);
  const z2 = normalInvCdf(1 - 1 / (nTrials * Math.E));
  const sr0Daily = stdDaily * ((1 - EULER_GAMMA) * z1 + EULER_GAMMA * z2);
  return probabilisticSharpe(srDaily, sr0Daily, nObs, skew, kurtosis);
}

function orderSignals(signals: SwingSignal[], mode: OrderingMode): SwingSignal[] {
  const copy = signals.slice();
  if (mode === 'rankDesc') {
    copy.sort((a, b) => b.rankScore - a.rankScore || (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0));
  } else if (mode === 'rankAsc') {
    copy.sort((a, b) => a.rankScore - b.rankScore || (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0));
  } else if (mode === 'alphabetic') {
    copy.sort((a, b) => (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0));
  } else {
    copy.sort((a, b) => (b.symbol < a.symbol ? -1 : b.symbol > a.symbol ? 1 : 0));
  }
  return copy;
}

export function replaySwing(
  prepared: PreparedPanel,
  factor: FactorId,
  exitParams: BaseExitParams,
  byExecIdx: Map<number, SwingSignal[]>,
  config: ReplayConfig,
  shvDailyReturns: Float64Array,
  srStdAnnualForDsr = 0.5,
  historicalPriorTrials = 40368,
  trackBTrialCount = 36
): ReplayResult {
  const { panel, startIdx, stocks } = prepared;
  const lastIdx = panel.dates.length - 1;
  const symToIdx = new Map(stocks.map((s, i) => [s.symbol, i]));

  const feeRate = config.cost.feeBps / 10000;
  const slipRate = config.cost.slipBps / 10000;
  const minComm = config.cost.minCommissionUsd;
  const calcFee = (gross: number) => (gross > 0 ? Math.max(minComm, gross * feeRate) : 0);

  let cash = config.initialCapitalUsd;
  let prevEquity = config.initialCapitalUsd;
  let peakEquity = config.initialCapitalUsd;
  let nextTradeId = 1;
  let skippedMissingEntry = 0;
  let skippedTerminalEntry = 0;
  let maxSinglePosWeightPct = 0;

  const positions: OpenPos[] = [];
  const heldSet = new Set<string>();
  const trades: SwingTrade[] = [];
  const days: DailyMark[] = [];

  for (let d = startIdx; d <= lastIdx; d++) {
    const date = panel.dates[d];
    const startOfDayCash = cash;

    // 1. Entries at OPEN strictly from startOfDayCash (ZERO same-day sell proceeds reuse!).
    const pending = byExecIdx.get(d);
    if (pending && pending.length > 0 && positions.length < config.maxPositions) {
      const ordered = orderSignals(pending, config.ordering);
      let dailyOpened = 0;
      for (const sig of ordered) {
        if (positions.length >= config.maxPositions || dailyOpened >= config.maxDailyEntries) break;
        if (heldSet.has(sig.symbol)) continue;
        const sIdx = symToIdx.get(sig.symbol);
        if (sIdx === undefined) continue;
        const ist = stocks[sIdx];
        const k = ist.barAt[d];
        if (k < 0 || ist.halted.has(d)) {
          skippedMissingEntry++;
          continue;
        }
        const bar = ist.stock.bars[k];
        // Open-time validity depends strictly on open[d] (never peeks at later H/L/C).
        if (!isValidOpen(bar)) {
          skippedMissingEntry++;
          continue;
        }
        // Do not open on a stock's exact terminal session if termination prevents holding past today.
        if (ist.stock.terminal !== undefined && d >= ist.stock.terminal) {
          skippedTerminalEntry++;
          continue;
        }

        const rawOpen = bar[0];
        const fillPrice = rawOpen * (1 + slipRate);
        const slotBudget = Math.min(cash, prevEquity * config.slotTargetWeight);
        // Solve gross + max(minComm, gross*feeRate) <= slotBudget strictly (with tiny FP cushion)
        let grossCost = Math.max(0, (slotBudget - 1e-6) / (1 + feeRate));
        let fee = calcFee(grossCost);
        if (grossCost + fee > slotBudget) {
          grossCost = Math.max(0, slotBudget - minComm - 1e-6);
          fee = calcFee(grossCost);
        }
        if (grossCost <= 1e-6 || grossCost + fee > cash + 1e-9) continue;

        const shares = grossCost / fillPrice;
        const slipCost = shares * (fillPrice - rawOpen);
        cash = Math.max(0, cash - grossCost - fee);
        const initialStop = fillPrice * (1 - exitParams.stopPct);
        const entryEquityPct = prevEquity > 0 ? (100 * grossCost) / prevEquity : 0;
        if (entryEquityPct > maxSinglePosWeightPct) maxSinglePosWeightPct = entryEquityPct;

        positions.push({
          tradeId: nextTradeId++,
          signal: sig,
          symbol: sig.symbol,
          entryIdx: d,
          entryDate: date,
          shares,
          entryFill: fillPrice,
          entryGrossCost: grossCost,
          entryFee: fee,
          entrySlipCost: slipCost,
          entryEquityPct,
          initialStop,
          activeStop: initialStop,
          peakClose: fillPrice,
          lastClose: rawOpen,
          stockIdx: sIdx,
        });
        heldSet.add(sig.symbol);
        dailyOpened++;
      }
    }

    // Ensure no accidental overdraft of start-of-day settled cash.
    if (cash < -1e-6 || cash > startOfDayCash + 1e-6) {
      throw new Error(`Cash invariant broken at open ${date}: cash=${cash}, start=${startOfDayCash}`);
    }

    // 2. Intraday stops & close exits. Proceeds enter endOfDayProceeds (available strictly at d+1).
    let endOfDayProceeds = 0;
    const survivors: OpenPos[] = [];
    for (const pos of positions) {
      const ist = stocks[pos.stockIdx];
      const isTerminal = ist.stock.terminal !== undefined && d === ist.stock.terminal;
      const isPastTerminal = ist.stock.terminal !== undefined && d > ist.stock.terminal;
      const k = ist.barAt[d];
      const bar = k >= 0 ? ist.stock.bars[k] : null;
      const openUsable = bar !== null && !ist.halted.has(d) && isValidOpen(bar);
      const usableBar = bar !== null && !ist.halted.has(d) && isValidOhlc(bar);

      let exitPrice: number | null = null;
      let exitSlip = 0;
      let exitFee = 0;
      let reason: ExitReason | null = null;
      let gapStop = false;

      if ((isTerminal || isPastTerminal) && ist.stock.writeOff) {
        exitPrice = 0;
        exitSlip = 0;
        exitFee = 0;
        reason = 'write_off';
      } else if (d > pos.entryIdx && openUsable && bar![0] <= pos.activeStop) {
        // Conservative gap-at-open fill checked strictly from open[d] (even if later H/L/C are corrupt!).
        const o = bar![0];
        exitPrice = o * (1 - slipRate);
        exitSlip = pos.shares * (o - exitPrice);
        exitFee = calcFee(pos.shares * exitPrice);
        reason = 'gap_stop';
        gapStop = true;
      } else if (!usableBar) {
        if (isTerminal || isPastTerminal) {
          const rawExit = pos.lastClose;
          exitPrice = rawExit * (1 - slipRate);
          exitSlip = pos.shares * (rawExit - exitPrice);
          exitFee = calcFee(pos.shares * exitPrice);
          reason = 'terminal_missing_mark';
        } else if (d === lastIdx) {
          const rawExit = pos.lastClose;
          exitPrice = rawExit * (1 - slipRate);
          exitSlip = pos.shares * (rawExit - exitPrice);
          exitFee = calcFee(pos.shares * exitPrice);
          reason = 'panel_end';
        }
      } else {
        const [o, , l, c] = bar!;
        pos.lastClose = c;
        // holdSessions counts overnight trading-session intervals (entry open d0 -> exit close dN = N).
        const holdSessions = d - pos.entryIdx;
        const isTrailing = pos.activeStop > pos.initialStop + 1e-12;

        if (l <= pos.activeStop) {
          const stopPx = Math.min(pos.activeStop, o);
          exitPrice = stopPx * (1 - slipRate);
          exitSlip = pos.shares * (stopPx - exitPrice);
          exitFee = calcFee(pos.shares * exitPrice);
          reason = isTrailing ? 'trail_stop' : 'initial_stop';
        } else if (holdSessions >= exitParams.maxHoldDays) {
          exitPrice = c * (1 - slipRate);
          exitSlip = pos.shares * (c - exitPrice);
          exitFee = calcFee(pos.shares * exitPrice);
          reason = 'time_exit';
        } else if (isTerminal) {
          exitPrice = c * (1 - slipRate);
          exitSlip = pos.shares * (c - exitPrice);
          exitFee = calcFee(pos.shares * exitPrice);
          reason = 'terminal_exit';
        } else if (d === lastIdx) {
          exitPrice = c * (1 - slipRate);
          exitSlip = pos.shares * (c - exitPrice);
          exitFee = calcFee(pos.shares * exitPrice);
          reason = 'panel_end';
        } else {
          // Update trailing stop strictly at close d for session d+1!
          if (c > pos.peakClose) pos.peakClose = c;
          const candidateTrail = pos.peakClose * (1 - exitParams.trailPct);
          if (candidateTrail > pos.activeStop) pos.activeStop = candidateTrail;
        }
      }

      if (reason !== null && exitPrice !== null) {
        const grossProceeds = pos.shares * exitPrice;
        const netProceeds = Math.max(0, grossProceeds - exitFee);
        // If minCommission exceeds tiny remaining value, deduct full proceeds down to 0 and record fee cap.
        const actualFee = exitFee > grossProceeds ? grossProceeds : exitFee;
        endOfDayProceeds += netProceeds;
        const totalFees = pos.entryFee + actualFee;
        const totalSlip = pos.entrySlipCost + exitSlip;
        const netPnl = netProceeds - (pos.entryGrossCost + pos.entryFee);
        const returnPct = (100 * netPnl) / (pos.entryGrossCost + pos.entryFee);

        trades.push({
          tradeId: pos.tradeId,
          factor,
          symbol: pos.symbol,
          signalDate: pos.signal.signalDate,
          entryDate: pos.entryDate,
          exitDate: date,
          entryIdx: pos.entryIdx,
          exitIdx: d,
          holdSessions: d - pos.entryIdx,
          shares: pos.shares,
          entryPrice: pos.entryFill,
          exitPrice,
          initialStop: pos.initialStop,
          finalStop: pos.activeStop,
          gapStop,
          exitReason: reason,
          grossCost: pos.entryGrossCost,
          grossProceeds,
          fees: totalFees,
          slippageCost: totalSlip,
          netPnl,
          returnPct,
          entryEquityPct: pos.entryEquityPct,
          rankScore: pos.signal.rankScore,
        });
        heldSet.delete(pos.symbol);
      } else {
        survivors.push(pos);
      }
    }

    positions.length = 0;
    positions.push(...survivors);
    cash += endOfDayProceeds;

    let invested = 0;
    for (const pos of positions) {
      const mkt = pos.shares * pos.lastClose;
      invested += mkt;
    }
    const equity = cash + invested;
    if (!(equity > 0 && Number.isFinite(equity))) {
      throw new Error(`Invalid equity on ${date}: ${equity}`);
    }
    peakEquity = Math.max(peakEquity, equity);
    const drawdownPct = 100 * (1 - equity / peakEquity);
    const dailyReturnPct = 100 * (equity / prevEquity - 1);
    const exposurePct = (100 * invested) / equity;
    const shvRetPct = (shvDailyReturns[d] ?? 0) * 100;

    days.push({
      date,
      equity,
      cash,
      invested,
      exposurePct,
      drawdownPct,
      dailyReturnPct,
      activePositions: positions.length,
      shvReturnPct: shvRetPct,
    });
    prevEquity = equity;
  }

  // Exact ledger reconciliation check.
  const sumNetPnl = trades.reduce((acc, t) => acc + t.netPnl, 0);
  const finalEquity = days[days.length - 1].equity;
  const reconciliationDiffUsd = Math.abs(config.initialCapitalUsd + sumNetPnl - finalEquity);
  if (positions.length !== 0 || reconciliationDiffUsd > 1e-4) {
    throw new Error(`Reconciliation failed: open=${positions.length}, diff=${reconciliationDiffUsd}`);
  }

  // Compute metrics strictly on the 100% active equity curve.
  const n = days.length;
  const totalReturnPct = 100 * (finalEquity / config.initialCapitalUsd - 1);
  const elapsedDays = 1 + (Date.parse(days[n - 1].date) - Date.parse(days[0].date)) / 86400000;
  const years = Math.max(1 / 365.2425, elapsedDays / 365.2425);
  const cagrPct = 100 * (Math.pow(finalEquity / config.initialCapitalUsd, 1 / years) - 1);

  const rets = days.map((d) => d.dailyReturnPct / 100);
  const shvRets = days.map((d) => d.shvReturnPct / 100);
  const excess = rets.map((r, i) => r - shvRets[i]);

  let shvCum = 1;
  for (const r of shvRets) shvCum *= 1 + r;
  const shvTotalReturnPct = 100 * (shvCum - 1);
  const shvCagrPct = 100 * (Math.pow(shvCum, 1 / years) - 1);

  const mean = (arr: number[]) => arr.reduce((a, b) => a + b, 0) / Math.max(1, arr.length);
  const muP = mean(rets);
  const muE = mean(excess);
  const sdP = n > 1 ? Math.sqrt(rets.reduce((a, r) => a + (r - muP) ** 2, 0) / (n - 1)) : 0;
  const sdE = n > 1 ? Math.sqrt(excess.reduce((a, r) => a + (r - muE) ** 2, 0) / (n - 1)) : 0;
  const downE = n > 1 ? Math.sqrt(excess.reduce((a, r) => a + Math.min(0, r) ** 2, 0) / n) : 0;

  const annVolPct = sdP * Math.sqrt(252) * 100;
  const srZeroDaily = sdP > 1e-12 ? muP / sdP : 0;
  const srExcessDaily = sdE > 1e-12 ? muE / sdE : 0;
  const sharpeZero = srZeroDaily * Math.sqrt(252);
  const excessSharpeVsShv = srExcessDaily * Math.sqrt(252);
  const sortinoVsShv = downE > 1e-12 ? (muE / downE) * Math.sqrt(252) : 0;
  const excessReturnAnnualPct = muE * 252 * 100;

  // Higher moments of daily excess returns for exact PSR/DSR.
  const skew =
    sdE > 1e-12 && n > 2
      ? excess.reduce((a, r) => a + Math.pow((r - muE) / sdE, 3), 0) / n
      : 0;
  const pearsonKurt =
    sdE > 1e-12 && n > 3
      ? excess.reduce((a, r) => a + Math.pow((r - muE) / sdE, 4), 0) / n
      : 3;

  const tStatVsShv = srExcessDaily * Math.sqrt(n);
  const psrVsZeroPct = 100 * probabilisticSharpe(srExcessDaily, 0, n, skew, pearsonKurt);
  const dsrN36Pct = 100 * deflatedSharpe(srExcessDaily, n, skew, pearsonKurt, trackBTrialCount, srStdAnnualForDsr);
  const dsrNHistoricalPct =
    100 * deflatedSharpe(srExcessDaily, n, skew, pearsonKurt, historicalPriorTrials + trackBTrialCount, srStdAnnualForDsr);

  const maxCloseDrawdownPct = Math.max(...days.map((d) => d.drawdownPct));
  const worstDay = days.reduce((w, d) => (d.dailyReturnPct < w.dailyReturnPct ? d : w), days[0]);
  const avgExposurePct = mean(days.map((d) => d.exposurePct));
  const maxExposurePct = Math.max(...days.map((d) => d.exposurePct));

  const winners = trades.filter((t) => t.netPnl > 0);
  const losers = trades.filter((t) => t.netPnl <= 0);
  const winRatePct = trades.length > 0 ? (100 * winners.length) / trades.length : 0;
  const avgWinNetReturnPct = winners.length > 0 ? mean(winners.map((t) => t.returnPct)) : 0;
  const avgLossNetReturnPct = losers.length > 0 ? mean(losers.map((t) => t.returnPct)) : 0;
  const grossWinDollars = winners.reduce((a, t) => a + t.netPnl, 0);
  const grossLossDollars = Math.abs(losers.reduce((a, t) => a + t.netPnl, 0));
  const profitFactor = grossLossDollars > 1e-9 ? grossWinDollars / grossLossDollars : grossWinDollars > 0 ? 999 : 0;
  const expectancyPct = trades.length > 0 ? mean(trades.map((t) => t.returnPct)) : 0;

  const holds = trades.map((t) => t.holdSessions).sort((a, b) => a - b);
  const avgHoldSessions = holds.length > 0 ? mean(holds) : 0;
  const medianHoldSessions =
    holds.length > 0 ? (holds.length % 2 ? holds[(holds.length - 1) / 2] : (holds[holds.length / 2 - 1] + holds[holds.length / 2]) / 2) : 0;
  const maxHoldSessions = holds.length > 0 ? holds[holds.length - 1] : 0;

  const worstTradePct = trades.length > 0 ? Math.min(...trades.map((t) => t.returnPct)) : 0;
  const worstTradeAccountImpactPct =
    trades.length > 0
      ? Math.min(
          ...trades.map((t) => {
            const baseIdx = Math.max(0, t.entryIdx - startIdx - 1);
            const eq = t.entryIdx > startIdx ? days[baseIdx].equity : config.initialCapitalUsd;
            return (100 * t.netPnl) / eq;
          })
        )
      : 0;

  // Max consecutive losses ordered by exit index, then tradeId.
  const closedOrdered = trades.slice().sort((a, b) => a.exitIdx - b.exitIdx || a.tradeId - b.tradeId);
  let streak = 0, maxConsecutiveLosses = 0;
  for (const t of closedOrdered) {
    streak = t.netPnl < 0 ? streak + 1 : 0;
    if (streak > maxConsecutiveLosses) maxConsecutiveLosses = streak;
  }

  // Top-3 contributor exclusion stress (by ticker net PnL).
  const byTicker = new Map<string, number>();
  for (const t of trades) byTicker.set(t.symbol, (byTicker.get(t.symbol) ?? 0) + t.netPnl);
  const top3 = [...byTicker.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3);
  const top3Set = new Set(top3.map(([s]) => s));
  const top3NetPnl = top3.reduce((a, [, v]) => a + v, 0);
  const pnlExclTop3 = sumNetPnl - top3NetPnl;
  const returnExclTop3Pct = (100 * pnlExclTop3) / config.initialCapitalUsd;
  const winnersExclTop3 = winners.filter((t) => !top3Set.has(t.symbol));
  const avgWinExclTop3Pct = winnersExclTop3.length > 0 ? mean(winnersExclTop3.map((t) => t.returnPct)) : 0;

  const countReason = (r: ExitReason) => trades.filter((t) => t.exitReason === r).length;

  return {
    factor,
    costModel: config.cost.name,
    ordering: config.ordering,
    metrics: {
      startDate: days[0].date,
      endDate: days[n - 1].date,
      sessions: n,
      initialCapital: config.initialCapitalUsd,
      finalEquity,
      totalReturnPct,
      cagrPct,
      annVolPct,
      sharpeZero,
      shvCagrPct,
      shvTotalReturnPct,
      excessReturnAnnualPct,
      excessSharpeVsShv,
      sortinoVsShv,
      maxCloseDrawdownPct,
      worstDayDate: worstDay.date,
      worstDayPct: worstDay.dailyReturnPct,
      worstTradePct,
      worstTradeAccountImpactPct,
      closedTrades: trades.length,
      winTrades: winners.length,
      lossTrades: losers.length,
      winRatePct,
      avgWinNetReturnPct,
      avgLossNetReturnPct,
      profitFactor,
      expectancyPct,
      avgHoldSessions,
      medianHoldSessions,
      maxHoldSessions,
      maxHoldExceededDueToHalt: trades.filter((t) => t.holdSessions > exitParams.maxHoldDays).length,
      avgExposurePct,
      maxExposurePct,
      maxSinglePosWeightPct,
      maxConsecutiveLosses,
      gapStopCount: countReason('gap_stop'),
      writeOffCount: countReason('write_off'),
      terminalExitCount: countReason('terminal_exit') + countReason('terminal_missing_mark'),
      initialStopCount: countReason('initial_stop'),
      trailStopCount: countReason('trail_stop'),
      timeExitCount: countReason('time_exit'),
      panelEndCount: countReason('panel_end'),
      skippedMissingEntry,
      skippedTerminalEntry,
      totalFees: trades.reduce((a, t) => a + t.fees, 0),
      totalSlippage: trades.reduce((a, t) => a + t.slippageCost, 0),
      reconciliationDiffUsd,
      top3Symbols: top3.map(([s]) => s),
      top3NetPnl,
      pnlExclTop3,
      returnExclTop3Pct,
      avgWinExclTop3Pct,
      excessSkewness: skew,
      excessExcessKurtosis: pearsonKurt - 3,
      tStatVsShv,
      psrVsZeroPct,
      dsrN36Pct,
      dsrNHistoricalPct,
    },
    trades,
    days,
  };
}
