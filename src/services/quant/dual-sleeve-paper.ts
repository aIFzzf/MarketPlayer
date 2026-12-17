import { z } from 'zod';
import { CHART_MARKETS, ChartMarket } from '../../types/market';
import { logger } from '../../utils/logger';
import { calculateEMA } from '../indicators/ema';
import { calculateKDJ } from '../indicators/kdj';
import { calculateMACD } from '../indicators/macd';
import { calculateRSI } from '../indicators/rsi';
import { getMacroLeiOverview, type MacroLeiOverview, type MacroLeiStatus } from '../market-data/macro-lei';
import { candlesticks, quote } from '../market-data/public-fallback';
import { normalizeSymbol } from '../market-data/symbol';
import type { Candlestick, Quote } from '../market-data/types';
import { PaperAccount, PaperPosition, PaperTrade, PaperTrader, paperTrader } from './paper-trader';

export type SleeveId = 'long_term' | 'short_term';

export interface SleeveUniverseInstrument {
  symbol: string;
  market: ChartMarket;
  role?: 'core' | 'defensive_cash' | 'defensive_hedge' | 'swing';
}

export const LONG_TERM_BUDGET_PCT = 60;
export const SHORT_TERM_BUDGET_PCT = 40;
export const DEFAULT_SHORT_TERM_INTERVAL_SECONDS = 300; // 5 min for tactical US swing trades
export const DEFAULT_LONG_TERM_INTERVAL_SECONDS = 3600; // 60 min for macro + EMA core rebalance
export const DEFAULT_AUTO_INTERVAL_SECONDS = DEFAULT_SHORT_TERM_INTERVAL_SECONDS;

export const LONG_TERM_RISK_BANDS = {
  stopLossPct: 8,
  takeProfitPct: 22,
} as const;

export const SHORT_TERM_RISK_BANDS = {
  stopLossPct: 3.5,
  takeProfitPct: 7.5,
} as const;

export const LONG_TERM_UNIVERSE: readonly SleeveUniverseInstrument[] = [
  { symbol: 'SPY.US', market: 'us', role: 'core' },
  { symbol: 'QQQ.US', market: 'us', role: 'core' },
  { symbol: 'AAPL.US', market: 'us', role: 'core' },
  { symbol: 'MSFT.US', market: 'us', role: 'core' },
  { symbol: 'NVDA.US', market: 'us', role: 'core' },
  { symbol: 'GOOGL.US', market: 'us', role: 'core' },
  { symbol: 'AMZN.US', market: 'us', role: 'core' },
  { symbol: 'META.US', market: 'us', role: 'core' },
  { symbol: '700.HK', market: 'hk', role: 'core' },
  { symbol: 'GC=F', market: 'commodity', role: 'defensive_hedge' },
  { symbol: 'SGOV.US', market: 'us', role: 'defensive_cash' },
];

export const SHORT_TERM_UNIVERSE: readonly SleeveUniverseInstrument[] = [
  { symbol: 'NVDA.US', market: 'us', role: 'swing' },
  { symbol: 'TSLA.US', market: 'us', role: 'swing' },
  { symbol: 'AMD.US', market: 'us', role: 'swing' },
  { symbol: 'META.US', market: 'us', role: 'swing' },
  { symbol: 'AMZN.US', market: 'us', role: 'swing' },
  { symbol: 'QQQ.US', market: 'us', role: 'swing' },
  { symbol: 'COIN.US', market: 'us', role: 'swing' },
  { symbol: '700.HK', market: 'hk', role: 'swing' },
  { symbol: '3033.HK', market: 'hk', role: 'swing' },
  { symbol: 'BTC-USD', market: 'btc', role: 'swing' },
];

export const sleeveIdSchema = z.enum(['long_term', 'short_term']);

const positiveNumber = z.number().finite().positive().max(1e12);

export const sleevePaperOrderSchema = z.object({
  sleeve: sleeveIdSchema,
  symbol: z.string().trim().min(1).max(32),
  market: z.enum(CHART_MARKETS),
  side: z.enum(['buy', 'sell']),
  quantity: positiveNumber.optional(),
  notionalUsd: positiveNumber.optional(),
  price: positiveNumber.optional(),
  stopLossPct: z.number().finite().positive().lt(100).optional(),
  takeProfitPct: z.number().finite().positive().max(10000).optional(),
}).strict().superRefine((value, ctx) => {
  if (value.quantity === undefined && value.notionalUsd === undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Either quantity or notionalUsd is required',
      path: ['quantity'],
    });
  }
  if (value.side === 'sell' && (value.stopLossPct !== undefined || value.takeProfitPct !== undefined)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'SL/TP can only be set on a buy',
      path: ['stopLossPct'],
    });
  }
});

export type SleevePaperOrderInput = z.input<typeof sleevePaperOrderSchema>;

export const dualSleeveAutoStartSchema = z.object({
  intervalSeconds: z.number().int().min(10).max(86400).optional(),
  shortTermIntervalSeconds: z.number().int().min(10).max(86400).optional(),
  longTermIntervalSeconds: z.number().int().min(10).max(86400).optional(),
}).strict();

export type DualSleeveAutoStartInput = z.input<typeof dualSleeveAutoStartSchema>;

export interface MacroRegimeSnapshot {
  regime: 'expansion' | 'neutral' | 'defensive';
  label: string;
  score: number;
  status: MacroLeiStatus;
  defensiveTargetPct: number;
  sgovWeightPct: number;
  goldWeightPct: number;
  source: MacroLeiOverview['source'] | 'fallback';
  fetchedAt: string | null;
}

export interface SleevePosition {
  sleeve: SleeveId;
  symbol: string;
  market: ChartMarket;
  quantity: number;
  averageCost: number;
  costBasis: number;
  markPrice: number;
  marketValue: number;
  unrealizedPnl: number;
  unrealizedPnlPct: number;
  stopLossPct?: number;
  takeProfitPct?: number;
  openedAt: string;
  lastSignalReason?: string;
}

export interface SleevePaperTrade extends PaperTrade {
  sleeve: SleeveId;
  signalReason: string;
}

export interface DualSleeveAction {
  timestamp: string;
  sleeve: SleeveId;
  symbol: string;
  market: ChartMarket;
  action: 'buy' | 'sell';
  quantity: number;
  price: number;
  reason: PaperTrade['reason'];
  signalReason: string;
  realizedPnl?: number;
}

export interface SleeveSummary {
  budgetPct: number;
  budgetUsd: number;
  allocatedUsd: number;
  utilizationPct: number;
  positions: SleevePosition[];
  trades: SleevePaperTrade[];
}

export interface DualSleeveStatus {
  running: boolean;
  intervalSeconds: number;
  shortTermIntervalSeconds: number;
  longTermIntervalSeconds: number;
  nextShortTermRunAt: string | null;
  nextLongTermRunAt: string | null;
  lastRunAt: string | null;
  runCount: number;
  macroRegime: MacroRegimeSnapshot | null;
  accountSummary: PaperAccount;
  sleeves: {
    long_term: SleeveSummary;
    short_term: SleeveSummary;
  };
  recentActions: DualSleeveAction[];
  warnings: string[];
}

export interface DualSleeveOrderResult {
  trade: SleevePaperTrade;
  status: DualSleeveStatus;
}

export interface DualSleeveDependencies {
  trader: PaperTrader;
  fetchCandlesticks: (symbol: string, market: ChartMarket, timeframe: '1d') => Promise<Candlestick[]>;
  fetchQuote: (symbol: string, market: ChartMarket) => Promise<Quote | null>;
  fetchMacroOverview: () => Promise<MacroLeiOverview>;
  now: () => Date;
}

interface InternalPositionMeta {
  sleeve: SleeveId;
  symbol: string;
  market: ChartMarket;
  quantity: number;
  averageCost: number;
  costBasis: number;
  markPrice: number;
  stopLossPct?: number;
  takeProfitPct?: number;
  openedAt: string;
  openedBarTimestamp?: number;
  lastSignalReason?: string;
}

interface PersistedDualSleeveState {
  version: 1;
  shortTermIntervalSeconds: number;
  longTermIntervalSeconds: number;
  lastRunAt: string | null;
  runCount: number;
  macroRegime: MacroRegimeSnapshot | null;
  holdings: {
    long_term: InternalPositionMeta[];
    short_term: InternalPositionMeta[];
  };
  trades: {
    long_term: SleevePaperTrade[];
    short_term: SleevePaperTrade[];
  };
  cooldownUntil: [string, number][];
  lastExitBarTimestamp: [string, number][];
  recentActions: DualSleeveAction[];
  warnings: string[];
}

