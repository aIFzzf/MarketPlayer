/**
 * Short-Term Track B: 3 orthogonal, low-degree-of-freedom, strictly causal swing factors.
 * RESEARCH ONLY: zero live orders, zero cron, zero lookahead.
 *
 * 1. pead_gap_go  — Post-Earnings Announcement Drift / Earnings Gap-and-Go (PIT SEC 8-K Item 2.02)
 * 2. vcp_breakout — Volatility Squeeze / VCP Breakout in Stage-2 uptrend
 * 3. mom_pullback — High-Momentum Leader Low-Volume Pullback & Turn-Up (NOT crash-buying)
 */
import type { USInstrument, USPanel } from './short-us-signals';

export type FactorId = 'pead_gap_go' | 'vcp_breakout' | 'mom_pullback';

export interface BaseExitParams {
  stopPct: number;
  trailPct: number;
  maxHoldDays: number;
}

export interface PeadParams extends BaseExitParams {
  minGapPct: number;
  minVolRatio: number;
  minCloseLoc: number;
}

export interface VcpParams extends BaseExitParams {
  maxBbPctRank: number;
  breakoutLookback: number;
  minVolRatio: number;
}

export interface MomPullbackParams extends BaseExitParams {
  minRs63: number;
  minPullbackPct: number;
  maxPullbackVolRatio: number;
}

export type SwingParams = PeadParams | VcpParams | MomPullbackParams;

export interface SharedFilters {
  minPriceUsd: number;
  minAvgDollarVol20Usd: number;
}

export interface SwingSignal {
  factor: FactorId;
  symbol: string;
  signalIdx: number;
  signalDate: string;
  /** Always signalIdx + 1 (execute strictly at next session open). */
  execIdx: number;
  rankScore: number;
  meta: Record<string, number | string>;
}

/**
 * Exact session-index -> compact bar-index mapping for one instrument.
 * Correctly handles omitted missing sessions (e.g. in combined2011) so bar lookups never drift.
 */
export interface IndexedStock {
  symbol: string;
  stock: USInstrument;
  /** Length = panel.dates.length; -1 means no observed bar on that session. */
  barAt: Int32Array;
  /** Compact array of session indices corresponding to stock.bars[k]. */
  sessionOfBar: Int32Array;
  halted: Set<number>;
  missingVol: Set<number>;
  /** Deduplicated PIT disclosure session indices mapped to earliest filedDate. */
  disclosureMap: Map<number, string>;
}

export interface PreparedPanel {
  panel: USPanel;
  startIdx: number;
  stocks: IndexedStock[];
  spyClose: Float64Array;
}

export interface PrecomputedFactorStats {
  /** Number of PIT disclosures evaluated (for audit logging). */
  peadDisclosureCount: number;
  /** Number of stocks indexed. */
  stockCount: number;
  /** Start session index (>= panel.earliest). */
  startIdx: number;
}

export function indexStock(symbol: string, stock: USInstrument, totalDates: number, dates?: string[]): IndexedStock {
  const missingSet = new Set(stock.missing ?? []);
  const halted = new Set(stock.halts ?? []);
  const missingVol = new Set(stock.missingVolume ?? []);
  const barAt = new Int32Array(totalDates).fill(-1);
  const sessionOfBar = new Int32Array(stock.bars.length).fill(-1);

  let k = 0;
  const maxSession = stock.terminal !== undefined ? Math.min(stock.terminal, totalDates - 1) : totalDates - 1;
  for (let s = stock.first; s <= maxSession; s++) {
    if (missingSet.has(s)) continue;
    if (k >= stock.bars.length) {
      throw new Error(`Bar count underflow for ${symbol}: expected session ${s} within ${stock.bars.length} bars`);
    }
    barAt[s] = k;
    sessionOfBar[k] = s;
    k++;
  }
  if (k !== stock.bars.length) {
    throw new Error(`Bar count mismatch for ${symbol}: mapped ${k} sessions but stock.bars.length=${stock.bars.length}`);
  }

  // Deduplicate disclosures that map to the same first-visible session open.
  // Causal guard: if panel dates are supplied, reject any disclosure visible strictly before its filedDate.
  const disclosureMap = new Map<number, string>();
  for (const [discIdx, filedDate] of stock.disclosures) {
    if (discIdx < 0 || discIdx >= totalDates) continue;
    if (dates && dates[discIdx] < filedDate) continue;
    const prev = disclosureMap.get(discIdx);
    if (!prev || filedDate < prev) disclosureMap.set(discIdx, filedDate);
  }

  return { symbol, stock, barAt, sessionOfBar, halted, missingVol, disclosureMap };
}

