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
import {
  type AssetClass,
  classifyAssetClass,
  DISCOVERY_POOL,
  type DiscoveredCandidate,
  type DiscoveryInstrument,
  KLINE_CACHE_TTL_MS,
  lookupDiscoveryInstrument,
  scanOpportunities,
} from './opportunity-scanner';
import { PaperAccount, PaperTrade, PaperTrader, paperTrader } from './paper-trader';

export {
  type AssetClass,
  classifyAssetClass,
  DISCOVERY_POOL,
  type DiscoveredCandidate,
  type DiscoveryInstrument,
};

export type SleeveId = 'long_term' | 'short_term';
export type DualSleeveCycleScope = 'both' | 'short_term' | 'long_term';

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

export const dualSleeveRunSchema = z.object({
  scope: z.enum(['both', 'short_term', 'long_term']).optional(),
}).strict();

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
  assetClass: AssetClass;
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
  assetClass: AssetClass;
  signalReason: string;
  executedAt: string;
}

export interface TradeHistorySummary {
  totalTrades: number;
  buyTrades: number;
  sellTrades: number;
  winningTrades: number;
  losingTrades: number;
  winRatePct: number;
  totalRealizedPnl: number;
  totalCommission: number;
  byAssetClass: Record<string, number>;
}

export interface DualSleeveAction {
  timestamp: string;
  sleeve: SleeveId;
  symbol: string;
  market: ChartMarket;
  assetClass?: AssetClass;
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
  tradeHistory: SleevePaperTrade[];
  historySummary: TradeHistorySummary;
  discoveredCandidates: DiscoveredCandidate[];
  recentActions: DualSleeveAction[];
  warnings: string[];
}

export interface DualSleeveOrderResult {
  trade: SleevePaperTrade;
  status: DualSleeveStatus;
}

export interface PersistedDualSleeveState {
  holdings: {
    long_term: InternalPositionMeta[];
    short_term: InternalPositionMeta[];
  };
  trades: {
    long_term: SleevePaperTrade[];
    short_term: SleevePaperTrade[];
  };
  cooldownUntil: Record<string, number>;
  lastExitBarTimestamp: Record<string, number>;
  runCount: number;
  lastRunAt: string | null;
  macroRegime: MacroRegimeSnapshot | null;
  lastDiscovered: DiscoveredCandidate[];
  recentActions: DualSleeveAction[];
}

export interface DualSleeveStateStore {
  load(userId: string): Promise<PersistedDualSleeveState | null>;
  save(userId: string, state: PersistedDualSleeveState): Promise<void>;
  delete?(userId: string): Promise<void>;
}

export class InMemoryDualSleeveStateStore implements DualSleeveStateStore {
  private readonly store = new Map<string, PersistedDualSleeveState>();

  async load(userId: string): Promise<PersistedDualSleeveState | null> {
    const found = this.store.get(userId);
    return found ? structuredClone(found) : null;
  }

  async save(userId: string, state: PersistedDualSleeveState): Promise<void> {
    this.store.set(userId, structuredClone(state));
  }

  async delete(userId: string): Promise<void> {
    this.store.delete(userId);
  }
}

export class PostgresDualSleeveStateStore implements DualSleeveStateStore {
  private tableReady = false;
  private readonly fallback = new InMemoryDualSleeveStateStore();