interface UserSleeveState {
  hydrated: boolean;
  hydrating: Promise<PaperAccount> | null;
  running: boolean;
  intervalSeconds: number;
  shortTermIntervalSeconds: number;
  longTermIntervalSeconds: number;
  nextShortTermRunAt: string | null;
  nextLongTermRunAt: string | null;
  timer: ReturnType<typeof setInterval> | null;
  longTermTimer: ReturnType<typeof setInterval> | null;
  inFlight: boolean;
  lastRunAt: string | null;
  runCount: number;
  macroRegime: MacroRegimeSnapshot | null;
  holdings: Record<SleeveId, Map<string, InternalPositionMeta>>;
  trades: Record<SleeveId, SleevePaperTrade[]>;
  cooldownUntil: Map<string, number>;
  lastExitBarTimestamp: Map<string, number>;
  recentActions: DualSleeveAction[];
  warnings: string[];
}

const MIN_ORDER_NOTIONAL_USD = 100;
const CASH_BUFFER_FACTOR = 0.995;
const MAX_RECENT_ACTIONS = 50;
const MAX_SLEEVE_TRADES = 200;
const EXIT_COOLDOWN_MS = 24 * 3600_000;

function instrumentKey(symbol: string, market: ChartMarket): string {
  return `${market}:${normalizeSymbol(symbol, market)}`;
}

const LONG_TERM_KEYS = new Set(LONG_TERM_UNIVERSE.map(item => instrumentKey(item.symbol, item.market)));
const SHORT_TERM_KEYS = new Set(SHORT_TERM_UNIVERSE.map(item => instrumentKey(item.symbol, item.market)));

function inferSleeveForOrphanedPosition(
  pos: PaperPosition,
  key: string,
  lt: InternalPositionMeta | undefined,
  st: InternalPositionMeta | undefined,
): SleeveId {
  if (pos.stopLossPct !== undefined && pos.takeProfitPct !== undefined) {
    if (
      Math.abs(pos.stopLossPct - LONG_TERM_RISK_BANDS.stopLossPct) < 1e-6 &&
      Math.abs(pos.takeProfitPct - LONG_TERM_RISK_BANDS.takeProfitPct) < 1e-6
    ) {
      return 'long_term';
    }
    if (
      Math.abs(pos.stopLossPct - SHORT_TERM_RISK_BANDS.stopLossPct) < 1e-6 &&
      Math.abs(pos.takeProfitPct - SHORT_TERM_RISK_BANDS.takeProfitPct) < 1e-6
    ) {
      return 'short_term';
    }
  }
  if (pos.stopLossPct !== undefined) {
    if (pos.stopLossPct >= 6) return 'long_term';
    if (pos.stopLossPct <= 5) return 'short_term';
  }
  const inLong = LONG_TERM_KEYS.has(key);
  const inShort = SHORT_TERM_KEYS.has(key);
  if (inLong && !inShort) return 'long_term';
  if (inShort && !inLong) return 'short_term';
  if (st && !lt) return 'short_term';
  return 'long_term';
}

function findOpenCycleTimestamps(
  ledger: readonly PaperTrade[],
  symbol: string,
  market: ChartMarket,
): { openedAtTs?: number; latestBuyTs?: number } {
  const targetKey = instrumentKey(symbol, market);
  let runningQty = 0;
  let openedAtTs: number | undefined;
  let latestBuyTs: number | undefined;

  for (const trade of ledger) {
    if (instrumentKey(trade.symbol, trade.market) !== targetKey) continue;
    if (trade.side === 'buy') {
      if (runningQty <= 1e-9) {
        openedAtTs = trade.timestamp;
      }
      runningQty += trade.quantity;
      latestBuyTs = trade.timestamp;
    } else {
      runningQty = Math.max(0, runningQty - trade.quantity);
      if (runningQty <= 1e-9) {
        runningQty = 0;
        openedAtTs = undefined;
        latestBuyTs = undefined;
      }
    }
  }
  return { openedAtTs, latestBuyTs };
}

function roundQty(quantity: number): number {
  return Math.floor(quantity * 1e6) / 1e6;
}

function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}

export function deriveMacroAllocation(overview: MacroLeiOverview): MacroRegimeSnapshot {
  const score = overview.regimeSummary.score;
  const status = overview.regimeSummary.status;
  if (score >= 65 || (status === 'pos' && score >= 60)) {
    return {
      regime: 'expansion',
      label: overview.regimeSummary.label || '宏观扩张',
      score,
      status,
      defensiveTargetPct: 20,
      sgovWeightPct: 10,
      goldWeightPct: 10,
      source: overview.source,
      fetchedAt: overview.fetchedAt,
    };
  }
  if (score < 45 || status === 'neg') {
    return {
      regime: 'defensive',
      label: overview.regimeSummary.label || '宏观防御',
      score,
      status,
      defensiveTargetPct: 60,
      sgovWeightPct: 40,
      goldWeightPct: 20,
      source: overview.source,
      fetchedAt: overview.fetchedAt,
    };
  }
  return {
    regime: 'neutral',
    label: overview.regimeSummary.label || '宏观中性',
    score,
    status,
    defensiveTargetPct: 35,
    sgovWeightPct: 20,
    goldWeightPct: 15,
    source: overview.source,
    fetchedAt: overview.fetchedAt,
  };
}

export interface LongTermTrendEvaluation {
  close: number;
  ema20: number;
  ema120: number;
  trendConfirmed: boolean;
  reason: string;
}

export function evaluateLongTermTrend(bars: readonly Candlestick[]): LongTermTrendEvaluation | null {
  if (bars.length < 2) return null;
  const ema = calculateEMA(bars, [20, 120]);
  const ema20 = ema[20]?.latest?.value;
  const ema120 = ema[120]?.latest?.value;
  const close = bars[bars.length - 1]?.close;
  if (ema20 === undefined || ema120 === undefined || !Number.isFinite(close)) return null;
  const trendConfirmed = close > ema120 || ema20 > ema120;
  const reason = trendConfirmed
    ? `EMA趋势确认 (Close ${close.toFixed(2)}, EMA20 ${ema20.toFixed(2)}, EMA120 ${ema120.toFixed(2)})`
    : `EMA趋势转弱 (Close ${close.toFixed(2)} < EMA120 ${ema120.toFixed(2)} 且 EMA20 ${ema20.toFixed(2)} <= EMA120)`;
  return { close, ema20, ema120, trendConfirmed, reason };
}

export interface ShortTermSwingEvaluation {
  close: number;
  action: 'buy' | 'sell' | 'hold';
  reason: string;
  kdjGoldenCross: boolean;
  kdjDeathCross: boolean;
  rsiOversoldTurnUp: boolean;
  rsiOverbought: boolean;
  macdBullish: boolean;
  macdBearish: boolean;
  rsi: number | null;
}