export function preparePanel(panel: USPanel): PreparedPanel {
  const totalDates = panel.dates.length;
  let startIdx = panel.dates.findIndex((d) => d >= panel.earliest);
  if (startIdx < 0) throw new Error(`Earliest date ${panel.earliest} not found in panel`);
  const spyClose = new Float64Array(totalDates);
  for (let i = 0; i < totalDates; i++) spyClose[i] = panel.spy[i][1];

  const symbols = Object.keys(panel.stocks).sort();
  const stocks = symbols.map((sym) => indexStock(sym, panel.stocks[sym], totalDates, panel.dates));
  return { panel, startIdx, stocks, spyClose };
}

/** Open-time validity guard: depends strictly on open price (never peeks at later H/L/C). */
export function isValidOpen(bar: [number, number, number, number]): boolean {
  const o = bar[0];
  return o > 0 && Number.isFinite(o);
}

/** Valid bar guard: finite positive OHLC with high >= low. */
export function isValidOhlc(bar: [number, number, number, number]): boolean {
  const [o, h, l, c] = bar;
  return o > 0 && h > 0 && l > 0 && c > 0 && h >= l && Number.isFinite(o + h + l + c);
}

/** Mean of arr[from..to] inclusive. */
function sliceMean(arr: number[], from: number, to: number): number {
  let sum = 0;
  for (let i = from; i <= to; i++) sum += arr[i];
  return sum / (to - from + 1);
}

/**
 * Generates strictly causal signals for a single factor & parameter set.
 * Returns Map<execIdx, SwingSignal[]> so the replay engine executes signals strictly at open of execIdx.
 */