  private async ensureTable(): Promise<boolean> {
    if (this.tableReady) return true;
    try {
      const { query } = await import('../../db/postgres');
      await query(`
        CREATE TABLE IF NOT EXISTS paper_dual_sleeve_state (
          user_id TEXT PRIMARY KEY,
          state JSONB NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      this.tableReady = true;
      return true;
    } catch (error) {
      logger.debug(`Dual-sleeve state table init fell back to memory: ${error instanceof Error ? error.message : 'unavailable'}`);
      return false;
    }
  }

  async load(userId: string): Promise<PersistedDualSleeveState | null> {
    const ready = await this.ensureTable();
    if (!ready) return this.fallback.load(userId);
    try {
      const { query } = await import('../../db/postgres');
      const rows = await query<{ state: PersistedDualSleeveState }>(
        'SELECT state FROM paper_dual_sleeve_state WHERE user_id = $1',
        [userId],
      );
      if (rows.length > 0 && rows[0]?.state) {
        return structuredClone(rows[0].state);
      }
      return this.fallback.load(userId);
    } catch (error) {
      logger.debug(`Dual-sleeve state load fell back to memory: ${error instanceof Error ? error.message : 'unavailable'}`);
      return this.fallback.load(userId);
    }
  }

  async save(userId: string, state: PersistedDualSleeveState): Promise<void> {
    await this.fallback.save(userId, state);
    const ready = await this.ensureTable();
    if (!ready) return;
    try {
      const { query } = await import('../../db/postgres');
      await query(
        `INSERT INTO paper_dual_sleeve_state (user_id, state, updated_at)
         VALUES ($1, $2::jsonb, NOW())
         ON CONFLICT (user_id)
         DO UPDATE SET state = EXCLUDED.state, updated_at = NOW()`,
        [userId, JSON.stringify(state)],
      );
    } catch (error) {
      logger.debug(`Dual-sleeve state save fell back to memory: ${error instanceof Error ? error.message : 'unavailable'}`);
    }
  }

  async delete(userId: string): Promise<void> {
    await this.fallback.delete(userId);
    const ready = await this.ensureTable();
    if (!ready) return;
    try {
      const { query } = await import('../../db/postgres');
      await query('DELETE FROM paper_dual_sleeve_state WHERE user_id = $1', [userId]);
    } catch {
      // Ignore fallback cleanup error
    }
  }
}

export interface DualSleeveDependencies {
  trader: PaperTrader;
  stateStore: DualSleeveStateStore;
  fetchCandlesticks: (symbol: string, market: ChartMarket, timeframe: '1d') => Promise<Candlestick[]>;
  fetchQuote: (symbol: string, market: ChartMarket) => Promise<Quote | null>;
  fetchMacroOverview: () => Promise<MacroLeiOverview>;
  now: () => Date;
  klineCacheTtlMs: number;
  includeNewsCatalysts: boolean;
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

interface UserSleeveState {
  hydrated: boolean;
  running: boolean;
  intervalSeconds: number;
  shortTermIntervalSeconds: number;
  longTermIntervalSeconds: number;
  nextShortTermRunAt: string | null;
  nextLongTermRunAt: string | null;
  timer: ReturnType<typeof setInterval> | null;
  longTermTimer: ReturnType<typeof setInterval> | null;
  inFlight: boolean;
  inFlightScope: DualSleeveCycleScope | null;
  pendingScope: DualSleeveCycleScope | null;
  inFlightPromise: Promise<DualSleeveStatus> | null;
  lastRunAt: string | null;
  runCount: number;
  macroRegime: MacroRegimeSnapshot | null;
  holdings: Record<SleeveId, Map<string, InternalPositionMeta>>;
  trades: Record<SleeveId, SleevePaperTrade[]>;
  cooldownUntil: Map<string, number>;
  lastExitBarTimestamp: Map<string, number>;
  lastDiscovered: DiscoveredCandidate[];
  recentActions: DualSleeveAction[];
  warnings: string[];
}

const MIN_ORDER_NOTIONAL_USD = 100;
const CASH_BUFFER_FACTOR = 0.995;
const MAX_RECENT_ACTIONS = 50;
const MAX_SLEEVE_TRADES = 500;
const MAX_LONG_TERM_CORE_CANDIDATES = 8;
const EXIT_COOLDOWN_MS = 24 * 3600_000;

const DEFAULT_LONG_TERM_SYMBOLS = new Set([
  'SGOV.US',
  'TLT.US',
  'GC=F',
  'GLD.US',
  'DBC.US',
  'CPER.US',
  'SPY.US',
  'QQQ.US',
  'AAPL.US',
  'MSFT.US',
  'AMZN.US',
  'META.US',
  'GOOGL.US',
  'JPM.US',
  'LLY.US',
  'COST.US',
  'XOM.US',
  'CVX.US',
  'LMT.US',
  'XLF.US',
  'XLK.US',
  'ORCL.US',
]);

const AUTO_RECOVERED_HOLDING_REASON = '从持久化模拟账户自动恢复持仓';

function instrumentKey(symbol: string, market: ChartMarket): string {
  return `${market}:${normalizeSymbol(symbol, market)}`;
}

function safeInstrumentKey(symbol: string, market: ChartMarket): string | null {
  try {
    return instrumentKey(symbol, market);
  } catch {
    return null;
  }
}

function matchLedgerToRecentActions(
  ledger: readonly PaperTrade[],
  recentActions: readonly DualSleeveAction[],
): Map<number, DualSleeveAction> {
  const matched = new Map<number, DualSleeveAction>();
  if (ledger.length === 0 || recentActions.length === 0) return matched;

  // Match newest-first because recentActions retains the most recent MAX_RECENT_ACTIONS entries.
  const descendingLedger = [...ledger].sort((a, b) => (
    b.timestamp !== a.timestamp ? b.timestamp - a.timestamp : b.id - a.id
  ));
  const usedActionIndices = new Set<number>();

  for (const trade of descendingLedger) {
    const tradeKey = safeInstrumentKey(trade.symbol, trade.market);
    if (!tradeKey) continue;
    const qtyTol = Math.max(1e-6, trade.quantity * 1e-6);
    const priceTol = Math.max(1e-4, trade.fillPrice * 1e-5);

    for (let i = 0; i < recentActions.length; i += 1) {
      if (usedActionIndices.has(i)) continue;
      const action = recentActions[i];
      if (action.action !== trade.side || action.reason !== trade.reason) continue;
      const actionKey = safeInstrumentKey(action.symbol, action.market);
      if (actionKey !== tradeKey) continue;
      if (Math.abs(action.quantity - trade.quantity) > qtyTol) continue;
      if (Math.abs(action.price - trade.fillPrice) > priceTol) continue;

      usedActionIndices.add(i);
      matched.set(trade.id, action);
      break;
    }
  }

  return matched;
}

function replaySleeveHoldingFromTrades(
  trades: readonly SleevePaperTrade[],
  key: string,
  sleeve: SleeveId,
  markPrice: number,
): InternalPositionMeta | null {
  const matching = trades.filter(t => safeInstrumentKey(t.symbol, t.market) === key);
  if (matching.length === 0) return null;

  const sorted = [...matching].sort((a, b) => (
    a.timestamp !== b.timestamp ? a.timestamp - b.timestamp : a.id - b.id
  ));

  let qty = 0;
  let averageCost = 0;
  let costBasis = 0;
  let openedAt: string | undefined;
  let openedBarTimestamp: number | undefined;
  let lastSignalReason: string | undefined;

  for (const trade of sorted) {
    if (trade.side === 'buy') {
      const notional = trade.quantity * trade.fillPrice;
      const cost = notional + trade.commission;
      if (qty <= 1e-9) {
        qty = 0;
        averageCost = 0;
        costBasis = 0;
        openedAt = trade.executedAt || timestampToIso(trade.timestamp);
        openedBarTimestamp = trade.timestamp;
      }
      averageCost = (averageCost * qty + notional) / (qty + trade.quantity);
      qty += trade.quantity;
      costBasis += cost;
      lastSignalReason = trade.signalReason || lastSignalReason;
    } else if (qty > 1e-9) {
      const ratio = Math.min(1, trade.quantity / qty);
      costBasis = Math.max(0, costBasis * (1 - ratio));
      qty = Math.max(0, qty - trade.quantity);
      if (qty <= 1e-9) {
        qty = 0;
        averageCost = 0;
        costBasis = 0;
        openedAt = undefined;
        openedBarTimestamp = undefined;
        lastSignalReason = undefined;
      }
    }
  }

  if (qty <= 1e-9) return null;

  const defaultBands = sleeve === 'long_term' ? LONG_TERM_RISK_BANDS : SHORT_TERM_RISK_BANDS;
  const sample = sorted[sorted.length - 1];
  return {
    sleeve,
    symbol: normalizeSymbol(sample.symbol, sample.market),
    market: sample.market,
    quantity: qty,
    averageCost,
    costBasis,
    markPrice,
    stopLossPct: defaultBands.stopLossPct,
    takeProfitPct: defaultBands.takeProfitPct,
    openedAt: openedAt ?? timestampToIso(sample.timestamp),
    openedBarTimestamp,
    lastSignalReason: lastSignalReason ?? AUTO_RECOVERED_HOLDING_REASON,
  };
}

function isSleeveEntryInCooldown(
  state: UserSleeveState,
  sleeve: SleeveId,
  key: string,
  barTimestamp: number,
  nowMs: number,
): boolean {
  const cdKey = `${sleeve}:${key}`;
  const cdUntil = state.cooldownUntil.get(cdKey) ?? 0;
  const lastExitBar = state.lastExitBarTimestamp.get(cdKey);
  return nowMs < cdUntil || (lastExitBar !== undefined && barTimestamp <= lastExitBar);
}

function mergeCycleScopes(a: DualSleeveCycleScope, b: DualSleeveCycleScope): DualSleeveCycleScope {
  return a === b ? a : 'both';
}

function cycleScopeCovers(active: DualSleeveCycleScope, requested: DualSleeveCycleScope): boolean {
  return active === 'both' || active === requested;
}

function roundQty(quantity: number): number {
  return Math.floor(quantity * 1e6) / 1e6;
}

function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}

function timestampToIso(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return new Date().toISOString();
  const ms = ts > 1e12 ? ts : ts * 1000;
  return new Date(ms).toISOString();
}

function inferDefaultSleeve(symbol: string, market: ChartMarket, stopLossPct?: number): SleeveId {
  try {
    const norm = normalizeSymbol(symbol, market);
    if (DEFAULT_LONG_TERM_SYMBOLS.has(norm)) return 'long_term';
    const discovered = lookupDiscoveryInstrument(norm, market);
    if (discovered?.preferredSleeve === 'long_term') return 'long_term';
    if (stopLossPct !== undefined) {
      if (stopLossPct >= 6) return 'long_term';
      if (stopLossPct <= 5) return 'short_term';
    }
    if (discovered?.role === 'core' || discovered?.role === 'defensive_cash' || discovered?.role === 'defensive_hedge') {
      return 'long_term';
    }
  } catch {
    // fallback below
  }
  return 'short_term';
}

function inferHydratedSignalReason(trade: PaperTrade, sleeve: SleeveId): string {
  const sleeveLabel = sleeve === 'long_term' ? '长线核心仓' : '短线波段仓';
  switch (trade.reason) {
    case 'stop_loss':
      return `止损触发平仓 (${sleeveLabel})`;
    case 'take_profit':
      return `止盈触发平仓 (${sleeveLabel})`;
    case 'manual':
      return `手动模拟下单 (${sleeveLabel})`;
    case 'end_of_data':
      return `周期结算平仓 (${sleeveLabel})`;
    default:
      return trade.side === 'buy'
        ? `量化策略建仓 (${sleeveLabel})`
        : `量化策略平仓 (${sleeveLabel})`;
  }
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

function buildTradeHistoryAndSummary(
  state: UserSleeveState,
  account: PaperAccount,
): { tradeHistory: SleevePaperTrade[]; historySummary: TradeHistorySummary } {
  const byId = new Map<number, SleevePaperTrade>();

  for (const sleeve of ['long_term', 'short_term'] as const) {
    for (const trade of state.trades[sleeve]) {
      byId.set(trade.id, {
        ...trade,
        sleeve: trade.sleeve ?? sleeve,
        assetClass: trade.assetClass ?? classifyAssetClass(trade.symbol, trade.market),
        executedAt: trade.executedAt || timestampToIso(trade.timestamp),
      });
    }
  }

  // Ensure every single trade in account.ledger is represented
  for (const ledgerTrade of account.ledger) {
    if (!byId.has(ledgerTrade.id)) {
      const sleeve = inferDefaultSleeve(ledgerTrade.symbol, ledgerTrade.market);
      byId.set(ledgerTrade.id, {
        ...ledgerTrade,
        sleeve,
        assetClass: classifyAssetClass(ledgerTrade.symbol, ledgerTrade.market),
        signalReason: inferHydratedSignalReason(ledgerTrade, sleeve),
        executedAt: timestampToIso(ledgerTrade.timestamp),
      });
    }
  }

  const tradeHistory = [...byId.values()].sort((a, b) => {
    if (b.timestamp !== a.timestamp) return b.timestamp - a.timestamp;
    return b.id - a.id;
  });

  let buyTrades = 0;
  let sellTrades = 0;
  let winningTrades = 0;
  let losingTrades = 0;
  let totalRealizedPnl = 0;
  let totalCommission = 0;
  const byAssetClass: Record<string, number> = {};

  for (const trade of tradeHistory) {
    totalCommission += trade.commission;
    byAssetClass[trade.assetClass] = (byAssetClass[trade.assetClass] ?? 0) + 1;
    if (trade.side === 'buy') {
      buyTrades += 1;
    } else {
      sellTrades += 1;
      totalRealizedPnl += trade.realizedPnl;
      if (trade.realizedPnl > 0) winningTrades += 1;
      else if (trade.realizedPnl < 0) losingTrades += 1;
    }
  }

  const winRatePct = sellTrades > 0 ? roundMoney((winningTrades / sellTrades) * 100) : 0;

  return {
    tradeHistory,
    historySummary: {
      totalTrades: tradeHistory.length,
      buyTrades,
      sellTrades,
      winningTrades,
      losingTrades,
      winRatePct,
      totalRealizedPnl: roundMoney(totalRealizedPnl),
      totalCommission: roundMoney(totalCommission),
      byAssetClass,
    },
  };
}

export class DualSleevePaperEngine {
  private readonly states = new Map<string, UserSleeveState>();
  private readonly deps: DualSleeveDependencies;

  constructor(deps: Partial<DualSleeveDependencies> = {}) {
    const usingCustomTrader = deps.trader !== undefined;
    const usingCustomCandles = deps.fetchCandlesticks !== undefined;
    this.deps = {
      trader: deps.trader ?? paperTrader,
      stateStore: deps.stateStore ?? (usingCustomTrader ? new InMemoryDualSleeveStateStore() : new PostgresDualSleeveStateStore()),
      fetchCandlesticks: deps.fetchCandlesticks ?? candlesticks,
      fetchQuote: deps.fetchQuote ?? quote,
      fetchMacroOverview: deps.fetchMacroOverview ?? (() => getMacroLeiOverview()),
      now: deps.now ?? (() => new Date()),
      klineCacheTtlMs: deps.klineCacheTtlMs ?? (usingCustomCandles ? 0 : KLINE_CACHE_TTL_MS),
      includeNewsCatalysts: deps.includeNewsCatalysts ?? !usingCustomCandles,
    };
  }

  private getOrCreateState(userId: string): UserSleeveState {
    let state = this.states.get(userId);
    if (!state) {
      state = {
        hydrated: false,
        running: false,
        intervalSeconds: DEFAULT_SHORT_TERM_INTERVAL_SECONDS,
        shortTermIntervalSeconds: DEFAULT_SHORT_TERM_INTERVAL_SECONDS,
        longTermIntervalSeconds: DEFAULT_LONG_TERM_INTERVAL_SECONDS,
        nextShortTermRunAt: null,
        nextLongTermRunAt: null,
        timer: null,
        longTermTimer: null,
        inFlight: false,
        inFlightScope: null,
        pendingScope: null,
        inFlightPromise: null,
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
        lastDiscovered: [],
        recentActions: [],
        warnings: [],
      };
      this.states.set(userId, state);
    }
    return state;
  }

  private serializeState(state: UserSleeveState): PersistedDualSleeveState {
    return {
      holdings: {
        long_term: [...state.holdings.long_term.values()].map(item => ({ ...item })),
        short_term: [...state.holdings.short_term.values()].map(item => ({ ...item })),
      },
      trades: {
        long_term: structuredClone(state.trades.long_term),
        short_term: structuredClone(state.trades.short_term),
      },
      cooldownUntil: Object.fromEntries(state.cooldownUntil.entries()),
      lastExitBarTimestamp: Object.fromEntries(state.lastExitBarTimestamp.entries()),
      runCount: state.runCount,
      lastRunAt: state.lastRunAt,
      macroRegime: state.macroRegime ? structuredClone(state.macroRegime) : null,
      lastDiscovered: structuredClone(state.lastDiscovered),
      recentActions: structuredClone(state.recentActions),
    };
  }

  private async persistUserState(userId: string, state: UserSleeveState): Promise<void> {
    try {
      await this.deps.stateStore.save(userId, this.serializeState(state));
    } catch (error) {
      logger.debug(`Failed to persist dual-sleeve state for ${userId}: ${error instanceof Error ? error.message : 'unknown'}`);
    }
  }

  /**
   * Hydrates persisted dual-sleeve metadata from PostgreSQL (or configured stateStore)
   * AND reconciles 100% of `PaperAccount.positions` and `PaperAccount.ledger` so
   * positions & trade history NEVER disappear or reset to 0 after a server restart.
   */
  async hydrateUserState(userId: string): Promise<{ state: UserSleeveState; account: PaperAccount }> {
    const state = this.getOrCreateState(userId);
    let dirty = false;

    if (!state.hydrated) {
      const persisted = await this.deps.stateStore.load(userId).catch(() => null);
      if (persisted) {
        state.holdings.long_term.clear();
        state.holdings.short_term.clear();
        for (const sleeve of ['long_term', 'short_term'] as const) {
          for (const item of persisted.holdings?.[sleeve] ?? []) {
            try {
              const key = instrumentKey(item.symbol, item.market);
              state.holdings[sleeve].set(key, {
                ...item,
                sleeve,
                symbol: normalizeSymbol(item.symbol, item.market),
              });
            } catch {
              // ignore invalid persisted symbol
            }
          }
          state.trades[sleeve] = (persisted.trades?.[sleeve] ?? []).map(t => ({
            ...t,
            sleeve: t.sleeve ?? sleeve,
            assetClass: t.assetClass ?? classifyAssetClass(t.symbol, t.market),
            executedAt: t.executedAt || timestampToIso(t.timestamp),
          }));
        }
        state.cooldownUntil = new Map(
          Object.entries(persisted.cooldownUntil ?? {}).filter(([, v]) => Number.isFinite(v)),
        );
        state.lastExitBarTimestamp = new Map(
          Object.entries(persisted.lastExitBarTimestamp ?? {}).filter(([, v]) => Number.isFinite(v)),
        );
        state.runCount = Number.isFinite(persisted.runCount) ? persisted.runCount : 0;
        state.lastRunAt = persisted.lastRunAt ?? null;
        state.macroRegime = persisted.macroRegime ?? null;
        state.lastDiscovered = Array.isArray(persisted.lastDiscovered) ? persisted.lastDiscovered : [];
        state.recentActions = Array.isArray(persisted.recentActions) ? persisted.recentActions : [];
      }
      state.hydrated = true;
    }

    const account = await this.deps.trader.summary(userId);
    const reconciledChanges = this.reconcileWithAccount(state, account);
    if (reconciledChanges) {
      dirty = true;
    }

    if (dirty) {
      await this.persistUserState(userId, state);
    }

    return { state, account };
  }

  private reconcileWithAccount(state: UserSleeveState, account: PaperAccount): boolean {
    let changed = false;

    // If the underlying paper account was reset externally, clear stale sleeve holdings & trades.
    if (account.positions.length === 0 && account.ledger.length === 0) {
      if (
        state.holdings.long_term.size > 0
        || state.holdings.short_term.size > 0
        || state.trades.long_term.length > 0
        || state.trades.short_term.length > 0
      ) {
        state.holdings.long_term.clear();
        state.holdings.short_term.clear();
        state.trades.long_term = [];
        state.trades.short_term = [];
        state.recentActions = [];
        return true;
      }
      return false;
    }

    // 1. Reconcile & backfill trades from account.ledger, recovering exact cross-sleeve attribution from recentActions
    const actionByTradeId = matchLedgerToRecentActions(account.ledger, state.recentActions);
    let tradesUpdated = false;

    for (const sleeve of ['long_term', 'short_term'] as const) {
      const remaining: SleevePaperTrade[] = [];
      for (const trade of state.trades[sleeve]) {
        if (!trade.assetClass) {
          trade.assetClass = classifyAssetClass(trade.symbol, trade.market);
          changed = true;
        }
        if (!trade.executedAt) {
          trade.executedAt = timestampToIso(trade.timestamp);
          changed = true;
        }
        const matchedAction = actionByTradeId.get(trade.id);
        const isAutoHydratedReason = trade.signalReason === inferHydratedSignalReason(trade, sleeve);
        if (matchedAction && isAutoHydratedReason) {
          if (matchedAction.sleeve !== sleeve) {
            state.trades[matchedAction.sleeve].push({
              ...trade,
              sleeve: matchedAction.sleeve,
              signalReason: matchedAction.signalReason || inferHydratedSignalReason(trade, matchedAction.sleeve),
            });
            changed = true;
            tradesUpdated = true;
            continue;
          }
          if (matchedAction.signalReason && matchedAction.signalReason !== trade.signalReason) {
            trade.signalReason = matchedAction.signalReason;
            changed = true;
          }
        }
        remaining.push(trade);
      }
      state.trades[sleeve] = remaining;
    }

    const existingTradeIds = new Set<number>();
    const sleevesByKey = new Map<string, Set<SleeveId>>();
    const registerKeySleeve = (key: string, sleeve: SleeveId) => {
      let set = sleevesByKey.get(key);
      if (!set) {
        set = new Set<SleeveId>();
        sleevesByKey.set(key, set);
      }
      set.add(sleeve);
    };

    for (const sleeve of ['long_term', 'short_term'] as const) {
      for (const [key] of state.holdings[sleeve].entries()) {
        registerKeySleeve(key, sleeve);
      }
      for (const trade of state.trades[sleeve]) {
        existingTradeIds.add(trade.id);
        const key = instrumentKey(trade.symbol, trade.market);
        registerKeySleeve(key, sleeve);
      }
    }

    // Use open position SL/TP bands as a sleeve hint only when no sleeve metadata exists yet
    const stopLossSleeveHint = new Map<string, SleeveId>();
    for (const pos of account.positions) {
      const key = instrumentKey(pos.symbol, pos.market);
      if (pos.stopLossPct !== undefined) {
        if (pos.stopLossPct <= 5) {
          stopLossSleeveHint.set(key, 'short_term');
        } else if (pos.stopLossPct >= 6) {
          stopLossSleeveHint.set(key, 'long_term');
        }
      }
    }

    for (const ledgerTrade of account.ledger) {
      if (existingTradeIds.has(ledgerTrade.id)) continue;
      const key = instrumentKey(ledgerTrade.symbol, ledgerTrade.market);
      const matchedAction = actionByTradeId.get(ledgerTrade.id);
      const knownSleeves = sleevesByKey.get(key);
      const singleKnownSleeve = knownSleeves?.size === 1 ? [...knownSleeves][0] : undefined;
      const sleeve = matchedAction?.sleeve
        ?? singleKnownSleeve
        ?? stopLossSleeveHint.get(key)
        ?? inferDefaultSleeve(ledgerTrade.symbol, ledgerTrade.market);
      const assetClass = classifyAssetClass(ledgerTrade.symbol, ledgerTrade.market);
      const sleeveTrade: SleevePaperTrade = {
        ...ledgerTrade,
        sleeve,
        assetClass,
        signalReason: matchedAction?.signalReason || inferHydratedSignalReason(ledgerTrade, sleeve),
        executedAt: timestampToIso(ledgerTrade.timestamp),
      };
      state.trades[sleeve].push(sleeveTrade);
      existingTradeIds.add(ledgerTrade.id);
      registerKeySleeve(key, sleeve);
      tradesUpdated = true;
      changed = true;
    }

    if (tradesUpdated) {
      for (const sleeve of ['long_term', 'short_term'] as const) {
        state.trades[sleeve].sort((a, b) => {
          if (b.timestamp !== a.timestamp) return b.timestamp - a.timestamp;
          return b.id - a.id;
        });
        if (state.trades[sleeve].length > MAX_SLEEVE_TRADES) {
          state.trades[sleeve].length = MAX_SLEEVE_TRADES;
        }
      }
    }

    // 2. Reconcile positions: prune closed positions, update marks, and restore/split per-sleeve positions
    const accountPosByKey = new Map<string, PaperAccount['positions'][number]>();
    for (const pos of account.positions) {
      accountPosByKey.set(instrumentKey(pos.symbol, pos.market), pos);
    }

    for (const sleeve of ['long_term', 'short_term'] as const) {
      for (const [key, meta] of state.holdings[sleeve].entries()) {
        const acctPos = accountPosByKey.get(key);
        if (!acctPos || acctPos.quantity <= 1e-9) {
          state.holdings[sleeve].delete(key);
          changed = true;
        } else {
          meta.markPrice = acctPos.markPrice;
        }
      }
    }

    for (const [key, acctPos] of accountPosByKey.entries()) {
      if (acctPos.quantity <= 1e-9) continue;
      const ltMeta = state.holdings.long_term.get(key);
      const stMeta = state.holdings.short_term.get(key);
      const qtyDriftTol = Math.max(1e-5, acctPos.quantity * 1e-4);
      const hasAutoRecovered =
        ltMeta?.lastSignalReason === AUTO_RECOVERED_HOLDING_REASON
        || stMeta?.lastSignalReason === AUTO_RECOVERED_HOLDING_REASON;
      const missingOneSleeveWithDrift =
        Boolean(ltMeta) !== Boolean(stMeta)
        && Math.abs((ltMeta?.quantity ?? 0) + (stMeta?.quantity ?? 0) - acctPos.quantity) > qtyDriftTol;

      if ((!ltMeta && !stMeta) || hasAutoRecovered || missingOneSleeveWithDrift) {
        const ltReplay = replaySleeveHoldingFromTrades(state.trades.long_term, key, 'long_term', acctPos.markPrice);
        const stReplay = replaySleeveHoldingFromTrades(state.trades.short_term, key, 'short_term', acctPos.markPrice);
        const replayedTotal = (ltReplay?.quantity ?? 0) + (stReplay?.quantity ?? 0);
        const replayMatchesTotal = replayedTotal > 1e-9 && (
          Boolean(ltReplay && stReplay)
          || Math.abs(replayedTotal - acctPos.quantity) <= Math.max(1e-3, acctPos.quantity * 0.01)
        );

        // If one non-auto-recovered sleeve already exists and the other sleeve was missing, restore the missing sleeve.
        if (missingOneSleeveWithDrift && !hasAutoRecovered && ltReplay && stReplay) {
          const existingSleeve = ltMeta ? 'long_term' : 'short_term';
          const missingSleeve = existingSleeve === 'long_term' ? 'short_term' : 'long_term';
          const existingMeta = (ltMeta ?? stMeta)!;
          const missingReplay = missingSleeve === 'long_term' ? ltReplay : stReplay;
          if (Math.abs(existingMeta.quantity + missingReplay.quantity - acctPos.quantity) <= Math.max(1e-3, acctPos.quantity * 0.01)) {
            state.holdings[missingSleeve].set(key, missingReplay);
            changed = true;
            continue;
          }
        }

        if (replayMatchesTotal && (!ltMeta && !stMeta || hasAutoRecovered)) {
          if (ltReplay && stReplay) {
            const scale = Math.abs(replayedTotal - acctPos.quantity) > qtyDriftTol
              ? acctPos.quantity / replayedTotal
              : 1;
            const scaledLtQty = scale === 1 ? ltReplay.quantity : roundQty(ltReplay.quantity * scale);
            const scaledLtCost = ltReplay.costBasis * scale;
            const nextLt: InternalPositionMeta = {
              ...ltReplay,
              quantity: scaledLtQty,
              costBasis: scaledLtCost,
            };
            const nextSt: InternalPositionMeta = {
              ...stReplay,
              quantity: scale === 1 ? stReplay.quantity : Math.max(0, acctPos.quantity - scaledLtQty),
              costBasis: scale === 1 ? stReplay.costBasis : Math.max(0, acctPos.costBasis - scaledLtCost),
            };
            const sameLt = ltMeta
              && Math.abs(ltMeta.quantity - nextLt.quantity) <= qtyDriftTol
              && ltMeta.lastSignalReason === nextLt.lastSignalReason;
            const sameSt = stMeta
              && Math.abs(stMeta.quantity - nextSt.quantity) <= qtyDriftTol
              && stMeta.lastSignalReason === nextSt.lastSignalReason;
            if (!sameLt || !sameSt) {
              state.holdings.long_term.set(key, nextLt);
              state.holdings.short_term.set(key, nextSt);
              changed = true;
            }
            continue;
          }

          const targetSleeve: SleeveId = ltReplay ? 'long_term' : 'short_term';
          const replay = (ltReplay ?? stReplay)!;
          const otherSleeve: SleeveId = targetSleeve === 'long_term' ? 'short_term' : 'long_term';
          const nextMeta: InternalPositionMeta = {
            ...replay,
            quantity: acctPos.quantity,
            averageCost: acctPos.averageCost,
            costBasis: acctPos.costBasis,
            stopLossPct: acctPos.stopLossPct ?? replay.stopLossPct,
            takeProfitPct: acctPos.takeProfitPct ?? replay.takeProfitPct,
          };
          const currentTarget = state.holdings[targetSleeve].get(key);
          const hasOther = state.holdings[otherSleeve].has(key);
          const alreadyMatches = currentTarget && !hasOther
            && Math.abs(currentTarget.quantity - nextMeta.quantity) <= qtyDriftTol
            && currentTarget.lastSignalReason === nextMeta.lastSignalReason;
          if (!alreadyMatches) {
            state.holdings[otherSleeve].delete(key);
            state.holdings[targetSleeve].set(key, nextMeta);
            changed = true;
          }
          continue;
        }
      }

      if (!ltMeta && !stMeta) {
        // Position exists in PaperAccount without matching sleeve trade replay -> restore via best heuristic
        const knownSleeves = sleevesByKey.get(key);
        const singleKnownSleeve = knownSleeves?.size === 1 ? [...knownSleeves][0] : undefined;
        const inferredSleeve = singleKnownSleeve
          ?? stopLossSleeveHint.get(key)
          ?? inferDefaultSleeve(acctPos.symbol, acctPos.market, acctPos.stopLossPct);
        const defaultBands = inferredSleeve === 'long_term' ? LONG_TERM_RISK_BANDS : SHORT_TERM_RISK_BANDS;

        // Find the most recent buy timestamp in ledger for this symbol to set openedAt accurately
        let latestBuyTs: number | undefined;
        for (let i = account.ledger.length - 1; i >= 0; i -= 1) {
          const t = account.ledger[i];
          if (t.side === 'buy' && instrumentKey(t.symbol, t.market) === key) {
            latestBuyTs = t.timestamp;
            break;
          }
        }

        state.holdings[inferredSleeve].set(key, {
          sleeve: inferredSleeve,
          symbol: normalizeSymbol(acctPos.symbol, acctPos.market),
          market: acctPos.market,
          quantity: acctPos.quantity,
          averageCost: acctPos.averageCost,
          costBasis: acctPos.costBasis,
          markPrice: acctPos.markPrice,
          stopLossPct: acctPos.stopLossPct ?? defaultBands.stopLossPct,
          takeProfitPct: acctPos.takeProfitPct ?? defaultBands.takeProfitPct,
          openedAt: latestBuyTs !== undefined ? timestampToIso(latestBuyTs) : this.deps.now().toISOString(),
          openedBarTimestamp: latestBuyTs,
          lastSignalReason: AUTO_RECOVERED_HOLDING_REASON,
        });
        changed = true;
      } else {
        // Reconcile drift if total sleeve quantity diverges materially from account position
        const totalSleeveQty = (ltMeta?.quantity ?? 0) + (stMeta?.quantity ?? 0);
        if (Math.abs(totalSleeveQty - acctPos.quantity) > qtyDriftTol) {
          if (ltMeta && !stMeta) {
            ltMeta.quantity = acctPos.quantity;
            ltMeta.averageCost = acctPos.averageCost;
            ltMeta.costBasis = acctPos.costBasis;
            ltMeta.markPrice = acctPos.markPrice;
          } else if (stMeta && !ltMeta) {
            stMeta.quantity = acctPos.quantity;
            stMeta.averageCost = acctPos.averageCost;
            stMeta.costBasis = acctPos.costBasis;
            stMeta.markPrice = acctPos.markPrice;
          } else if (ltMeta && stMeta && totalSleeveQty > 0) {
            const scale = acctPos.quantity / totalSleeveQty;
            ltMeta.quantity = roundQty(ltMeta.quantity * scale);
            ltMeta.costBasis = ltMeta.costBasis * scale;
            stMeta.quantity = Math.max(0, acctPos.quantity - ltMeta.quantity);
            stMeta.costBasis = Math.max(0, acctPos.costBasis - ltMeta.costBasis);
          }
          changed = true;
        }
      }
    }

    // 3. Backfill recentActions from hydrated trades if empty
    if (state.recentActions.length === 0 && account.ledger.length > 0) {
      const merged = [...state.trades.long_term, ...state.trades.short_term]
        .sort((a, b) => (b.timestamp !== a.timestamp ? b.timestamp - a.timestamp : b.id - a.id))
        .slice(0, MAX_RECENT_ACTIONS);
      state.recentActions = merged.map(t => ({
        timestamp: t.executedAt || timestampToIso(t.timestamp),
        sleeve: t.sleeve,
        symbol: t.symbol,
        market: t.market,
        assetClass: t.assetClass,
        action: t.side,
        quantity: t.quantity,
        price: t.fillPrice,
        reason: t.reason,
        signalReason: t.signalReason,
        ...(t.side === 'sell' ? { realizedPnl: roundMoney(t.realizedPnl) } : {}),
      }));
      changed = true;
    }

    // Ensure combined tracked sleeve quantities never exceed the backing PaperAccount position
    // (e.g. after an external partial sell), so sleeve exits never get stuck on Insufficient paper position.
    for (const [key, acctPos] of accountPosByKey.entries()) {
      const lt = state.holdings.long_term.get(key);
      const st = state.holdings.short_term.get(key);
      const trackedTotal = (lt?.quantity ?? 0) + (st?.quantity ?? 0);
      if (trackedTotal > acctPos.quantity + 1e-9) {
        const scale = acctPos.quantity / trackedTotal;
        for (const [sleeve, meta] of [['long_term', lt], ['short_term', st]] as const) {
          if (!meta) continue;
          meta.quantity *= scale;
          meta.costBasis *= scale;
          if (meta.quantity <= 1e-9) {
            state.holdings[sleeve].delete(key);
          }
        }
        changed = true;
      }
    }

    return changed;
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
    const assetClass = classifyAssetClass(trade.symbol, trade.market);
    let sleeveRealizedPnl = trade.realizedPnl;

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
      const ratio = existing.quantity > 0 ? Math.min(1, trade.quantity / existing.quantity) : 1;
      const soldCostBasis = existing.costBasis * ratio;
      // Compute realized PnL against this sleeve's own cost basis rather than the shared
      // PaperAccount's blended position cost when both sleeves hold the same symbol.
      sleeveRealizedPnl = trade.quantity * trade.fillPrice - trade.commission - soldCostBasis;
      existing.costBasis = Math.max(0, existing.costBasis - soldCostBasis);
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
      realizedPnl: sleeveRealizedPnl,
      sleeve,
      assetClass,
      signalReason,
      executedAt: timestampToIso(trade.timestamp),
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
      assetClass,
      action: trade.side,
      quantity: trade.quantity,
      price: trade.fillPrice,
      reason: trade.reason,
      signalReason,
      ...(trade.side === 'sell' ? { realizedPnl: roundMoney(sleeveRealizedPnl) } : {}),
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
        assetClass: classifyAssetClass(meta.symbol, meta.market),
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

    const heldKeys = new Set<string>([
      ...state.holdings.long_term.keys(),
      ...state.holdings.short_term.keys(),
    ]);

    const discoveredCandidates = state.lastDiscovered.map(item => ({
      ...item,
      held: heldKeys.has(instrumentKey(item.symbol, item.market)),
    }));

    const { tradeHistory, historySummary } = buildTradeHistoryAndSummary(state, account);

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
      tradeHistory,
      historySummary,
      discoveredCandidates,
      recentActions: structuredClone(state.recentActions),
      warnings: [...state.warnings],
    };
  }

  async getStatus(userId: string): Promise<DualSleeveStatus> {
    const { state, account } = await this.hydrateUserState(userId);
    return this.buildStatus(state, account);
  }

  async placeSleeveOrder(userId: string, rawInput: SleevePaperOrderInput): Promise<DualSleeveOrderResult> {
    const input = sleevePaperOrderSchema.parse(rawInput);
    const normalizedSymbol = normalizeSymbol(input.symbol, input.market);
    const { state } = await this.hydrateUserState(userId);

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
    let orderQuantity = quantity;
    if (input.side === 'sell') {
      const holding = state.holdings[input.sleeve].get(key);
      if (!holding || holding.quantity <= 1e-9 || quantity > holding.quantity + 1e-9) {
        throw new RangeError(`Insufficient ${input.sleeve} sleeve position for ${normalizedSymbol}`);
      }
      orderQuantity = Math.min(quantity, holding.quantity);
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
        quantity: orderQuantity,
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

    await this.persistUserState(userId, state);
    const updatedAccount = await this.deps.trader.summary(userId);
    return {
      trade: sleeveTrade,
      status: this.buildStatus(state, updatedAccount),
    };
  }

  async runCycle(userId: string, options: { scope?: DualSleeveCycleScope } = {}): Promise<DualSleeveStatus> {
    const scope: DualSleeveCycleScope = options.scope ?? 'both';
    const state = this.getOrCreateState(userId);
    if (state.inFlightPromise) {
      // Queue/coalesce non-covered scopes (e.g. hourly long_term firing during 5m short_term).
      if (!state.inFlightScope || !cycleScopeCovers(state.inFlightScope, scope)) {
        state.pendingScope = state.pendingScope ? mergeCycleScopes(state.pendingScope, scope) : scope;
      }
      return state.inFlightPromise;
    }

    state.inFlight = true;
    state.inFlightScope = scope;
    const runPromise = (async () => {
      let nextScope: DualSleeveCycleScope | null = scope;
      let latestStatus: DualSleeveStatus | null = null;
      try {
        await this.hydrateUserState(userId);
        while (nextScope) {
          const currentScope: DualSleeveCycleScope = nextScope;
          state.inFlightScope = currentScope;
          latestStatus = await this.executeSingleCycle(userId, state, currentScope);
          nextScope = state.pendingScope;
          state.pendingScope = null;
        }
        return latestStatus!;
      } finally {
        state.inFlight = false;
        state.inFlightScope = null;
        state.pendingScope = null;
        state.inFlightPromise = null;
      }
    })();

    state.inFlightPromise = runPromise;
    return runPromise;
  }

  private async executeSingleCycle(
    userId: string,
    state: UserSleeveState,
    scope: DualSleeveCycleScope,
  ): Promise<DualSleeveStatus> {
    const warnings: string[] = [];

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

    // 2. Run autonomous multi-asset opportunity scan (held positions + commodities + broad US equities + HK/crypto + news)
    const heldInstruments: { symbol: string; market: ChartMarket }[] = [];
    for (const sleeve of ['long_term', 'short_term'] as const) {
      for (const pos of state.holdings[sleeve].values()) {
        heldInstruments.push({ symbol: pos.symbol, market: pos.market });
      }
    }

    const scanResult = await scanOpportunities({
      heldInstruments,
      macroRegime: macroRegime.regime,
      cycleIndex: state.runCount,
      fetchCandlesticks: this.deps.fetchCandlesticks,
      cacheTtlMs: this.deps.klineCacheTtlMs,
      includeNewsCatalysts: this.deps.includeNewsCatalysts,
      nowMs: this.deps.now().getTime(),
      topN: 15,
    });

    const { batch, barsByKey, candidates } = scanResult;
    warnings.push(...scanResult.warnings);
    state.lastDiscovered = candidates;

    // Build score map for ranking entries across sleeves
    const scoreByKey = new Map<string, number>();
    for (const c of candidates) {
      scoreByKey.set(instrumentKey(c.symbol, c.market), c.score);
    }

    // Mark existing positions to market first
    const marks: { symbol: string; market: ChartMarket; price: number }[] = [];
    for (const item of batch) {
      const key = instrumentKey(item.symbol, item.market);
      const bars = barsByKey.get(key);
      const latestClose = bars?.at(-1)?.close;
      if (latestClose && Number.isFinite(latestClose) && latestClose > 0) {
        marks.push({ symbol: item.symbol, market: item.market, price: latestClose });
      }
    }

    if (marks.length > 0) {
      await this.deps.trader.markToMarket(userId, marks);
    }

    let account = await this.deps.trader.summary(userId);
    this.reconcileWithAccount(state, account);

    // 3. Process exits first across ALL held positions in both sleeves (frees cash and enforces SL/TP)
    await this.processLongTermExits(userId, state, barsByKey, warnings);
    await this.processShortTermExits(userId, state, barsByKey, warnings);

    // 4. Refresh account after exits, then process entries / macro allocations by scope
    if (scope === 'both' || scope === 'long_term') {
      account = await this.deps.trader.summary(userId);
      this.reconcileWithAccount(state, account);
      await this.processLongTermEntries(userId, state, account, macroRegime, batch, barsByKey, scoreByKey, warnings);
    }

    if (scope === 'both' || scope === 'short_term') {
      account = await this.deps.trader.summary(userId);
      this.reconcileWithAccount(state, account);
      await this.processShortTermEntries(userId, state, account, batch, barsByKey, scoreByKey, warnings);
    }

    state.lastRunAt = this.deps.now().toISOString();
    state.runCount += 1;
    state.warnings = warnings;

    await this.persistUserState(userId, state);
    const finalAccount = await this.deps.trader.summary(userId);
    return this.buildStatus(state, finalAccount);
  }

  private async processLongTermExits(
    userId: string,
    state: UserSleeveState,
    barsByKey: Map<string, Candlestick[]>,
    warnings: string[],
  ): Promise<void> {
    for (const [key, holding] of [...state.holdings.long_term.entries()]) {
      if (!holding || holding.quantity <= 1e-9) continue;

      const bars = barsByKey.get(key);
      if (!bars || bars.length === 0) continue;
      const latestBar = bars[bars.length - 1];

      // Check SL/TP first (with same-day close-only whipsaw protection)
      const slTp = checkBarStopTarget(holding, latestBar);
      if (slTp) {
        await this.executeSleeveSell(userId, state, 'long_term', holding, holding.quantity, slTp.price, slTp.reason, slTp.label, latestBar.timestamp, warnings);
        continue;
      }

      // Defensive cash/gold hedge anchors are managed by macro allocation weights;
      // all other long-term equities & trend commodities exit if trend breaks below both EMA20 and EMA120
      const isDefensiveAnchor = holding.symbol === 'SGOV.US' || holding.symbol === 'TLT.US' || holding.symbol === 'GC=F';
      if (!isDefensiveAnchor) {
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
    batch: readonly DiscoveryInstrument[],
    barsByKey: Map<string, Candlestick[]>,
    scoreByKey: ReadonlyMap<string, number>,
    warnings: string[],
  ): Promise<void> {
    const longTermBudgetUsd = account.equity * (LONG_TERM_BUDGET_PCT / 100);
    let currentAllocated = this.computeSleeveAllocatedUsd(state, 'long_term');
    let availableCash = account.cash * CASH_BUFFER_FACTOR;
    const nowMs = this.deps.now().getTime();

    // Defensive sleeve targets: SGOV.US and GC=F
    const sgovItem = DISCOVERY_POOL.find(i => i.symbol === 'SGOV.US')!;
    const goldItem = DISCOVERY_POOL.find(i => i.symbol === 'GC=F')!;
    const defensiveTargets: { item: DiscoveryInstrument; weightPct: number; requireTrend: boolean }[] = [
      { item: sgovItem, weightPct: macroRegime.sgovWeightPct, requireTrend: false },
      { item: goldItem, weightPct: macroRegime.goldWeightPct, requireTrend: macroRegime.regime === 'expansion' },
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

      if (!existing && isSleeveEntryInCooldown(state, 'long_term', key, latestBar.timestamp, nowMs)) {
        continue;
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

    // Autonomous Core Equities & Commodity Trend Leaders: split remaining weight across top trend-confirmed candidates
    const equityBudgetPct = Math.max(0, 100 - macroRegime.defensiveTargetPct);
    const coreBudgetUsd = longTermBudgetUsd * (equityBudgetPct / 100);
    const coreCandidates: { item: DiscoveryInstrument; bars: Candlestick[]; trend: LongTermTrendEvaluation; score: number }[] = [];

    for (const item of batch) {
      if (item.role === 'defensive_cash' || item.symbol === 'GC=F' || item.preferredSleeve === 'short_term') continue;
      const key = instrumentKey(item.symbol, item.market);
      const bars = barsByKey.get(key);
      if (!bars || bars.length < 2) continue;
      const trend = evaluateLongTermTrend(bars);
      if (trend?.trendConfirmed) {
        coreCandidates.push({ item, bars, trend, score: scoreByKey.get(key) ?? 50 });
      }
    }

    if (coreCandidates.length === 0) return;

    // Prioritize US equities & commodities over HK/crypto, then rank by scanner score descending
    const isPrimaryClass = (ac: AssetClass) => ac === 'us_equity' || ac === 'commodity' || ac === 'bond_cash';
    coreCandidates.sort((a, b) => {
      const aPrimary = isPrimaryClass(a.item.assetClass) ? 0 : 1;
      const bPrimary = isPrimaryClass(b.item.assetClass) ? 0 : 1;
      if (aPrimary !== bPrimary) return aPrimary - bPrimary;
      return b.score - a.score;
    });

    const selectedCandidates = coreCandidates.slice(0, MAX_LONG_TERM_CORE_CANDIDATES);
    const singleCoreCapUsd = longTermBudgetUsd * 0.30;
    const nonUsCapUsd = longTermBudgetUsd * 0.15;
    let nonUsAllocated = 0;
    for (const pos of state.holdings.long_term.values()) {
      const ac = classifyAssetClass(pos.symbol, pos.market);
      if (!isPrimaryClass(ac)) nonUsAllocated += pos.quantity * pos.markPrice;
    }

    const perSymbolTargetUsd = Math.min(coreBudgetUsd / selectedCandidates.length, singleCoreCapUsd);
    for (const candidate of selectedCandidates) {
      const norm = normalizeSymbol(candidate.item.symbol, candidate.item.market);
      const key = instrumentKey(norm, candidate.item.market);
      const latestBar = candidate.bars[candidate.bars.length - 1];
      const existing = state.holdings.long_term.get(key);
      if (!existing && isSleeveEntryInCooldown(state, 'long_term', key, latestBar.timestamp, nowMs)) {
        continue;
      }
      const currentValue = existing ? existing.quantity * latestBar.close : 0;

      const primary = isPrimaryClass(candidate.item.assetClass);
      const effectiveTargetUsd = primary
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

      const labelPrefix = candidate.item.assetClass === 'commodity' ? '长线大宗趋势建仓' : '长线核心建仓';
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
        `${labelPrefix}: ${candidate.trend.reason}`,
        latestBar.timestamp,
        warnings,
      );
      if (bought) {
        currentAllocated = this.computeSleeveAllocatedUsd(state, 'long_term');
        if (!primary) nonUsAllocated += buyUsd;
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
    for (const [key, holding] of [...state.holdings.short_term.entries()]) {
      if (!holding || holding.quantity <= 1e-9) continue;

      const bars = barsByKey.get(key);
      if (!bars || bars.length === 0) continue;
      const latestBar = bars[bars.length - 1];

      // 1. Check tighter SL/TP first (3.5% SL / 7.5% TP, same-day close-only whipsaw protection)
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
    batch: readonly DiscoveryInstrument[],
    barsByKey: Map<string, Candlestick[]>,
    scoreByKey: ReadonlyMap<string, number>,
    warnings: string[],
  ): Promise<void> {
    const shortTermBudgetUsd = account.equity * (SHORT_TERM_BUDGET_PCT / 100);
    let currentAllocated = this.computeSleeveAllocatedUsd(state, 'short_term');
    let availableCash = account.cash * CASH_BUFFER_FACTOR;
    const perTradeCapUsd = shortTermBudgetUsd / 4; // Max 25% of short-term sleeve (10% total) per swing trade
    const isPrimarySwing = (ac: AssetClass) => ac === 'us_equity' || ac === 'commodity';
    const nonUsShortCapUsd = shortTermBudgetUsd * 0.25; // Prioritize US equities & commodities (>=75% short-term budget)
    let nonUsShortAllocated = 0;
    for (const pos of state.holdings.short_term.values()) {
      const ac = classifyAssetClass(pos.symbol, pos.market);
      if (!isPrimarySwing(ac)) nonUsShortAllocated += pos.quantity * pos.markPrice;
    }

    // Rank swing candidates by scanner score descending so strongest setups get capital first
    const swingPool = batch
      .filter(item => item.role !== 'defensive_cash' && item.assetClass !== 'bond_cash')
      .map(item => ({
        item,
        score: scoreByKey.get(instrumentKey(item.symbol, item.market)) ?? 50,
      }))
      .sort((a, b) => b.score - a.score);

    for (const { item } of swingPool) {
      const norm = normalizeSymbol(item.symbol, item.market);
      const key = instrumentKey(norm, item.market);
      if (state.holdings.short_term.has(key)) continue;

      const bars = barsByKey.get(key);
      if (!bars || bars.length < 16) continue;

      const latestBar = bars[bars.length - 1];
      const nowMs = this.deps.now().getTime();
      if (isSleeveEntryInCooldown(state, 'short_term', key, latestBar.timestamp, nowMs)) {
        continue;
      }

      const swing = evaluateShortTermSwing(bars);
      if (!swing || swing.action !== 'buy') continue;

      const remainingSleeveBudget = Math.max(0, shortTermBudgetUsd - currentAllocated);
      const primary = isPrimarySwing(item.assetClass);
      const nonUsAllowance = primary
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
        if (!primary) nonUsShortAllocated += buyUsd;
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
    const sellQty = Math.min(quantity, holding.quantity);
    if (sellQty <= 1e-9) return false;
    try {
      const trade = await this.deps.trader.placeOrder(
        userId,
        {
          symbol: holding.symbol,
          market: holding.market,
          side: 'sell',
          quantity: sellQty,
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

  private clearAutoTimers(state: UserSleeveState): void {
    if (state.timer) {
      clearInterval(state.timer);
      state.timer = null;
    }
    if (state.longTermTimer) {
      clearInterval(state.longTermTimer);
      state.longTermTimer = null;
    }
    state.pendingScope = null;
    state.running = false;
    state.nextShortTermRunAt = null;
    state.nextLongTermRunAt = null;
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

    const { state } = await this.hydrateUserState(userId);
    this.clearAutoTimers(state);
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

    return this.getStatus(userId);
  }

  async stopAuto(userId: string): Promise<DualSleeveStatus> {
    const { state } = await this.hydrateUserState(userId);
    this.clearAutoTimers(state);
    return this.getStatus(userId);
  }

  stopAll(): void {
    for (const state of this.states.values()) {
      this.clearAutoTimers(state);
    }
  }

  clearState(userId?: string): void {
    if (userId) {
      const state = this.states.get(userId);
      if (state) this.clearAutoTimers(state);
      this.states.delete(userId);
      return;
    }
    this.stopAll();
    this.states.clear();
  }
}

export { DualSleevePaperEngine as DualSleevePaperService };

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