export function evaluateShortTermSwing(bars: readonly Candlestick[]): ShortTermSwingEvaluation | null {
  if (bars.length < 16) return null;
  const kdj = calculateKDJ(bars);
  const rsi = calculateRSI(bars, 14);
  const macd = calculateMACD(bars);

  const currKdj = kdj.series.at(-1);
  const prevKdj = kdj.series.at(-2);
  const currRsi = rsi.series.at(-1);
  const prevRsi = rsi.series.at(-2);
  const currMacd = macd.series.at(-1);
  const prevMacd = macd.series.at(-2);
  const close = bars[bars.length - 1]?.close;

  if (!currKdj || !prevKdj || !currRsi || !prevRsi || !currMacd || !prevMacd || !Number.isFinite(close)) {
    return null;
  }

  const kdjGoldenCross = prevKdj.k <= prevKdj.d && currKdj.k > currKdj.d;
  const kdjDeathCross = prevKdj.k >= prevKdj.d && currKdj.k < currKdj.d;
  const rsiOversoldTurnUp = (prevRsi.value < 38 || currRsi.value < 38) && currRsi.value > prevRsi.value;
  const rsiOverbought = currRsi.value > 70;
  const macdGolden = currMacd.crossSignal === 'golden';
  const macdDeath = currMacd.crossSignal === 'death';
  const macdBullish = macdGolden || (currMacd.histogram > 0 && currMacd.histogram > prevMacd.histogram);
  const macdBearish = macdDeath || (currMacd.histogram < 0 && currMacd.histogram < prevMacd.histogram);

  const exitReasons: string[] = [];
  if (kdjDeathCross) exitReasons.push(`KDJ死叉(K=${currKdj.k.toFixed(1)}<D=${currKdj.d.toFixed(1)})`);
  if (rsiOverbought) exitReasons.push(`RSI超买(${currRsi.value.toFixed(1)}>70)`);
  if (macdDeath) exitReasons.push('MACD死叉');

  if (exitReasons.length > 0) {
    return {
      close,
      action: 'sell',
      reason: `短线离场信号: ${exitReasons.join(' + ')}`,
      kdjGoldenCross,
      kdjDeathCross,
      rsiOversoldTurnUp,
      rsiOverbought,
      macdBullish,
      macdBearish,
      rsi: currRsi.value,
    };
  }

  const entryReasons: string[] = [];
  if (kdjGoldenCross && currKdj.k < 65) entryReasons.push(`KDJ金叉(K=${currKdj.k.toFixed(1)}>D=${currKdj.d.toFixed(1)})`);
  if (rsiOversoldTurnUp) entryReasons.push(`RSI超卖拐头(${prevRsi.value.toFixed(1)}->${currRsi.value.toFixed(1)})`);
  if (macdGolden && currRsi.value < 65) entryReasons.push('MACD金叉');
  if (!entryReasons.length && macdBullish && currKdj.k > currKdj.d && currRsi.value < 62) {
    entryReasons.push(`MACD动能增强+KDJ多头(RSI=${currRsi.value.toFixed(1)})`);
  }

  if (entryReasons.length > 0) {
    return {
      close,
      action: 'buy',
      reason: `短线波段入场: ${entryReasons.join(' + ')}`,
      kdjGoldenCross,
      kdjDeathCross,
      rsiOversoldTurnUp,
      rsiOverbought,
      macdBullish,
      macdBearish,
      rsi: currRsi.value,
    };
  }

  return {
    close,
    action: 'hold',
    reason: `短线观望 (K=${currKdj.k.toFixed(1)}, D=${currKdj.d.toFixed(1)}, RSI=${currRsi.value.toFixed(1)})`,
    kdjGoldenCross,
    kdjDeathCross,
    rsiOversoldTurnUp,
    rsiOverbought,
    macdBullish,
    macdBearish,
    rsi: currRsi.value,
  };
}

function checkBarStopTarget(
  position: InternalPositionMeta,
  bar: Candlestick,
): { price: number; reason: 'stop_loss' | 'take_profit'; label: string } | null {
  const stop = position.stopLossPct !== undefined
    ? position.averageCost * (1 - position.stopLossPct / 100)
    : undefined;
  const target = position.takeProfitPct !== undefined
    ? position.averageCost * (1 + position.takeProfitPct / 100)
    : undefined;

  // On the same daily bar that we entered, only evaluate live current price (bar.close),
  // never earlier pre-entry intraday low/high/open that would immediately whipsaw-stop us.
  if (position.openedBarTimestamp !== undefined && bar.timestamp <= position.openedBarTimestamp) {
    if (stop !== undefined && bar.close <= stop) {
      return { price: bar.close, reason: 'stop_loss', label: `实时止损触发 (${position.stopLossPct}%)` };
    }
    if (target !== undefined && bar.close >= target) {
      return { price: bar.close, reason: 'take_profit', label: `实时止盈触发 (${position.takeProfitPct}%)` };
    }
    return null;
  }

  if (stop !== undefined && bar.open <= stop) {
    return { price: bar.open, reason: 'stop_loss', label: `跳空止损触发 (${position.stopLossPct}%)` };
  }
  if (target !== undefined && bar.open >= target) {
    return { price: bar.open, reason: 'take_profit', label: `跳空止盈触发 (${position.takeProfitPct}%)` };
  }
  if (stop !== undefined && bar.low <= stop) {
    return { price: stop, reason: 'stop_loss', label: `盘中止损触发 (${position.stopLossPct}%)` };
  }
  if (target !== undefined && bar.high >= target) {
    return { price: target, reason: 'take_profit', label: `盘中止盈触发 (${position.takeProfitPct}%)` };
  }
  return null;
}

export class DualSleevePaperEngine {
  private readonly states = new Map<string, UserSleeveState>();
  private readonly deps: DualSleeveDependencies;

  constructor(deps: Partial<DualSleeveDependencies> = {}) {
    this.deps = {
      trader: deps.trader ?? paperTrader,
      fetchCandlesticks: deps.fetchCandlesticks ?? candlesticks,
      fetchQuote: deps.fetchQuote ?? quote,
      fetchMacroOverview: deps.fetchMacroOverview ?? (() => getMacroLeiOverview()),
      now: deps.now ?? (() => new Date()),
    };
  }

  private getOrCreateState(userId: string): UserSleeveState {
    let state = this.states.get(userId);
    if (!state) {
      state = {
        hydrated: false,
        hydrating: null,
        running: false,
        intervalSeconds: DEFAULT_SHORT_TERM_INTERVAL_SECONDS,
        shortTermIntervalSeconds: DEFAULT_SHORT_TERM_INTERVAL_SECONDS,
        longTermIntervalSeconds: DEFAULT_LONG_TERM_INTERVAL_SECONDS,
        nextShortTermRunAt: null,
        nextLongTermRunAt: null,
        timer: null,
        longTermTimer: null,
        inFlight: false,
        lastRunAt: null,
        runCount: 0,
        macroRegime: null,
        holdings: {
          long_term: new Map(),
          short_term: new Map(),
        },
        trades: {
          long_term: [],
          short_term: [],
        },
        cooldownUntil: new Map(),
        lastExitBarTimestamp: new Map(),
        recentActions: [],
        warnings: [],
      };
      this.states.set(userId, state);
    }
    return state;
  }

  private serializeState(state: UserSleeveState): PersistedDualSleeveState {
    const nowMs = this.deps.now().getTime();
    return {
      version: 1,
      shortTermIntervalSeconds: state.shortTermIntervalSeconds,
      longTermIntervalSeconds: state.longTermIntervalSeconds,
      lastRunAt: state.lastRunAt,
      runCount: state.runCount,
      macroRegime: state.macroRegime ? structuredClone(state.macroRegime) : null,
      holdings: {
        long_term: [...state.holdings.long_term.values()].map(meta => ({ ...meta })),
        short_term: [...state.holdings.short_term.values()].map(meta => ({ ...meta })),
      },
      trades: {
        long_term: state.trades.long_term.slice(0, MAX_SLEEVE_TRADES).map(t => ({ ...t })),
        short_term: state.trades.short_term.slice(0, MAX_SLEEVE_TRADES).map(t => ({ ...t })),
      },
      cooldownUntil: [...state.cooldownUntil.entries()].filter(([, until]) => until > nowMs),
      lastExitBarTimestamp: [...state.lastExitBarTimestamp.entries()],
      recentActions: state.recentActions.slice(0, MAX_RECENT_ACTIONS).map(a => ({ ...a })),
      warnings: [...state.warnings],
    };
  }