export function generateSignalsForFactor(
  prepared: PreparedPanel,
  factor: FactorId,
  params: SwingParams,
  shared: SharedFilters
): { byExecIdx: Map<number, SwingSignal[]>; totalSignals: number; stats: PrecomputedFactorStats } {
  const { panel, startIdx, stocks, spyClose } = prepared;
  const totalDates = panel.dates.length;
  const byExecIdx = new Map<number, SwingSignal[]>();
  let totalSignals = 0;
  let peadDisclosureCount = 0;

  const pushSignal = (sig: SwingSignal) => {
    if (sig.execIdx >= totalDates) return;
    let bucket = byExecIdx.get(sig.execIdx);
    if (!bucket) {
      bucket = [];
      byExecIdx.set(sig.execIdx, bucket);
    }
    bucket.push(sig);
    totalSignals++;
  };

  for (const idxStock of stocks) {
    const { symbol, stock, barAt, sessionOfBar, halted, missingVol, disclosureMap } = idxStock;
    const nBars = stock.bars.length;
    // Do NOT gate on full-sample nBars (would leak future availability/delisting into early bars).
    // All rolling lookbacks check the strictly causal bar index `k` instead.
    if (nBars === 0) continue;

    // Precompute compact per-bar arrays for fast strictly-causal rolling calculations.
    const closes = new Float64Array(nBars);
    const highs = new Float64Array(nBars);
    const lows = new Float64Array(nBars);
    const opens = new Float64Array(nBars);
    const vols = new Float64Array(nBars);
    const dvols = new Float64Array(nBars);
    const validTrade = new Uint8Array(nBars);
    const validVol = new Uint8Array(nBars);

    // Prefix sums for O(1) SMA and volume averages over valid bars.
    const cSum = new Float64Array(nBars + 1);
    const cSqSum = new Float64Array(nBars + 1);
    const vSum = new Float64Array(nBars + 1);
    const dvSum = new Float64Array(nBars + 1);

    for (let k = 0; k < nBars; k++) {
      const s = sessionOfBar[k];
      const bar = stock.bars[k];
      const v = stock.volumes[k];
      const okBar = isValidOhlc(bar) && !halted.has(s);
      const okVol = okBar && !missingVol.has(s) && v > 0 && Number.isFinite(v);
      opens[k] = bar[0];
      highs[k] = bar[1];
      lows[k] = bar[2];
      closes[k] = bar[3];
      vols[k] = okVol ? v : 0;
      dvols[k] = okVol ? bar[3] * v : 0;
      validTrade[k] = okBar ? 1 : 0;
      validVol[k] = okVol ? 1 : 0;
      cSum[k + 1] = cSum[k] + bar[3];
      cSqSum[k + 1] = cSqSum[k] + bar[3] * bar[3];
      vSum[k + 1] = vSum[k] + vols[k];
      dvSum[k + 1] = dvSum[k] + dvols[k];
    }

    // Track rolling 20-day valid volume count helper via prefix sum.
    const validVolCount = new Int32Array(nBars + 1);
    const validBarCount = new Int32Array(nBars + 1);
    for (let k = 0; k < nBars; k++) {
      validVolCount[k + 1] = validVolCount[k] + validVol[k];
      validBarCount[k + 1] = validBarCount[k] + validTrade[k];
    }

    if (factor === 'pead_gap_go') {
      const p = params as PeadParams;
      for (const [discIdx, filedDate] of disclosureMap) {
        if (discIdx < startIdx || discIdx >= totalDates - 1) continue;
        peadDisclosureCount++;
        const k = barAt[discIdx];
        if (k < 21 || !validTrade[k] || !validVol[k]) continue;
        // Require prior observed bar to be recent (<= 5 calendar sessions back).
        const prevS = sessionOfBar[k - 1];
        if (discIdx - prevS > 5 || !validTrade[k - 1]) continue;
        // Strict liquidity & price guards ending at t-1 (dollarVol/vol20) and t close (price).
        if (validVolCount[k] - validVolCount[k - 20] < 18) continue;
        const avgVol20 = (vSum[k] - vSum[k - 20]) / (validVolCount[k] - validVolCount[k - 20]);
        const avgDv20 = (dvSum[k] - dvSum[k - 20]) / (validVolCount[k] - validVolCount[k - 20]);
        if (avgVol20 <= 0 || avgDv20 < shared.minAvgDollarVol20Usd) continue;
        const c = closes[k], o = opens[k], h = highs[k], l = lows[k], prevC = closes[k - 1];
        if (c < shared.minPriceUsd || prevC <= 0) continue;

        const gapPct = o / prevC - 1;
        const retPct = c / prevC - 1;
        const volRatio = vols[k] / avgVol20;
        const range = h - l;
        const closeLoc = range > 0 ? (c - l) / range : 0;

        // Gap-and-Go: gap up at open, holds green (close > open), volume surge, strong closing location.
        if (gapPct >= p.minGapPct && c > o && volRatio >= p.minVolRatio && closeLoc >= p.minCloseLoc) {
          pushSignal({
            factor,
            symbol,
            signalIdx: discIdx,
            signalDate: panel.dates[discIdx],
            execIdx: discIdx + 1,
            rankScore: retPct * Math.log(1 + volRatio),
            meta: { filedDate, gapPct, retPct, volRatio, closeLoc, avgDv20 },
          });
        }
      }
      continue;
    }

    if (factor === 'vcp_breakout') {
      const p = params as VcpParams;
      // Precompute causal 20-day Bollinger Band width ending at k (computed strictly from [k-19..k]).
      const bbWidth = new Float64Array(nBars).fill(NaN);
      for (let k = 19; k < nBars; k++) {
        if (validBarCount[k + 1] - validBarCount[k - 19] < 18) continue;
        const mean = (cSum[k + 1] - cSum[k - 19]) / 20;
        if (mean <= 0) continue;
        const variance = Math.max(0, (cSqSum[k + 1] - cSqSum[k - 19]) / 20 - mean * mean);
        bbWidth[k] = (4 * Math.sqrt(variance)) / mean;
      }

      const rankWin = 120;
      const bbHistory: number[] = [];
      for (let k = 200; k < nBars; k++) {
        const s = sessionOfBar[k];
        if (s < startIdx || s >= totalDates - 1) continue;
        if (!validTrade[k] || !validVol[k] || !validTrade[k - 1]) continue;
        if (closes[k] < shared.minPriceUsd) continue;
        if (validVolCount[k] - validVolCount[k - 20] < 18) continue;
        const avgVol20 = (vSum[k] - vSum[k - 20]) / (validVolCount[k] - validVolCount[k - 20]);
        const avgDv20 = (dvSum[k] - dvSum[k - 20]) / (validVolCount[k] - validVolCount[k - 20]);
        if (avgVol20 <= 0 || avgDv20 < shared.minAvgDollarVol20Usd) continue;

        // Strictly causal Stage-2 uptrend ending at k-1.
        const sma50Prev = (cSum[k] - cSum[k - 50]) / 50;
        const sma200Prev = (cSum[k] - cSum[k - 200]) / 200;
        if (!(closes[k - 1] > sma50Prev && sma50Prev > sma200Prev)) continue;

        // Causal 120-day percentile rank of bbWidth[k-1] over bbWidth[k-120..k-1].
        const curBb = bbWidth[k - 1];
        if (!Number.isFinite(curBb)) continue;
        bbHistory.length = 0;
        const fromBb = Math.max(19, k - rankWin);
        for (let j = fromBb; j <= k - 1; j++) {
          if (Number.isFinite(bbWidth[j])) bbHistory.push(bbWidth[j]);
        }
        if (bbHistory.length < 60) continue;
        let below = 0;
        for (let j = 0; j < bbHistory.length; j++) if (bbHistory[j] <= curBb) below++;
        const bbPctRank = below / bbHistory.length;
        if (bbPctRank > p.maxBbPctRank) continue;

        // Breakout above prior N-day high [k-lookback .. k-1] with volume expansion.
        const lb = Math.max(5, Math.min(k, Math.round(p.breakoutLookback)));
        let priorHigh = 0;
        for (let j = k - lb; j <= k - 1; j++) {
          if (validTrade[j] && highs[j] > priorHigh) priorHigh = highs[j];
        }
        const volRatio = vols[k] / avgVol20;
        if (priorHigh > 0 && closes[k] > priorHigh && closes[k] > opens[k] && volRatio >= p.minVolRatio) {
          pushSignal({
            factor,
            symbol,
            signalIdx: s,
            signalDate: panel.dates[s],
            execIdx: s + 1,
            rankScore: (1 - bbPctRank) * Math.log(1 + volRatio),
            meta: { bbPctRank, bbWidthPrev: curBb, priorHigh, volRatio, avgDv20 },
          });
        }
      }
      continue;
    }

    if (factor === 'mom_pullback') {
      const p = params as MomPullbackParams;
      const maxPullbackCap = 0.15; // Fixed structural cap distinguishing pullback from crash.
      for (let k = 200; k < nBars; k++) {
        const s = sessionOfBar[k];
        if (s < startIdx || s >= totalDates - 1) continue;
        if (!validTrade[k] || !validTrade[k - 1] || !validVol[k - 1]) continue;
        if (closes[k] < shared.minPriceUsd) continue;
        if (validVolCount[k] - validVolCount[k - 20] < 18) continue;
        if (validVolCount[k] - validVolCount[k - 5] < 4) continue;

        const avgVol20 = (vSum[k] - vSum[k - 20]) / (validVolCount[k] - validVolCount[k - 20]);
        const avgVol5 = (vSum[k] - vSum[k - 5]) / (validVolCount[k] - validVolCount[k - 5]);
        const avgDv20 = (dvSum[k] - dvSum[k - 20]) / (validVolCount[k] - validVolCount[k - 20]);
        if (avgVol20 <= 0 || avgDv20 < shared.minAvgDollarVol20Usd) continue;

        // Strictly causal uptrend ending at k-1.
        const sma50Prev = (cSum[k] - cSum[k - 50]) / 50;
        const sma200Prev = (cSum[k] - cSum[k - 200]) / 200;
        if (!(closes[k - 1] > sma200Prev && sma50Prev > sma200Prev)) continue;

        // 63-day relative strength vs SPY ending strictly at k-1.
        if (k < 64) continue;
        const prevS = sessionOfBar[k - 1];
        const refS = sessionOfBar[k - 64];
        if (refS < 0 || prevS < 0 || closes[k - 64] <= 0 || spyClose[refS] <= 0 || spyClose[prevS] <= 0) continue;
        const stockRet63 = closes[k - 1] / closes[k - 64] - 1;
        const spyRet63 = spyClose[prevS] / spyClose[refS] - 1;
        const rs63 = stockRet63 - spyRet63;
        if (rs63 < p.minRs63) continue;

        // Healthy quiet pullback from 20-day high ending at k-1.
        let high20 = 0;
        for (let j = k - 20; j <= k - 1; j++) {
          if (validTrade[j] && highs[j] > high20) high20 = highs[j];
        }
        if (high20 <= 0) continue;
        const pullbackDepth = 1 - lows[k - 1] / high20;
        const pbVolRatio = avgVol5 / avgVol20;
        if (pullbackDepth < p.minPullbackPct || pullbackDepth > maxPullbackCap) continue;
        if (pbVolRatio > p.maxPullbackVolRatio) continue;

        // Turn-up confirmation on session k: green bar closing strictly above prior day's high.
        if (closes[k] > highs[k - 1] && closes[k] > opens[k]) {
          pushSignal({
            factor,
            symbol,
            signalIdx: s,
            signalDate: panel.dates[s],
            execIdx: s + 1,
            rankScore: rs63,
            meta: { rs63, stockRet63, spyRet63, pullbackDepth, pbVolRatio, avgDv20 },
          });
        }
      }
    }
  }

  // Deterministic canonical order inside each execution day bucket.
  for (const bucket of byExecIdx.values()) {
    bucket.sort((a, b) => b.rankScore - a.rankScore || (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0));
  }

  // Unused helper sanity export note: keep sliceMean local to avoid lint warnings.
  void sliceMean;

  return {
    byExecIdx,
    totalSignals,
    stats: { peadDisclosureCount, stockCount: stocks.length, startIdx },
  };
}