  private applyPersistedState(state: UserSleeveState, persisted: PersistedDualSleeveState): void {
    const nowMs = this.deps.now().getTime();
    if (Number.isFinite(persisted.shortTermIntervalSeconds) && persisted.shortTermIntervalSeconds > 0) {
      state.shortTermIntervalSeconds = persisted.shortTermIntervalSeconds;
      state.intervalSeconds = persisted.shortTermIntervalSeconds;
    }
    if (Number.isFinite(persisted.longTermIntervalSeconds) && persisted.longTermIntervalSeconds > 0) {
      state.longTermIntervalSeconds = persisted.longTermIntervalSeconds;
    }
    state.lastRunAt = persisted.lastRunAt ?? null;
    state.runCount = Number.isFinite(persisted.runCount) ? persisted.runCount : 0;
    state.macroRegime = persisted.macroRegime ? structuredClone(persisted.macroRegime) : null;

    state.holdings.long_term.clear();
    state.holdings.short_term.clear();
    for (const sleeve of ['long_term', 'short_term'] as const) {
      const entries = persisted.holdings?.[sleeve] ?? [];
      for (const meta of entries) {
        if (meta && meta.quantity > 1e-9) {
          const norm = normalizeSymbol(meta.symbol, meta.market);
          state.holdings[sleeve].set(instrumentKey(norm, meta.market), {
            ...meta,
            sleeve,
            symbol: norm,
          });
        }
      }
      const trades = persisted.trades?.[sleeve] ?? [];
      state.trades[sleeve] = trades.slice(0, MAX_SLEEVE_TRADES).map(t => ({ ...t }));
    }

    state.cooldownUntil.clear();
    for (const [key, until] of persisted.cooldownUntil ?? []) {
      if (typeof key === 'string' && Number.isFinite(until) && until > nowMs) {
        state.cooldownUntil.set(key, until);
      }
    }

    state.lastExitBarTimestamp.clear();
    for (const [key, ts] of persisted.lastExitBarTimestamp ?? []) {
      if (typeof key === 'string' && Number.isFinite(ts)) {
        state.lastExitBarTimestamp.set(key, ts);
      }
    }

    state.recentActions = (persisted.recentActions ?? []).slice(0, MAX_RECENT_ACTIONS).map(a => ({ ...a }));
    state.warnings = Array.isArray(persisted.warnings) ? [...persisted.warnings] : [];
  }

  private async persistState(userId: string, state: UserSleeveState): Promise<void> {
    if (typeof this.deps.trader.saveDualSleeveState !== 'function') return;
    await this.deps.trader.saveDualSleeveState(userId, this.serializeState(state));
  }

  private async hydrateAndFetchAccount(userId: string): Promise<{ state: UserSleeveState; account: PaperAccount }> {
    const state = this.getOrCreateState(userId);
    if (state.hydrated) {
      const account = await this.deps.trader.summary(userId);
      return { state, account };
    }
    if (!state.hydrating) {
      state.hydrating = (async () => {
        const hasPersistence = typeof this.deps.trader.getDualSleeveState === 'function';
        const { account, sleeveState } = hasPersistence
          ? await this.deps.trader.getDualSleeveState<PersistedDualSleeveState>(userId)
          : { account: await this.deps.trader.summary(userId), sleeveState: null };

        if (sleeveState && sleeveState.version === 1) {
          this.applyPersistedState(state, sleeveState);
        }

        const recovered = this.reconcileWithAccount(state, account);
        state.hydrated = true;

        if (recovered && hasPersistence) {
          await this.persistState(userId, state);
        }
        return account;
      })().finally(() => {
        state.hydrating = null;
      });
    }
    const account = await state.hydrating;
    return { state, account };
  }

  private reconcileWithAccount(state: UserSleeveState, account: PaperAccount): boolean {
    let mutated = false;

    // If the underlying paper account was reset externally, clear stale sleeve state.
    if (account.positions.length === 0 && account.ledger.length === 0) {
      if (
        state.holdings.long_term.size > 0 ||
        state.holdings.short_term.size > 0 ||
        state.trades.long_term.length > 0 ||
        state.trades.short_term.length > 0 ||
        state.recentActions.length > 0 ||
        state.cooldownUntil.size > 0 ||
        state.lastExitBarTimestamp.size > 0
      ) {
        mutated = true;
      }
      state.holdings.long_term.clear();
      state.holdings.short_term.clear();
      state.trades.long_term = [];
      state.trades.short_term = [];
      state.recentActions = [];
      state.cooldownUntil.clear();
      state.lastExitBarTimestamp.clear();
      return mutated;
    }

    const accountPosByKey = new Map<string, PaperPosition>();
    for (const pos of account.positions) {
      accountPosByKey.set(instrumentKey(pos.symbol, pos.market), pos);
    }

    for (const sleeve of ['long_term', 'short_term'] as const) {
      for (const [key, meta] of state.holdings[sleeve].entries()) {
        const acctPos = accountPosByKey.get(key);
        if (!acctPos || acctPos.quantity <= 1e-9) {
          state.holdings[sleeve].delete(key);
          mutated = true;
        } else {
          meta.markPrice = acctPos.markPrice;
        }
      }
    }

    // Reconcile sleeve quantities against actual paper positions and recover orphaned holdings.
    for (const [key, acctPos] of accountPosByKey.entries()) {
      if (acctPos.quantity <= 1e-9) continue;
      const lt = state.holdings.long_term.get(key);
      const st = state.holdings.short_term.get(key);
      const totalAttributedQty = (lt?.quantity ?? 0) + (st?.quantity ?? 0);

      if (totalAttributedQty > acctPos.quantity + 1e-9) {
        const scale = acctPos.quantity / totalAttributedQty;
        for (const [sleeve, holding] of [['long_term', lt], ['short_term', st]] as const) {
          if (!holding) continue;
          holding.quantity *= scale;
          holding.costBasis *= scale;
          holding.markPrice = acctPos.markPrice;
          if (holding.quantity <= 1e-9) {
            state.holdings[sleeve].delete(key);
          }
        }
        mutated = true;
        continue;
      }

      if (Math.abs(totalAttributedQty - acctPos.quantity) <= 1e-6 && totalAttributedQty > 0) {
        if (lt && !st) {
          lt.quantity = acctPos.quantity;
          lt.costBasis = acctPos.costBasis;
          lt.averageCost = acctPos.averageCost;
        } else if (st && !lt) {
          st.quantity = acctPos.quantity;
          st.costBasis = acctPos.costBasis;
          st.averageCost = acctPos.averageCost;
        }
        continue;
      }

      const unattributedQty = acctPos.quantity - totalAttributedQty;
      if (unattributedQty <= 1e-6) continue;

      const targetSleeve = inferSleeveForOrphanedPosition(acctPos, key, lt, st);
      const defaultBands = targetSleeve === 'long_term' ? LONG_TERM_RISK_BANDS : SHORT_TERM_RISK_BANDS;
      const attributedCostBasis = (lt?.costBasis ?? 0) + (st?.costBasis ?? 0);
      const unattributedCostBasis = totalAttributedQty <= 1e-9
        ? acctPos.costBasis
        : Math.max(0, acctPos.costBasis - attributedCostBasis);
      const { openedAtTs, latestBuyTs } = findOpenCycleTimestamps(account.ledger, acctPos.symbol, acctPos.market);
      const existing = state.holdings[targetSleeve].get(key);
      const otherHeld = targetSleeve === 'long_term' ? st : lt;

      if (existing) {
        if (!otherHeld) {
          existing.quantity = acctPos.quantity;
          existing.costBasis = acctPos.costBasis;
          existing.averageCost = acctPos.averageCost;
        } else {
          const nextQty = existing.quantity + unattributedQty;
          const unattributedAvg = unattributedQty > 0 ? unattributedCostBasis / unattributedQty : acctPos.averageCost;
          existing.averageCost = (existing.averageCost * existing.quantity + unattributedAvg * unattributedQty) / nextQty;
          existing.quantity = nextQty;
          existing.costBasis += unattributedCostBasis;
        }
        existing.markPrice = acctPos.markPrice;
        if (existing.stopLossPct === undefined) existing.stopLossPct = acctPos.stopLossPct ?? defaultBands.stopLossPct;
        if (existing.takeProfitPct === undefined) existing.takeProfitPct = acctPos.takeProfitPct ?? defaultBands.takeProfitPct;
        if (existing.openedBarTimestamp === undefined && latestBuyTs !== undefined) {
          existing.openedBarTimestamp = latestBuyTs;
        }
      } else {
        state.holdings[targetSleeve].set(key, {
          sleeve: targetSleeve,
          symbol: acctPos.symbol,
          market: acctPos.market,
          quantity: unattributedQty,
          averageCost: totalAttributedQty <= 1e-9
            ? acctPos.averageCost
            : (unattributedQty > 0 ? unattributedCostBasis / unattributedQty : acctPos.averageCost),
          costBasis: unattributedCostBasis,
          markPrice: acctPos.markPrice,
          stopLossPct: acctPos.stopLossPct ?? defaultBands.stopLossPct,
          takeProfitPct: acctPos.takeProfitPct ?? defaultBands.takeProfitPct,
          openedAt: openedAtTs !== undefined ? new Date(openedAtTs * 1000).toISOString() : this.deps.now().toISOString(),
          openedBarTimestamp: latestBuyTs,
          lastSignalReason: '重启恢复持仓归属 (从模拟账户持仓重建)',
        });
      }
      mutated = true;
    }

    // Recover latest exit bar timestamp for closed short-term symbols to prevent post-restart same-bar re-entry.
    const lastTradeByKey = new Map<string, PaperTrade>();
    for (const trade of account.ledger) {
      lastTradeByKey.set(instrumentKey(trade.symbol, trade.market), trade);
    }
    for (const [key, lastTrade] of lastTradeByKey.entries()) {
      if (accountPosByKey.has(key)) continue;
      if (lastTrade.side === 'sell' && SHORT_TERM_KEYS.has(key)) {
        const cdKey = `short_term:${key}`;
        if (!state.lastExitBarTimestamp.has(cdKey)) {
          state.lastExitBarTimestamp.set(cdKey, lastTrade.timestamp);
          mutated = true;
        }
      }
    }

    return mutated;
  }

  private recordFill(
    state: UserSleeveState,
    sleeve: SleeveId,
    trade: PaperTrade,
    signalReason: string,
    stopLossPct?: number,
    takeProfitPct?: number,
  ): SleevePaperTrade {
    const key = instrumentKey(trade.symbol, trade.market);
    const map = state.holdings[sleeve];
    const existing = map.get(key);
    const nowIso = this.deps.now().toISOString();

    if (trade.side === 'buy') {
      const notional = trade.quantity * trade.fillPrice;
      const cost = notional + trade.commission;
      if (existing) {
        const nextQty = existing.quantity + trade.quantity;
        existing.averageCost = (existing.averageCost * existing.quantity + notional) / nextQty;
        existing.quantity = nextQty;
        existing.costBasis += cost;
        existing.markPrice = trade.referencePrice;
        if (stopLossPct !== undefined) existing.stopLossPct = stopLossPct;
        if (takeProfitPct !== undefined) existing.takeProfitPct = takeProfitPct;
        existing.lastSignalReason = signalReason;
      } else {
        map.set(key, {
          sleeve,
          symbol: trade.symbol,
          market: trade.market,
          quantity: trade.quantity,
          averageCost: trade.fillPrice,
          costBasis: cost,
          markPrice: trade.referencePrice,
          stopLossPct,
          takeProfitPct,
          openedAt: nowIso,
          openedBarTimestamp: trade.timestamp,
          lastSignalReason: signalReason,
        });
      }
    } else if (existing) {
      const ratio = Math.min(1, trade.quantity / existing.quantity);
      existing.costBasis = Math.max(0, existing.costBasis * (1 - ratio));
      existing.quantity = Math.max(0, existing.quantity - trade.quantity);
      existing.markPrice = trade.referencePrice;
      existing.lastSignalReason = signalReason;
      if (existing.quantity <= 1e-9) {
        map.delete(key);
        const cdKey = `${sleeve}:${key}`;
        state.cooldownUntil.set(cdKey, this.deps.now().getTime() + EXIT_COOLDOWN_MS);
        state.lastExitBarTimestamp.set(cdKey, trade.timestamp);
      }
    }

    const sleeveTrade: SleevePaperTrade = {
      ...trade,
      sleeve,
      signalReason,
    };
    state.trades[sleeve].unshift(sleeveTrade);
    if (state.trades[sleeve].length > MAX_SLEEVE_TRADES) {
      state.trades[sleeve].length = MAX_SLEEVE_TRADES;
    }

    state.recentActions.unshift({
      timestamp: nowIso,
      sleeve,
      symbol: trade.symbol,
      market: trade.market,
      action: trade.side,
      quantity: trade.quantity,
      price: trade.fillPrice,
      reason: trade.reason,
      signalReason,
      ...(trade.side === 'sell' ? { realizedPnl: roundMoney(trade.realizedPnl) } : {}),
    });
    if (state.recentActions.length > MAX_RECENT_ACTIONS) {
      state.recentActions.length = MAX_RECENT_ACTIONS;
    }

    return sleeveTrade;
  }

  private buildSleeveSummary(
    state: UserSleeveState,
    sleeve: SleeveId,
    totalEquity: number,
  ): SleeveSummary {
    const budgetPct = sleeve === 'long_term' ? LONG_TERM_BUDGET_PCT : SHORT_TERM_BUDGET_PCT;
    const budgetUsd = roundMoney(totalEquity * (budgetPct / 100));
    const positions: SleevePosition[] = [];
    let allocatedUsd = 0;

    for (const meta of state.holdings[sleeve].values()) {
      const marketValue = meta.quantity * meta.markPrice;
      const unrealizedPnl = marketValue - meta.costBasis;
      const unrealizedPnlPct = meta.costBasis > 0 ? (unrealizedPnl / meta.costBasis) * 100 : 0;
      allocatedUsd += marketValue;
      positions.push({
        sleeve,
        symbol: meta.symbol,
        market: meta.market,
        quantity: meta.quantity,
        averageCost: roundMoney(meta.averageCost),
        costBasis: roundMoney(meta.costBasis),
        markPrice: roundMoney(meta.markPrice),
        marketValue: roundMoney(marketValue),
        unrealizedPnl: roundMoney(unrealizedPnl),
        unrealizedPnlPct: roundMoney(unrealizedPnlPct),
        stopLossPct: meta.stopLossPct,
        takeProfitPct: meta.takeProfitPct,
        openedAt: meta.openedAt,
        lastSignalReason: meta.lastSignalReason,
      });
    }

    allocatedUsd = roundMoney(allocatedUsd);
    const utilizationPct = budgetUsd > 0 ? roundMoney((allocatedUsd / budgetUsd) * 100) : 0;

    return {
      budgetPct,
      budgetUsd,
      allocatedUsd,
      utilizationPct,
      positions,
      trades: structuredClone(state.trades[sleeve]),
    };
  }

  private buildStatus(state: UserSleeveState, account: PaperAccount): DualSleeveStatus {
    this.reconcileWithAccount(state, account);
    return {
      running: state.running,
      intervalSeconds: state.intervalSeconds,
      shortTermIntervalSeconds: state.shortTermIntervalSeconds,
      longTermIntervalSeconds: state.longTermIntervalSeconds,
      nextShortTermRunAt: state.nextShortTermRunAt,
      nextLongTermRunAt: state.nextLongTermRunAt,
      lastRunAt: state.lastRunAt,
      runCount: state.runCount,
      macroRegime: state.macroRegime ? structuredClone(state.macroRegime) : null,
      accountSummary: account,
      sleeves: {
        long_term: this.buildSleeveSummary(state, 'long_term', account.equity),
        short_term: this.buildSleeveSummary(state, 'short_term', account.equity),
      },
      recentActions: structuredClone(state.recentActions),
      warnings: [...state.warnings],
    };
  }

  async getStatus(userId: string): Promise<DualSleeveStatus> {
    const { state, account } = await this.hydrateAndFetchAccount(userId);
    return this.buildStatus(state, account);
  }

  async placeSleeveOrder(userId: string, rawInput: SleevePaperOrderInput): Promise<DualSleeveOrderResult> {
    const input = sleevePaperOrderSchema.parse(rawInput);
    const normalizedSymbol = normalizeSymbol(input.symbol, input.market);
    const { state, account } = await this.hydrateAndFetchAccount(userId);
    this.reconcileWithAccount(state, account);

    let resolvedPrice = input.price;
    if (resolvedPrice === undefined) {
      const liveQuote = await this.deps.fetchQuote(normalizedSymbol, input.market).catch(() => null);
      if (liveQuote && Number.isFinite(liveQuote.price) && liveQuote.price > 0) {
        resolvedPrice = liveQuote.price;
      } else {
        const bars = await this.deps.fetchCandlesticks(normalizedSymbol, input.market, '1d').catch(() => []);
        const latestClose = bars.at(-1)?.close;
        if (latestClose && Number.isFinite(latestClose) && latestClose > 0) {
          resolvedPrice = latestClose;
        }
      }
    }

    if (resolvedPrice === undefined || !Number.isFinite(resolvedPrice) || resolvedPrice <= 0) {
      throw new RangeError(`Unable to resolve market price for ${normalizedSymbol}`);
    }

    const quantity = input.quantity !== undefined
      ? input.quantity
      : roundQty(input.notionalUsd! / resolvedPrice);
    if (!Number.isFinite(quantity) || quantity <= 0) {
      throw new RangeError('Computed paper order quantity must be positive');
    }

    const key = instrumentKey(normalizedSymbol, input.market);
    if (input.side === 'sell') {
      const holding = state.holdings[input.sleeve].get(key);
      if (holding && quantity > holding.quantity + 1e-9) {
        throw new RangeError(`Insufficient ${input.sleeve} sleeve position for ${normalizedSymbol}`);
      }
    }

    const defaultBands = input.sleeve === 'long_term' ? LONG_TERM_RISK_BANDS : SHORT_TERM_RISK_BANDS;
    const stopLossPct = input.side === 'buy' ? (input.stopLossPct ?? defaultBands.stopLossPct) : undefined;
    const takeProfitPct = input.side === 'buy' ? (input.takeProfitPct ?? defaultBands.takeProfitPct) : undefined;

    const trade = await this.deps.trader.placeOrder(
      userId,
      {
        symbol: normalizedSymbol,
        market: input.market,
        side: input.side,
        quantity,
        price: resolvedPrice,
        ...(stopLossPct !== undefined ? { stopLossPct } : {}),
        ...(takeProfitPct !== undefined ? { takeProfitPct } : {}),
        timestamp: Math.floor(this.deps.now().getTime() / 1000),
      },
      'manual',
    );

    const sleeveTrade = this.recordFill(
      state,
      input.sleeve,
      trade,
      `手动模拟下单 (${input.sleeve === 'long_term' ? '长线核心仓' : '短线波段仓'})`,
      stopLossPct,
      takeProfitPct,
    );
    await this.persistState(userId, state);

    const updatedAccount = await this.deps.trader.summary(userId);
    return {
      trade: sleeveTrade,
      status: this.buildStatus(state, updatedAccount),
    };
  }

  async runCycle(userId: string, options: { scope?: 'both' | 'short_term' | 'long_term' } = {}): Promise<DualSleeveStatus> {
    const scope = options.scope ?? 'both';
    const state = this.getOrCreateState(userId);
    if (state.inFlight) {
      return this.getStatus(userId);
    }

    state.inFlight = true;
    const warnings: string[] = [];
    let hydratedOk = false;

    try {
      await this.hydrateAndFetchAccount(userId);
      hydratedOk = true;
      // 1. Fetch live macro regime
      let macroRegime: MacroRegimeSnapshot;
      try {
        const overview = await this.deps.fetchMacroOverview();
        macroRegime = deriveMacroAllocation(overview);
      } catch (error) {
        warnings.push(`宏观 LEI 数据获取失败，已回退至中性配置: ${error instanceof Error ? error.message : 'unknown error'}`);
        macroRegime = {
          regime: 'neutral',
          label: '宏观中性（回退）',
          score: 50,
          status: 'warn',
          defensiveTargetPct: 35,
          sgovWeightPct: 20,
          goldWeightPct: 15,
          source: 'fallback',
          fetchedAt: null,
        };
      }
      state.macroRegime = macroRegime;

      // 2. Fetch daily candlesticks for deduplicated combined universe
      const uniqueInstruments = new Map<string, { symbol: string; market: ChartMarket }>();
      for (const item of [...LONG_TERM_UNIVERSE, ...SHORT_TERM_UNIVERSE]) {
        const norm = normalizeSymbol(item.symbol, item.market);
        uniqueInstruments.set(instrumentKey(norm, item.market), { symbol: norm, market: item.market });
      }

      const barsByKey = new Map<string, Candlestick[]>();
      const marks: { symbol: string; market: ChartMarket; price: number }[] = [];

      await Promise.all(
        [...uniqueInstruments.entries()].map(async ([key, item]) => {
          try {
            const bars = await this.deps.fetchCandlesticks(item.symbol, item.market, '1d');
            if (bars.length > 0) {
              barsByKey.set(key, bars);
              const latestClose = bars[bars.length - 1].close;
              if (Number.isFinite(latestClose) && latestClose > 0) {
                marks.push({ symbol: item.symbol, market: item.market, price: latestClose });
              }
            } else {
              warnings.push(`未获取到 ${item.symbol} (${item.market}) 日线行情`);
            }
          } catch (error) {
            warnings.push(`获取 ${item.symbol} 日线失败: ${error instanceof Error ? error.message : 'unknown error'}`);
          }
        }),
      );

      // Mark existing positions to market first
      if (marks.length > 0) {
        await this.deps.trader.markToMarket(userId, marks);
      }

      let account = await this.deps.trader.summary(userId);
      this.reconcileWithAccount(state, account);

      // 3. Process exits first across both sleeves (frees cash and enforces SL/TP)
      await this.processLongTermExits(userId, state, barsByKey, warnings);
      await this.processShortTermExits(userId, state, barsByKey, warnings);

      // 4. Refresh account after exits, then process entries / macro allocations by scope
      if (scope === 'both' || scope === 'long_term') {
        account = await this.deps.trader.summary(userId);
        this.reconcileWithAccount(state, account);
        await this.processLongTermEntries(userId, state, account, macroRegime, barsByKey, warnings);
      }

      if (scope === 'both' || scope === 'short_term') {
        account = await this.deps.trader.summary(userId);
        this.reconcileWithAccount(state, account);
        await this.processShortTermEntries(userId, state, account, barsByKey, warnings);
      }

      state.lastRunAt = this.deps.now().toISOString();
      state.runCount += 1;
      state.warnings = warnings;

      await this.persistState(userId, state);
      const finalAccount = await this.deps.trader.summary(userId);
      return this.buildStatus(state, finalAccount);
    } catch (error) {
      if (hydratedOk) {
        await this.persistState(userId, state).catch(() => {});
      }
      throw error;
    } finally {
      state.inFlight = false;
    }
  }

  private async processLongTermExits(
    userId: string,
    state: UserSleeveState,
    barsByKey: Map<string, Candlestick[]>,
    warnings: string[],
  ): Promise<void> {
    for (const item of LONG_TERM_UNIVERSE) {
      const key = instrumentKey(item.symbol, item.market);
      const holding = state.holdings.long_term.get(key);
      if (!holding || holding.quantity <= 1e-9) continue;

      const bars = barsByKey.get(key);
      if (!bars || bars.length === 0) continue;
      const latestBar = bars[bars.length - 1];

      // Check SL/TP first
      const slTp = checkBarStopTarget(holding, latestBar);
      if (slTp) {
        await this.executeSleeveSell(userId, state, 'long_term', holding, holding.quantity, slTp.price, slTp.reason, slTp.label, latestBar.timestamp, warnings);
        continue;
      }

      // Core equities exit if trend breaks below both EMA20 and EMA120
      if (item.role === 'core') {
        const trend = evaluateLongTermTrend(bars);
        if (trend && !trend.trendConfirmed) {
          await this.executeSleeveSell(userId, state, 'long_term', holding, holding.quantity, latestBar.close, 'signal', trend.reason, latestBar.timestamp, warnings);
        }
      }
    }
  }

  private async processLongTermEntries(
    userId: string,
    state: UserSleeveState,
    account: PaperAccount,
    macroRegime: MacroRegimeSnapshot,
    barsByKey: Map<string, Candlestick[]>,
    warnings: string[],
  ): Promise<void> {
    const longTermBudgetUsd = account.equity * (LONG_TERM_BUDGET_PCT / 100);
    let currentAllocated = this.computeSleeveAllocatedUsd(state, 'long_term');
    let availableCash = account.cash * CASH_BUFFER_FACTOR;

    // Defensive sleeve targets: SGOV.US and GC=F
    const defensiveTargets: { item: SleeveUniverseInstrument; weightPct: number; requireTrend: boolean }[] = [
      { item: LONG_TERM_UNIVERSE.find(i => i.symbol === 'SGOV.US')!, weightPct: macroRegime.sgovWeightPct, requireTrend: false },
      { item: LONG_TERM_UNIVERSE.find(i => i.symbol === 'GC=F')!, weightPct: macroRegime.goldWeightPct, requireTrend: macroRegime.regime === 'expansion' },
    ];

    for (const target of defensiveTargets) {
      const key = instrumentKey(target.item.symbol, target.item.market);
      const bars = barsByKey.get(key);
      if (!bars || bars.length === 0) continue;
      const latestBar = bars[bars.length - 1];
      const targetUsd = longTermBudgetUsd * (target.weightPct / 100);
      const existing = state.holdings.long_term.get(key);
      const currentValue = existing ? existing.quantity * latestBar.close : 0;

      // Trim excess defensive allocation if macro turned expansion and significantly overweight
      if (existing && currentValue > targetUsd * 1.35 && currentValue - targetUsd >= MIN_ORDER_NOTIONAL_USD) {
        const trimQty = roundQty((currentValue - targetUsd) / latestBar.close);
        if (trimQty > 0 && trimQty <= existing.quantity) {
          const sold = await this.executeSleeveSell(
            userId,
            state,
            'long_term',
            existing,
            trimQty,
            latestBar.close,
            'signal',
            `宏观状态(${macroRegime.label})调降防御仓位至 ${target.weightPct}%`,
            latestBar.timestamp,
            warnings,
          );
          if (sold) {
            currentAllocated = this.computeSleeveAllocatedUsd(state, 'long_term');
            const refreshed = await this.deps.trader.summary(userId);
            availableCash = refreshed.cash * CASH_BUFFER_FACTOR;
          }
        }
        continue;
      }

      if (target.requireTrend) {
        const trend = evaluateLongTermTrend(bars);
        if (trend && !trend.trendConfirmed) continue;
      }

      const neededUsd = targetUsd - currentValue;
      const remainingSleeveBudget = Math.max(0, longTermBudgetUsd - currentAllocated);
      const buyUsd = Math.min(neededUsd, remainingSleeveBudget, availableCash);
      if (buyUsd >= MIN_ORDER_NOTIONAL_USD) {
        const qty = roundQty(buyUsd / latestBar.close);
        if (qty > 0) {
          const bought = await this.executeSleeveBuy(
            userId,
            state,
            'long_term',
            normalizeSymbol(target.item.symbol, target.item.market),
            target.item.market,
            qty,
            latestBar.close,
            LONG_TERM_RISK_BANDS.stopLossPct,
            LONG_TERM_RISK_BANDS.takeProfitPct,
            `宏观配置(${macroRegime.label}, LEI=${macroRegime.score}) 防御仓目标 ${target.weightPct}%`,
            latestBar.timestamp,
            warnings,
          );
          if (bought) {
            currentAllocated = this.computeSleeveAllocatedUsd(state, 'long_term');
            availableCash = Math.max(0, availableCash - buyUsd);
          }
        }
      }
    }

    // Core equities: split remaining equity weight across trend-confirmed core tickers
    const equityBudgetPct = Math.max(0, 100 - macroRegime.defensiveTargetPct);
    const coreBudgetUsd = longTermBudgetUsd * (equityBudgetPct / 100);
    const coreCandidates: { item: SleeveUniverseInstrument; bars: Candlestick[]; trend: LongTermTrendEvaluation }[] = [];

    for (const item of LONG_TERM_UNIVERSE) {
      if (item.role !== 'core') continue;
      const key = instrumentKey(item.symbol, item.market);
      const bars = barsByKey.get(key);
      if (!bars || bars.length < 2) continue;
      const trend = evaluateLongTermTrend(bars);
      if (trend?.trendConfirmed) {
        coreCandidates.push({ item, bars, trend });
      }
    }

    if (coreCandidates.length === 0) return;

    // Prioritize US core equities and diversify across tickers (cap single equity at 30% of long-term sleeve; non-US capped at 15%)
    coreCandidates.sort((a, b) => (a.item.market === 'us' ? 0 : 1) - (b.item.market === 'us' ? 0 : 1));
    const singleCoreCapUsd = longTermBudgetUsd * 0.30;
    const nonUsCapUsd = longTermBudgetUsd * 0.15;
    let nonUsAllocated = 0;
    for (const pos of state.holdings.long_term.values()) {
      if (pos.market !== 'us' && pos.symbol !== 'GC=F') nonUsAllocated += pos.quantity * pos.markPrice;
    }

    const perSymbolTargetUsd = Math.min(coreBudgetUsd / coreCandidates.length, singleCoreCapUsd);
    for (const candidate of coreCandidates) {
      const norm = normalizeSymbol(candidate.item.symbol, candidate.item.market);
      const key = instrumentKey(norm, candidate.item.market);
      const latestBar = candidate.bars[candidate.bars.length - 1];
      const existing = state.holdings.long_term.get(key);
      const currentValue = existing ? existing.quantity * latestBar.close : 0;

      const effectiveTargetUsd = candidate.item.market === 'us'
        ? perSymbolTargetUsd
        : Math.min(perSymbolTargetUsd, Math.max(0, nonUsCapUsd - nonUsAllocated + currentValue));

      // Only add if not held or materially under target (>25% gap)
      if (existing && currentValue >= effectiveTargetUsd * 0.75) continue;

      const neededUsd = effectiveTargetUsd - currentValue;
      const remainingSleeveBudget = Math.max(0, longTermBudgetUsd - currentAllocated);
      const buyUsd = Math.min(neededUsd, remainingSleeveBudget, availableCash);
      if (buyUsd < MIN_ORDER_NOTIONAL_USD) continue;

      const qty = roundQty(buyUsd / latestBar.close);
      if (qty <= 0) continue;

      const bought = await this.executeSleeveBuy(
        userId,
        state,
        'long_term',
        norm,
        candidate.item.market,
        qty,
        latestBar.close,
        LONG_TERM_RISK_BANDS.stopLossPct,
        LONG_TERM_RISK_BANDS.takeProfitPct,
        `长线核心建仓: ${candidate.trend.reason}`,
        latestBar.timestamp,
        warnings,
      );
      if (bought) {
        currentAllocated = this.computeSleeveAllocatedUsd(state, 'long_term');
        if (candidate.item.market !== 'us') nonUsAllocated += buyUsd;
        availableCash = Math.max(0, availableCash - buyUsd);
      }
    }
  }

  private async processShortTermExits(
    userId: string,
    state: UserSleeveState,
    barsByKey: Map<string, Candlestick[]>,
    warnings: string[],
  ): Promise<void> {
    for (const item of SHORT_TERM_UNIVERSE) {
      const key = instrumentKey(item.symbol, item.market);
      const holding = state.holdings.short_term.get(key);
      if (!holding || holding.quantity <= 1e-9) continue;

      const bars = barsByKey.get(key);
      if (!bars || bars.length === 0) continue;
      const latestBar = bars[bars.length - 1];

      // 1. Check tighter SL/TP first (3.5% SL / 7.5% TP)
      const slTp = checkBarStopTarget(holding, latestBar);
      if (slTp) {
        await this.executeSleeveSell(userId, state, 'short_term', holding, holding.quantity, slTp.price, slTp.reason, slTp.label, latestBar.timestamp, warnings);
        continue;
      }

      // 2. Check technical exit signals (KDJ death cross / RSI > 70 / MACD death cross)
      const swing = evaluateShortTermSwing(bars);
      if (swing?.action === 'sell') {
        await this.executeSleeveSell(userId, state, 'short_term', holding, holding.quantity, latestBar.close, 'signal', swing.reason, latestBar.timestamp, warnings);
      }
    }
  }

  private async processShortTermEntries(
    userId: string,
    state: UserSleeveState,
    account: PaperAccount,
    barsByKey: Map<string, Candlestick[]>,
    warnings: string[],
  ): Promise<void> {
    const shortTermBudgetUsd = account.equity * (SHORT_TERM_BUDGET_PCT / 100);
    let currentAllocated = this.computeSleeveAllocatedUsd(state, 'short_term');
    let availableCash = account.cash * CASH_BUFFER_FACTOR;
    const perTradeCapUsd = shortTermBudgetUsd / 4; // Max 25% of short-term sleeve (10% total) per swing trade
    const nonUsShortCapUsd = shortTermBudgetUsd * 0.25; // Prioritize US equities (>=75% short-term budget for US)
    let nonUsShortAllocated = 0;
    for (const pos of state.holdings.short_term.values()) {
      if (pos.market !== 'us') nonUsShortAllocated += pos.quantity * pos.markPrice;
    }

    for (const item of SHORT_TERM_UNIVERSE) {
      const norm = normalizeSymbol(item.symbol, item.market);
      const key = instrumentKey(norm, item.market);
      if (state.holdings.short_term.has(key)) continue;

      const bars = barsByKey.get(key);
      if (!bars || bars.length < 16) continue;

      const latestBar = bars[bars.length - 1];
      const cdKey = `short_term:${key}`;
      const nowMs = this.deps.now().getTime();
      const cdUntil = state.cooldownUntil.get(cdKey) ?? 0;
      const lastExitBar = state.lastExitBarTimestamp.get(cdKey);
      if (nowMs < cdUntil || (lastExitBar !== undefined && latestBar.timestamp <= lastExitBar)) {
        continue;
      }

      const swing = evaluateShortTermSwing(bars);
      if (!swing || swing.action !== 'buy') continue;

      const remainingSleeveBudget = Math.max(0, shortTermBudgetUsd - currentAllocated);
      const nonUsAllowance = item.market === 'us'
        ? perTradeCapUsd
        : Math.max(0, nonUsShortCapUsd - nonUsShortAllocated);
      const buyUsd = Math.min(perTradeCapUsd, nonUsAllowance, remainingSleeveBudget, availableCash);
      if (buyUsd < MIN_ORDER_NOTIONAL_USD) continue;

      const qty = roundQty(buyUsd / latestBar.close);
      if (qty <= 0) continue;

      const bought = await this.executeSleeveBuy(
        userId,
        state,
        'short_term',
        norm,
        item.market,
        qty,
        latestBar.close,
        SHORT_TERM_RISK_BANDS.stopLossPct,
        SHORT_TERM_RISK_BANDS.takeProfitPct,
        swing.reason,
        latestBar.timestamp,
        warnings,
      );
      if (bought) {
        currentAllocated = this.computeSleeveAllocatedUsd(state, 'short_term');
        if (item.market !== 'us') nonUsShortAllocated += buyUsd;
        availableCash = Math.max(0, availableCash - buyUsd);
      }
    }
  }

  private computeSleeveAllocatedUsd(state: UserSleeveState, sleeve: SleeveId): number {
    let total = 0;
    for (const pos of state.holdings[sleeve].values()) {
      total += pos.quantity * pos.markPrice;
    }
    return total;
  }

  private async executeSleeveBuy(
    userId: string,
    state: UserSleeveState,
    sleeve: SleeveId,
    symbol: string,
    market: ChartMarket,
    quantity: number,
    price: number,
    stopLossPct: number,
    takeProfitPct: number,
    signalReason: string,
    timestamp: number,
    warnings: string[],
  ): Promise<boolean> {
    try {
      const trade = await this.deps.trader.placeOrder(
        userId,
        {
          symbol,
          market,
          side: 'buy',
          quantity,
          price,
          stopLossPct,
          takeProfitPct,
          timestamp,
        },
        'signal',
      );
      this.recordFill(state, sleeve, trade, signalReason, stopLossPct, takeProfitPct);
      return true;
    } catch (error) {
      warnings.push(`买入 ${symbol} (${sleeve}) 跳过: ${error instanceof Error ? error.message : 'order failed'}`);
      return false;
    }
  }

  private async executeSleeveSell(
    userId: string,
    state: UserSleeveState,
    sleeve: SleeveId,
    holding: InternalPositionMeta,
    quantity: number,
    price: number,
    reason: PaperTrade['reason'],
    signalReason: string,
    timestamp: number,
    warnings: string[],
  ): Promise<boolean> {
    try {
      const trade = await this.deps.trader.placeOrder(
        userId,
        {
          symbol: holding.symbol,
          market: holding.market,
          side: 'sell',
          quantity,
          price,
          timestamp,
        },
        reason,
      );
      this.recordFill(state, sleeve, trade, signalReason);
      return true;
    } catch (error) {
      warnings.push(`卖出 ${holding.symbol} (${sleeve}) 跳过: ${error instanceof Error ? error.message : 'order failed'}`);
      return false;
    }
  }

  async startAuto(
    userId: string,
    intervalOrOptions: number | DualSleeveAutoStartInput = DEFAULT_SHORT_TERM_INTERVAL_SECONDS,
  ): Promise<DualSleeveStatus> {
    const raw = typeof intervalOrOptions === 'number'
      ? { intervalSeconds: intervalOrOptions }
      : intervalOrOptions;
    const parsed = dualSleeveAutoStartSchema.parse(raw);
    const shortTermSeconds = parsed.shortTermIntervalSeconds ?? parsed.intervalSeconds ?? DEFAULT_SHORT_TERM_INTERVAL_SECONDS;
    const longTermSeconds = parsed.longTermIntervalSeconds ?? Math.max(shortTermSeconds, DEFAULT_LONG_TERM_INTERVAL_SECONDS);

    const { state } = await this.hydrateAndFetchAccount(userId);
    if (state.timer) {
      clearInterval(state.timer);
      state.timer = null;
    }
    if (state.longTermTimer) {
      clearInterval(state.longTermTimer);
      state.longTermTimer = null;
    }
    const nowMs = this.deps.now().getTime();
    state.running = true;
    state.intervalSeconds = shortTermSeconds;
    state.shortTermIntervalSeconds = shortTermSeconds;
    state.longTermIntervalSeconds = longTermSeconds;
    state.nextShortTermRunAt = new Date(nowMs + shortTermSeconds * 1000).toISOString();
    state.nextLongTermRunAt = new Date(nowMs + longTermSeconds * 1000).toISOString();

    state.timer = setInterval(() => {
      state.nextShortTermRunAt = new Date(this.deps.now().getTime() + shortTermSeconds * 1000).toISOString();
      void this.runCycle(userId, { scope: 'short_term' }).catch(error => {
        logger.warn(`Dual-sleeve short-term auto paper cycle failed for ${userId}: ${error instanceof Error ? error.message : 'unknown error'}`);
      });
    }, shortTermSeconds * 1000);
    state.timer.unref?.();

    state.longTermTimer = setInterval(() => {
      state.nextLongTermRunAt = new Date(this.deps.now().getTime() + longTermSeconds * 1000).toISOString();
      void this.runCycle(userId, { scope: 'long_term' }).catch(error => {
        logger.warn(`Dual-sleeve long-term auto paper cycle failed for ${userId}: ${error instanceof Error ? error.message : 'unknown error'}`);
      });
    }, longTermSeconds * 1000);
    state.longTermTimer.unref?.();

    await this.persistState(userId, state);
    return this.getStatus(userId);
  }

  async stopAuto(userId: string): Promise<DualSleeveStatus> {
    const { state } = await this.hydrateAndFetchAccount(userId);
    if (state.timer) {
      clearInterval(state.timer);
      state.timer = null;
    }
    if (state.longTermTimer) {
      clearInterval(state.longTermTimer);
      state.longTermTimer = null;
    }
    state.running = false;
    state.nextShortTermRunAt = null;
    state.nextLongTermRunAt = null;
    await this.persistState(userId, state);
    return this.getStatus(userId);
  }

  stopAll(): void {
    for (const state of this.states.values()) {
      if (state.timer) {
        clearInterval(state.timer);
        state.timer = null;
      }
      if (state.longTermTimer) {
        clearInterval(state.longTermTimer);
        state.longTermTimer = null;
      }
      state.running = false;
      state.nextShortTermRunAt = null;
      state.nextLongTermRunAt = null;
    }
  }

  clearState(userId?: string): void {
    if (userId) {
      const state = this.states.get(userId);
      if (state?.timer) clearInterval(state.timer);
      if (state?.longTermTimer) clearInterval(state.longTermTimer);
      this.states.delete(userId);
      return;
    }
    this.stopAll();
    this.states.clear();
  }
}

export const dualSleevePaperEngine = new DualSleevePaperEngine();

export function getDualSleeveStatus(userId: string): Promise<DualSleeveStatus> {
  return dualSleevePaperEngine.getStatus(userId);
}

export function runDualSleevePaperCycle(
  userId: string,
  options?: { scope?: 'both' | 'short_term' | 'long_term' },
): Promise<DualSleeveStatus> {
  return dualSleevePaperEngine.runCycle(userId, options);
}

export function placeSleevePaperOrder(
  userId: string,
  input: SleevePaperOrderInput,
): Promise<DualSleeveOrderResult> {
  return dualSleevePaperEngine.placeSleeveOrder(userId, input);
}

export function startDualSleeveAutoPaper(
  userId: string,
  intervalOrOptions: number | DualSleeveAutoStartInput = DEFAULT_SHORT_TERM_INTERVAL_SECONDS,
): Promise<DualSleeveStatus> {
  return dualSleevePaperEngine.startAuto(userId, intervalOrOptions);
}

export function stopDualSleeveAutoPaper(userId: string): Promise<DualSleeveStatus> {
  return dualSleevePaperEngine.stopAuto(userId);
}
