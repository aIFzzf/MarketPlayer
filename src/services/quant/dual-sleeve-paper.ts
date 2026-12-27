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
  weightPct: number;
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
  realizedPnlPct?: number;
}

export interface TradeHistorySummary {
  totalTrades: number;
  buyTrades: number;
  sellTrades: number;
  winningTrades: number;
  losingTrades: number;
  winRatePct: number;
  totalRealizedPnl: number;
  totalRealizedPnlPct: number;
  avgRealizedPnlPct: number;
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
  realizedPnlPct?: number;
}

export interface SleeveSummary {
  budgetPct: number;
  budgetUsd: number;
  allocatedUsd: number;
  utilizationPct: number;
  portfolioWeightPct: number;
  positions: SleevePosition[];
  trades: SleevePaperTrade[];
}

export interface AssetClassAllocation {
  assetClass: AssetClass;
  positionCount: number;
  marketValue: number;
  costBasis: number;
  weightPct: number;
  unrealizedPnl: number;
  unrealizedPnlPct: number;
}

export interface UsEquitySummary {
  positionCount: number;
  marketValue: number;
  costBasis: number;
  weightPct: number;
  unrealizedPnl: number;
  unrealizedPnlPct: number;
}

export interface PortfolioAllocationSummary {
  totalEquity: number;
  totalPositionValue: number;
  totalPositionPct: number;
  cash: number;
  cashPct: number;
  byAssetClass: AssetClassAllocation[];
  usEquitySummary: UsEquitySummary;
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
  portfolioAllocation: PortfolioAllocationSummary;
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
  manualOrderInFlight: boolean;
  mutationLock: Promise<void>;
  accountLock: Promise<void>;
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
const LONG_TERM_SINGLE_CORE_CAP_PCT = 0.30;
const LONG_TERM_SINGLE_CAP_TRIM_BUFFER = 1.1;
const LONG_TERM_SLEEVE_TRIM_BUFFER = 1.05;
const EXIT_COOLDOWN_MS = 24 * 3600_000;
const RESTORED_HOLDING_REASON = '从持久化模拟账户自动恢复持仓';

function isDefensiveAnchorSymbol(symbol: string): boolean {
  return symbol === 'SGOV.US' || symbol === 'TLT.US' || symbol === 'GC=F';
}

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

function instrumentKey(symbol: string, market: ChartMarket): string {
  return `${market}:${normalizeSymbol(symbol, market)}`;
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

function normalizeLegacySleeveKey(rawKey: string): string {
  if (rawKey.startsWith('shortTerm:')) return `short_term:${rawKey.slice('shortTerm:'.length)}`;
  if (rawKey.startsWith('longTerm:')) return `long_term:${rawKey.slice('longTerm:'.length)}`;
  return rawKey;
}

function normalizeSleeveKeyMap(entries: Record<string, number> | undefined): {
  map: Map<string, number>;
  migrated: boolean;
} {
  const map = new Map<string, number>();
  let migrated = false;
  for (const [rawKey, value] of Object.entries(entries ?? {})) {
    if (!Number.isFinite(value)) continue;
    const normalizedKey = normalizeLegacySleeveKey(rawKey);
    if (normalizedKey !== rawKey) migrated = true;
    const prev = map.get(normalizedKey);
    map.set(normalizedKey, prev === undefined ? value : Math.max(prev, value));
  }
  return { map, migrated };
}

function safeInstrumentKey(symbol: string, market: ChartMarket): string {
  try {
    return instrumentKey(symbol, market);
  } catch {
    return `${market}:${symbol.trim().toUpperCase()}`;
  }
}

function isSyntheticHydratedReason(trade: SleevePaperTrade, sleeve: SleeveId): boolean {
  return trade.signalReason === inferHydratedSignalReason(trade, sleeve);
}

function matchLedgerTradesToActions(
  ledger: readonly PaperTrade[],
  recentActions: readonly DualSleeveAction[],
): Map<number, DualSleeveAction> {
  const matched = new Map<number, DualSleeveAction>();
  if (ledger.length === 0 || recentActions.length === 0) return matched;

  const usedActions = new Set<number>();
  const ledgerAsc = [...ledger].sort((a, b) => (a.timestamp !== b.timestamp ? a.timestamp - b.timestamp : a.id - b.id));

  for (const trade of ledgerAsc) {
    const tradeKey = safeInstrumentKey(trade.symbol, trade.market);
    const qtyTol = Math.max(1e-5, trade.quantity * 1e-4);
    const priceTol = Math.max(1e-3, trade.fillPrice * 1e-3);

    // Walk oldest-first since recentActions is stored newest-first.
    for (let i = recentActions.length - 1; i >= 0; i -= 1) {
      if (usedActions.has(i)) continue;
      const action = recentActions[i];
      if (
        action.action === trade.side
        && action.reason === trade.reason
        && safeInstrumentKey(action.symbol, action.market) === tradeKey
        && Math.abs(action.quantity - trade.quantity) <= qtyTol
        && Math.abs(action.price - trade.fillPrice) <= priceTol
      ) {
        usedActions.add(i);
        matched.set(trade.id, action);
        break;
      }
    }
  }

  return matched;
}

function replaySleeveHoldingsFromTrades(
  trades: Record<SleeveId, readonly SleevePaperTrade[]>,
  accountPosByKey: ReadonlyMap<string, PaperAccount['positions'][number]>,
): Record<SleeveId, Map<string, InternalPositionMeta>> {
  const holdings: Record<SleeveId, Map<string, InternalPositionMeta>> = {
    long_term: new Map(),
    short_term: new Map(),
  };

  const seenIds = new Set<number>();
  const chronological: Array<{ sleeve: SleeveId; trade: SleevePaperTrade }> = [];
  for (const sleeve of ['long_term', 'short_term'] as const) {
    for (const trade of trades[sleeve]) {
      if (seenIds.has(trade.id)) continue;
      seenIds.add(trade.id);
      chronological.push({ sleeve: trade.sleeve ?? sleeve, trade });
    }
  }
  chronological.sort((a, b) => (
    a.trade.timestamp !== b.trade.timestamp
      ? a.trade.timestamp - b.trade.timestamp
      : a.trade.id - b.trade.id
  ));

  for (const { sleeve, trade } of chronological) {
    const key = safeInstrumentKey(trade.symbol, trade.market);
    const map = holdings[sleeve];
    const existing = map.get(key);
    const bands = sleeve === 'long_term' ? LONG_TERM_RISK_BANDS : SHORT_TERM_RISK_BANDS;
    if (trade.side === 'buy') {
      const notional = trade.quantity * trade.fillPrice;
      const cost = notional + trade.commission;
      if (existing) {
        const nextQty = existing.quantity + trade.quantity;
        existing.averageCost = nextQty > 0 ? (existing.averageCost * existing.quantity + notional) / nextQty : existing.averageCost;
        existing.quantity = nextQty;
        existing.costBasis += cost;
        existing.lastSignalReason = trade.signalReason || existing.lastSignalReason;
      } else {
        const acctPos = accountPosByKey.get(key);
        map.set(key, {
          sleeve,
          symbol: normalizeSymbol(trade.symbol, trade.market),
          market: trade.market,
          quantity: trade.quantity,
          averageCost: trade.fillPrice,
          costBasis: cost,
          markPrice: acctPos?.markPrice ?? trade.referencePrice,
          stopLossPct: bands.stopLossPct,
          takeProfitPct: bands.takeProfitPct,
          openedAt: trade.executedAt || timestampToIso(trade.timestamp),
          openedBarTimestamp: trade.timestamp,
          lastSignalReason: trade.signalReason || RESTORED_HOLDING_REASON,
        });
      }
    } else if (existing) {
      const ratio = existing.quantity > 0 ? Math.min(1, trade.quantity / existing.quantity) : 1;
      const soldCostBasis = existing.costBasis * ratio;
      existing.costBasis = Math.max(0, existing.costBasis - soldCostBasis);
      existing.quantity = Math.max(0, existing.quantity - trade.quantity);
      if (existing.quantity <= 1e-9) {
        map.delete(key);
      }
    }
  }

  for (const [key, acctPos] of accountPosByKey.entries()) {
    const lt = holdings.long_term.get(key);
    const st = holdings.short_term.get(key);
    if (lt && !st && acctPos.stopLossPct !== undefined) lt.stopLossPct = acctPos.stopLossPct;
    if (lt && !st && acctPos.takeProfitPct !== undefined) lt.takeProfitPct = acctPos.takeProfitPct;
    if (st && !lt && acctPos.stopLossPct !== undefined) st.stopLossPct = acctPos.stopLossPct;
    if (st && !lt && acctPos.takeProfitPct !== undefined) st.takeProfitPct = acctPos.takeProfitPct;

    const total = (lt?.quantity ?? 0) + (st?.quantity ?? 0);
    if (total > 0 && Math.abs(total - acctPos.quantity) > Math.max(1e-5, acctPos.quantity * 1e-4)) {
      const scale = acctPos.quantity / total;
      if (lt) {
        lt.quantity = st ? roundQty(lt.quantity * scale) : acctPos.quantity;
        lt.costBasis *= scale;
        lt.markPrice = acctPos.markPrice;
      }
      if (st) {
        st.quantity = lt ? Math.max(0, acctPos.quantity - lt.quantity) : acctPos.quantity;
        st.costBasis = lt ? Math.max(0, acctPos.costBasis - lt.costBasis) : acctPos.costBasis;
        st.markPrice = acctPos.markPrice;
      }
    }
  }

  return holdings;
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

  if (position.openedBarTimestamp !== undefined && bar.timestamp < position.openedBarTimestamp) {
    // Never evaluate SL/TP against a stale historical bar older than the entry bar.
    return null;
  }

  // On the same daily bar that we entered, only evaluate live current price (bar.close),
  // never earlier pre-entry intraday low/high/open that would immediately whipsaw-stop us.
  if (position.openedBarTimestamp !== undefined && bar.timestamp === position.openedBarTimestamp) {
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

function resolveTradeRealizedPnlPct(trade: Pick<PaperTrade, 'side' | 'quantity' | 'fillPrice' | 'commission' | 'realizedPnl' | 'realizedPnlPct'>): number | undefined {
  if (trade.side !== 'sell') return undefined;
  if (typeof trade.realizedPnlPct === 'number' && Number.isFinite(trade.realizedPnlPct)) {
    return roundMoney(trade.realizedPnlPct);
  }
  const netProceeds = trade.quantity * trade.fillPrice - trade.commission;
  const inferredCostBasis = netProceeds - trade.realizedPnl;
  if (!Number.isFinite(inferredCostBasis) || inferredCostBasis <= 1e-9) {
    return 0;
  }
  return roundMoney((trade.realizedPnl / inferredCostBasis) * 100);
}

function buildTradeHistoryAndSummary(
  state: UserSleeveState,
  account: PaperAccount,
): { tradeHistory: SleevePaperTrade[]; historySummary: TradeHistorySummary } {
  const byId = new Map<number, SleevePaperTrade>();

  for (const sleeve of ['long_term', 'short_term'] as const) {
    for (const trade of state.trades[sleeve]) {
      const realizedPnlPct = resolveTradeRealizedPnlPct(trade);
      byId.set(trade.id, {
        ...trade,
        ...(realizedPnlPct !== undefined ? { realizedPnlPct } : {}),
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
      const realizedPnlPct = resolveTradeRealizedPnlPct(ledgerTrade);
      byId.set(ledgerTrade.id, {
        ...ledgerTrade,
        ...(realizedPnlPct !== undefined ? { realizedPnlPct } : {}),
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
  let totalClosedCostBasis = 0;
  let sumSellPnlPct = 0;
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
      const pct = resolveTradeRealizedPnlPct(trade) ?? 0;
      sumSellPnlPct += pct;
      const inferredCost = trade.quantity * trade.fillPrice - trade.commission - trade.realizedPnl;
      if (Number.isFinite(inferredCost) && inferredCost > 0) {
        totalClosedCostBasis += inferredCost;
      }
      if (trade.realizedPnl > 0) winningTrades += 1;
      else if (trade.realizedPnl < 0) losingTrades += 1;
    }
  }

  const winRatePct = sellTrades > 0 ? roundMoney((winningTrades / sellTrades) * 100) : 0;
  const totalRealizedPnlPct = totalClosedCostBasis > 0
    ? roundMoney((totalRealizedPnl / totalClosedCostBasis) * 100)
    : 0;
  const avgRealizedPnlPct = sellTrades > 0 ? roundMoney(sumSellPnlPct / sellTrades) : 0;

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
      totalRealizedPnlPct,
      avgRealizedPnlPct,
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
        manualOrderInFlight: false,
        mutationLock: Promise.resolve(),
        accountLock: Promise.resolve(),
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

  private async withLock<T>(
    state: UserSleeveState,
    lockField: 'mutationLock' | 'accountLock',
    fn: () => Promise<T>,
  ): Promise<T> {
    const prev = state[lockField];
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    state[lockField] = gate;
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
    }
  }

  /**
   * Hydrates persisted dual-sleeve metadata from PostgreSQL (or configured stateStore)
   * AND reconciles 100% of `PaperAccount.positions` and `PaperAccount.ledger` so
   * positions & trade history NEVER disappear or reset to 0 after a server restart.
   */
  async hydrateUserState(userId: string): Promise<{ state: UserSleeveState; account: PaperAccount }> {
    const state = this.getOrCreateState(userId);
    const account = await this.withLock(state, 'accountLock', () => this.hydrateUserStateLocked(userId, state));
    return { state, account };
  }

  private async hydrateUserStateLocked(
    userId: string,
    state: UserSleeveState,
    options: { reconcile?: boolean } = {},
  ): Promise<PaperAccount> {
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
        const cdNorm = normalizeSleeveKeyMap(persisted.cooldownUntil);
        const exitNorm = normalizeSleeveKeyMap(persisted.lastExitBarTimestamp);
        state.cooldownUntil = cdNorm.map;
        state.lastExitBarTimestamp = exitNorm.map;
        if (cdNorm.migrated || exitNorm.migrated) {
          dirty = true;
        }
        state.runCount = Number.isFinite(persisted.runCount) ? persisted.runCount : 0;
        state.lastRunAt = persisted.lastRunAt ?? null;
        state.macroRegime = persisted.macroRegime ?? null;
        state.lastDiscovered = Array.isArray(persisted.lastDiscovered) ? persisted.lastDiscovered : [];
        state.recentActions = Array.isArray(persisted.recentActions) ? persisted.recentActions : [];
      }
      state.hydrated = true;
    }

    const account = await this.deps.trader.summary(userId);
    if (options.reconcile !== false) {
      const reconciledChanges = this.reconcileWithAccount(state, account);
      if (reconciledChanges) {
        dirty = true;
      }
      if (dirty) {
        await this.persistUserState(userId, state);
      }
    }

    return account;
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

    // 1. Reconcile & backfill trades from account.ledger using recentActions provenance first
    const matchedActions = matchLedgerTradesToActions(account.ledger, state.recentActions);
    const existingTradeIds = new Set<number>();
    const knownSleeveByKey = new Map<string, SleeveId>();

    // Repair any previously misattributed synthetic trades when recentActions preserves true sleeve provenance
    const movedTrades: Array<{ target: SleeveId; trade: SleevePaperTrade }> = [];
    for (const sleeve of ['long_term', 'short_term'] as const) {
      const kept: SleevePaperTrade[] = [];
      for (const trade of state.trades[sleeve]) {
        if (!trade.assetClass) {
          trade.assetClass = classifyAssetClass(trade.symbol, trade.market);
          changed = true;
        }
        if (!trade.executedAt) {
          trade.executedAt = timestampToIso(trade.timestamp);
          changed = true;
        }
        const matched = matchedActions.get(trade.id);
        if (matched && isSyntheticHydratedReason(trade, sleeve)) {
          if (matched.sleeve !== sleeve) {
            movedTrades.push({
              target: matched.sleeve,
              trade: {
                ...trade,
                sleeve: matched.sleeve,
                signalReason: matched.signalReason || inferHydratedSignalReason(trade, matched.sleeve),
              },
            });
            changed = true;
            continue;
          }
          if (matched.signalReason && matched.signalReason !== trade.signalReason) {
            trade.signalReason = matched.signalReason;
            changed = true;
          }
        }
        kept.push(trade);
      }
      state.trades[sleeve] = kept;
    }
    for (const { target, trade } of movedTrades) {
      state.trades[target].push(trade);
    }

    for (const sleeve of ['long_term', 'short_term'] as const) {
      for (const [key] of state.holdings[sleeve].entries()) {
        knownSleeveByKey.set(key, sleeve);
      }
      const deduped: SleevePaperTrade[] = [];
      for (const trade of state.trades[sleeve]) {
        if (existingTradeIds.has(trade.id)) {
          changed = true;
          continue;
        }
        existingTradeIds.add(trade.id);
        deduped.push(trade);
        const key = instrumentKey(trade.symbol, trade.market);
        if (!knownSleeveByKey.has(key)) knownSleeveByKey.set(key, sleeve);
      }
      state.trades[sleeve] = deduped;
    }

    // Use open position SL/TP bands as a sleeve hint only when persisted metadata & actions are absent
    for (const pos of account.positions) {
      const key = instrumentKey(pos.symbol, pos.market);
      if (!knownSleeveByKey.has(key) && pos.stopLossPct !== undefined) {
        if (pos.stopLossPct <= 5) {
          knownSleeveByKey.set(key, 'short_term');
        } else if (pos.stopLossPct >= 6) {
          knownSleeveByKey.set(key, 'long_term');
        }
      }
    }

    let hydratedAnyTrade = movedTrades.length > 0;
    for (const ledgerTrade of account.ledger) {
      if (existingTradeIds.has(ledgerTrade.id)) continue;
      const key = instrumentKey(ledgerTrade.symbol, ledgerTrade.market);
      const matched = matchedActions.get(ledgerTrade.id);
      const sleeve = matched?.sleeve ?? knownSleeveByKey.get(key) ?? inferDefaultSleeve(ledgerTrade.symbol, ledgerTrade.market);
      const assetClass = classifyAssetClass(ledgerTrade.symbol, ledgerTrade.market);
      const sleeveTrade: SleevePaperTrade = {
        ...ledgerTrade,
        sleeve,
        assetClass,
        signalReason: matched?.signalReason || inferHydratedSignalReason(ledgerTrade, sleeve),
        executedAt: timestampToIso(ledgerTrade.timestamp),
      };
      state.trades[sleeve].push(sleeveTrade);
      existingTradeIds.add(ledgerTrade.id);
      knownSleeveByKey.set(key, sleeve);
      hydratedAnyTrade = true;
      changed = true;
    }

    if (hydratedAnyTrade) {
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

    // 2. Reconcile positions: prune closed positions, update marks, and restore/repair sleeve split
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

    const replayedHoldings = replaySleeveHoldingsFromTrades(state.trades, accountPosByKey);

    for (const [key, acctPos] of accountPosByKey.entries()) {
      if (acctPos.quantity <= 1e-9) continue;
      const ltMeta = state.holdings.long_term.get(key);
      const stMeta = state.holdings.short_term.get(key);
      const replayedLt = replayedHoldings.long_term.get(key);
      const replayedSt = replayedHoldings.short_term.get(key);
      const hasAutoRestoredHolding =
        ltMeta?.lastSignalReason === RESTORED_HOLDING_REASON
        || stMeta?.lastSignalReason === RESTORED_HOLDING_REASON;
      const totalSleeveQty = (ltMeta?.quantity ?? 0) + (stMeta?.quantity ?? 0);
      const qtyTol = Math.max(1e-5, acctPos.quantity * 1e-4);

      if (!ltMeta && !stMeta) {
        if (replayedLt || replayedSt) {
          if (replayedLt) state.holdings.long_term.set(key, replayedLt);
          if (replayedSt) state.holdings.short_term.set(key, replayedSt);
        } else {
          // Fallback when ledger history is unavailable
          const inferredSleeve = knownSleeveByKey.get(key)
            ?? inferDefaultSleeve(acctPos.symbol, acctPos.market, acctPos.stopLossPct);
          const defaultBands = inferredSleeve === 'long_term' ? LONG_TERM_RISK_BANDS : SHORT_TERM_RISK_BANDS;

          let latestBuyTs: number | undefined;
          let latestSignalBuyTs: number | undefined;
          for (let i = account.ledger.length - 1; i >= 0; i -= 1) {
            const t = account.ledger[i];
            if (t.side === 'buy' && instrumentKey(t.symbol, t.market) === key) {
              if (latestBuyTs === undefined) latestBuyTs = t.timestamp;
              if (t.reason === 'signal') {
                latestSignalBuyTs = t.timestamp;
                break;
              }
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
            openedBarTimestamp: latestSignalBuyTs ?? latestBuyTs,
            lastSignalReason: RESTORED_HOLDING_REASON,
          });
        }
        changed = true;
      } else if (
        (hasAutoRestoredHolding && (replayedLt || replayedSt))
        || ((!ltMeta || !stMeta) && replayedLt && replayedSt && Math.abs(totalSleeveQty - acctPos.quantity) > qtyTol)
      ) {
        const divergesFromReplay =
          Boolean(ltMeta) !== Boolean(replayedLt)
          || Boolean(stMeta) !== Boolean(replayedSt)
          || Math.abs((ltMeta?.quantity ?? 0) - (replayedLt?.quantity ?? 0)) > qtyTol
          || Math.abs((stMeta?.quantity ?? 0) - (replayedSt?.quantity ?? 0)) > qtyTol;
        if (divergesFromReplay) {
          if (replayedLt) state.holdings.long_term.set(key, replayedLt);
          else state.holdings.long_term.delete(key);
          if (replayedSt) state.holdings.short_term.set(key, replayedSt);
          else state.holdings.short_term.delete(key);
          changed = true;
        }
      } else if (Math.abs(totalSleeveQty - acctPos.quantity) > qtyTol) {
        // Reconcile drift if total sleeve quantity diverges materially from account position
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
    let sleeveRealizedPnlPct = resolveTradeRealizedPnlPct(trade);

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
        if (trade.reason === 'signal') {
          existing.openedBarTimestamp = existing.openedBarTimestamp !== undefined
            ? Math.max(existing.openedBarTimestamp, trade.timestamp)
            : trade.timestamp;
        }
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
          openedBarTimestamp: trade.reason === 'signal' ? trade.timestamp : undefined,
          lastSignalReason: signalReason,
        });
      }
    } else if (existing) {
      const ratio = existing.quantity > 0 ? Math.min(1, trade.quantity / existing.quantity) : 1;
      const soldCostBasis = existing.costBasis * ratio;
      // Compute realized PnL against this sleeve's own cost basis rather than the shared
      // PaperAccount's blended position cost when both sleeves hold the same symbol.
      sleeveRealizedPnl = trade.quantity * trade.fillPrice - trade.commission - soldCostBasis;
      sleeveRealizedPnlPct = soldCostBasis > 0 ? roundMoney((sleeveRealizedPnl / soldCostBasis) * 100) : 0;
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
      ...(sleeveRealizedPnlPct !== undefined ? { realizedPnlPct: sleeveRealizedPnlPct } : {}),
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
      ...(trade.side === 'sell'
        ? {
            realizedPnl: roundMoney(sleeveRealizedPnl),
            ...(sleeveRealizedPnlPct !== undefined ? { realizedPnlPct: sleeveRealizedPnlPct } : {}),
          }
        : {}),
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
      const weightPct = totalEquity > 0 ? (marketValue / totalEquity) * 100 : 0;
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
        weightPct: roundMoney(weightPct),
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
    const portfolioWeightPct = totalEquity > 0 ? roundMoney((allocatedUsd / totalEquity) * 100) : 0;

    return {
      budgetPct,
      budgetUsd,
      allocatedUsd,
      utilizationPct,
      portfolioWeightPct,
      positions,
      trades: state.trades[sleeve].map(t => {
        const realizedPnlPct = resolveTradeRealizedPnlPct(t);
        return {
          ...structuredClone(t),
          ...(realizedPnlPct !== undefined ? { realizedPnlPct } : {}),
        };
      }),
    };
  }

  private buildPortfolioAllocation(
    account: PaperAccount,
    longSleeve: SleeveSummary,
    shortSleeve: SleeveSummary,
  ): PortfolioAllocationSummary {
    const totalEquity = roundMoney(account.equity);
    const cash = roundMoney(account.cash);
    const allPositions = [...longSleeve.positions, ...shortSleeve.positions];

    const byClassMap = new Map<AssetClass, {
      positionCount: number;
      marketValue: number;
      costBasis: number;
      unrealizedPnl: number;
    }>();

    let totalPositionValue = 0;
    for (const pos of allPositions) {
      totalPositionValue += pos.marketValue;
      const current = byClassMap.get(pos.assetClass) ?? {
        positionCount: 0,
        marketValue: 0,
        costBasis: 0,
        unrealizedPnl: 0,
      };
      current.positionCount += 1;
      current.marketValue += pos.marketValue;
      current.costBasis += pos.costBasis;
      current.unrealizedPnl += pos.unrealizedPnl;
      byClassMap.set(pos.assetClass, current);
    }

    const byAssetClass: AssetClassAllocation[] = [...byClassMap.entries()]
      .map(([assetClass, agg]) => ({
        assetClass,
        positionCount: agg.positionCount,
        marketValue: roundMoney(agg.marketValue),
        costBasis: roundMoney(agg.costBasis),
        weightPct: totalEquity > 0 ? roundMoney((agg.marketValue / totalEquity) * 100) : 0,
        unrealizedPnl: roundMoney(agg.unrealizedPnl),
        unrealizedPnlPct: agg.costBasis > 0 ? roundMoney((agg.unrealizedPnl / agg.costBasis) * 100) : 0,
      }))
      .sort((a, b) => b.marketValue - a.marketValue);

    const usAgg = byClassMap.get('us_equity');
    const usEquitySummary: UsEquitySummary = usAgg
      ? {
          positionCount: usAgg.positionCount,
          marketValue: roundMoney(usAgg.marketValue),
          costBasis: roundMoney(usAgg.costBasis),
          weightPct: totalEquity > 0 ? roundMoney((usAgg.marketValue / totalEquity) * 100) : 0,
          unrealizedPnl: roundMoney(usAgg.unrealizedPnl),
          unrealizedPnlPct: usAgg.costBasis > 0 ? roundMoney((usAgg.unrealizedPnl / usAgg.costBasis) * 100) : 0,
        }
      : {
          positionCount: 0,
          marketValue: 0,
          costBasis: 0,
          weightPct: 0,
          unrealizedPnl: 0,
          unrealizedPnlPct: 0,
        };

    const totalPositionValueRounded = roundMoney(totalPositionValue);
    const totalPositionPct = totalEquity > 0 ? roundMoney((totalPositionValue / totalEquity) * 100) : 0;
    const cashPct = totalEquity > 0 ? roundMoney((cash / totalEquity) * 100) : 0;

    return {
      totalEquity,
      totalPositionValue: totalPositionValueRounded,
      totalPositionPct,
      cash,
      cashPct,
      byAssetClass,
      usEquitySummary,
    };
  }

  private buildStatus(
    state: UserSleeveState,
    account: PaperAccount,
    options: { reconcile?: boolean } = {},
  ): DualSleeveStatus {
    if (options.reconcile !== false) {
      this.reconcileWithAccount(state, account);
    }

    const heldKeys = new Set<string>([
      ...state.holdings.long_term.keys(),
      ...state.holdings.short_term.keys(),
    ]);

    const discoveredCandidates = state.lastDiscovered.map(item => ({
      ...item,
      held: heldKeys.has(instrumentKey(item.symbol, item.market)),
    }));

    const { tradeHistory, historySummary } = buildTradeHistoryAndSummary(state, account);
    const longTermSleeve = this.buildSleeveSummary(state, 'long_term', account.equity);
    const shortTermSleeve = this.buildSleeveSummary(state, 'short_term', account.equity);
    const portfolioAllocation = this.buildPortfolioAllocation(account, longTermSleeve, shortTermSleeve);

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
      portfolioAllocation,
      sleeves: {
        long_term: longTermSleeve,
        short_term: shortTermSleeve,
      },
      tradeHistory,
      historySummary,
      discoveredCandidates,
      recentActions: structuredClone(state.recentActions),
      warnings: [...state.warnings],
    };
  }

  async getStatus(userId: string): Promise<DualSleeveStatus> {
    const state = this.getOrCreateState(userId);
    return this.withLock(state, 'accountLock', async () => {
      const mutating = state.inFlight || state.manualOrderInFlight;
      const account = await this.hydrateUserStateLocked(userId, state, { reconcile: !mutating });
      return this.buildStatus(state, account, { reconcile: !mutating });
    });
  }

  async placeSleeveOrder(userId: string, rawInput: SleevePaperOrderInput): Promise<DualSleeveOrderResult> {
    const input = sleevePaperOrderSchema.parse(rawInput);
    const normalizedSymbol = normalizeSymbol(input.symbol, input.market);
    const state = this.getOrCreateState(userId);

    return this.withLock(state, 'mutationLock', async () => {
      state.manualOrderInFlight = true;
      try {
        await this.withLock(state, 'accountLock', () => this.hydrateUserStateLocked(userId, state));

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
        const defaultBands = input.sleeve === 'long_term' ? LONG_TERM_RISK_BANDS : SHORT_TERM_RISK_BANDS;
        const stopLossPct = input.side === 'buy' ? (input.stopLossPct ?? defaultBands.stopLossPct) : undefined;
        const takeProfitPct = input.side === 'buy' ? (input.takeProfitPct ?? defaultBands.takeProfitPct) : undefined;

        return await this.withLock(state, 'accountLock', async () => {
          let orderQuantity = quantity;
          if (input.side === 'sell') {
            const holding = state.holdings[input.sleeve].get(key);
            if (!holding || holding.quantity <= 1e-9 || quantity > holding.quantity + 1e-9) {
              throw new RangeError(`Insufficient ${input.sleeve} sleeve position for ${normalizedSymbol}`);
            }
            orderQuantity = Math.min(quantity, holding.quantity);
          }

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
        });
      } finally {
        state.manualOrderInFlight = false;
      }
    });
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
      try {
        return await this.withLock(state, 'mutationLock', async () => {
          let nextScope: DualSleeveCycleScope | null = scope;
          let latestStatus: DualSleeveStatus | null = null;
          await this.withLock(state, 'accountLock', () => this.hydrateUserStateLocked(userId, state));
          while (nextScope) {
            const currentScope: DualSleeveCycleScope = nextScope;
            state.inFlightScope = currentScope;
            latestStatus = await this.executeSingleCycle(userId, state, currentScope);
            nextScope = state.pendingScope;
            state.pendingScope = null;
          }
          return latestStatus!;
        });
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

    let account = await this.withLock(state, 'accountLock', async () => {
      if (marks.length > 0) {
        await this.deps.trader.markToMarket(userId, marks);
      }
      const summary = await this.deps.trader.summary(userId);
      this.reconcileWithAccount(state, summary);
      return summary;
    });

    // 3. Process exits first across ALL held positions in both sleeves (frees cash and enforces SL/TP)
    await this.processLongTermExits(userId, state, barsByKey, warnings);
    await this.processShortTermExits(userId, state, barsByKey, warnings);

    // 4. Refresh account after exits, then process entries / macro allocations by scope
    if (scope === 'both' || scope === 'long_term') {
      account = await this.withLock(state, 'accountLock', async () => {
        const summary = await this.deps.trader.summary(userId);
        this.reconcileWithAccount(state, summary);
        return summary;
      });
      await this.processLongTermEntries(userId, state, account, macroRegime, batch, barsByKey, scoreByKey, warnings);
    }

    if (scope === 'both' || scope === 'short_term') {
      account = await this.withLock(state, 'accountLock', async () => {
        const summary = await this.deps.trader.summary(userId);
        this.reconcileWithAccount(state, summary);
        return summary;
      });
      await this.processShortTermEntries(userId, state, account, batch, barsByKey, scoreByKey, warnings);
    }

    return this.withLock(state, 'accountLock', async () => {
      state.lastRunAt = this.deps.now().toISOString();
      state.runCount += 1;
      state.warnings = warnings;

      await this.persistUserState(userId, state);
      const finalAccount = await this.deps.trader.summary(userId);
      return this.buildStatus(state, finalAccount);
    });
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
      if (holding.openedBarTimestamp !== undefined && latestBar.timestamp < holding.openedBarTimestamp) {
        continue;
      }

      // Check SL/TP first (with same-day close-only whipsaw protection)
      const slTp = checkBarStopTarget(holding, latestBar);
      if (slTp) {
        await this.executeSleeveSell(userId, state, 'long_term', holding, holding.quantity, slTp.price, slTp.reason, slTp.label, latestBar.timestamp, warnings);
        continue;
      }

      // Defensive cash/gold hedge anchors are managed by macro allocation weights;
      // all other long-term equities & trend commodities exit if trend breaks below both EMA20 and EMA120
      if (!isDefensiveAnchorSymbol(holding.symbol)) {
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
    const nowMs = this.deps.now().getTime();

    // Defensive sleeve targets: SGOV.US and GC=F
    const sgovItem = DISCOVERY_POOL.find(i => i.symbol === 'SGOV.US')!;
    const goldItem = DISCOVERY_POOL.find(i => i.symbol === 'GC=F')!;
    const defensiveTargets: { item: DiscoveryInstrument; weightPct: number; requireTrend: boolean }[] = [
      { item: sgovItem, weightPct: macroRegime.sgovWeightPct, requireTrend: false },
      { item: goldItem, weightPct: macroRegime.goldWeightPct, requireTrend: macroRegime.regime === 'expansion' },
    ];
    const defensiveTargetUsdByKey = new Map<string, number>(
      defensiveTargets.map(target => [
        instrumentKey(target.item.symbol, target.item.market),
        longTermBudgetUsd * (target.weightPct / 100),
      ]),
    );

    // Pre-rank core candidates so overweight rebalancing and entries share the same target weights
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

    // Prioritize US equities & commodities over HK/crypto, then rank by scanner score descending
    const isPrimaryClass = (ac: AssetClass) => ac === 'us_equity' || ac === 'commodity' || ac === 'bond_cash';
    coreCandidates.sort((a, b) => {
      const aPrimary = isPrimaryClass(a.item.assetClass) ? 0 : 1;
      const bPrimary = isPrimaryClass(b.item.assetClass) ? 0 : 1;
      if (aPrimary !== bPrimary) return aPrimary - bPrimary;
      return b.score - a.score;
    });

    const selectedCandidates = coreCandidates.slice(0, MAX_LONG_TERM_CORE_CANDIDATES);
    const singleCoreCapUsd = longTermBudgetUsd * LONG_TERM_SINGLE_CORE_CAP_PCT;
    const nonUsCapUsd = longTermBudgetUsd * 0.15;
    const perSymbolTargetUsd = selectedCandidates.length > 0
      ? Math.min(coreBudgetUsd / selectedCandidates.length, singleCoreCapUsd)
      : singleCoreCapUsd;

    let nonUsTargetAllocated = 0;
    const selectedCoreTargetByKey = new Map<string, number>();
    for (const candidate of selectedCandidates) {
      const norm = normalizeSymbol(candidate.item.symbol, candidate.item.market);
      const key = instrumentKey(norm, candidate.item.market);
      const primary = isPrimaryClass(candidate.item.assetClass);
      const effectiveTargetUsd = primary
        ? perSymbolTargetUsd
        : Math.min(perSymbolTargetUsd, Math.max(0, nonUsCapUsd - nonUsTargetAllocated));
      selectedCoreTargetByKey.set(key, effectiveTargetUsd);
      if (!primary) nonUsTargetAllocated += effectiveTargetUsd;
    }

    // Trim overweight long-term holdings (single-position cap & sleeve budget cap) BEFORE buying,
    // so excess capital is released back to defensive targets and the short_term sleeve.
    const trimmedAny = await this.rebalanceOverweightLongTerm(
      userId,
      state,
      longTermBudgetUsd,
      coreBudgetUsd,
      singleCoreCapUsd,
      macroRegime,
      defensiveTargets,
      defensiveTargetUsdByKey,
      selectedCoreTargetByKey,
      barsByKey,
      nowMs,
      warnings,
    );

    let currentAllocated = this.computeSleeveAllocatedUsd(state, 'long_term');
    const latestAccount = trimmedAny ? await this.deps.trader.summary(userId) : account;
    let availableCash = latestAccount.cash * CASH_BUFFER_FACTOR;

    for (const target of defensiveTargets) {
      const key = instrumentKey(target.item.symbol, target.item.market);
      const bars = barsByKey.get(key);
      if (!bars || bars.length === 0) continue;
      const latestBar = bars[bars.length - 1];
      const targetUsd = defensiveTargetUsdByKey.get(key) ?? 0;
      const existing = state.holdings.long_term.get(key);
      const currentValue = existing ? existing.quantity * latestBar.close : 0;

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

    if (selectedCandidates.length === 0) return;

    let nonUsAllocated = 0;
    for (const pos of state.holdings.long_term.values()) {
      const ac = classifyAssetClass(pos.symbol, pos.market);
      if (!isPrimaryClass(ac)) nonUsAllocated += pos.quantity * pos.markPrice;
    }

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

  private resolveLongTermMark(
    holding: InternalPositionMeta,
    barsByKey: ReadonlyMap<string, Candlestick[]>,
    nowMs: number,
  ): { price: number; timestamp: number } | null {
    const key = instrumentKey(holding.symbol, holding.market);
    const latestBar = barsByKey.get(key)?.at(-1);
    const price = latestBar && Number.isFinite(latestBar.close) && latestBar.close > 0
      ? latestBar.close
      : holding.markPrice;
    if (!Number.isFinite(price) || price <= 0) return null;
    const timestamp = latestBar?.timestamp ?? Math.floor(nowMs / 1000);
    return { price, timestamp };
  }

  private async trimLongTermHolding(
    userId: string,
    state: UserSleeveState,
    holding: InternalPositionMeta,
    price: number,
    trimUsd: number,
    keepFloorUsd: number,
    reason: string,
    timestamp: number,
    warnings: string[],
  ): Promise<boolean> {
    if (holding.quantity <= 1e-9 || trimUsd < MIN_ORDER_NOTIONAL_USD) return false;
    const currentValue = holding.quantity * price;
    const maxSafeTrimUsd = keepFloorUsd > 0 ? Math.max(0, currentValue - keepFloorUsd) : currentValue;
    const boundedTrimUsd = Math.min(trimUsd, maxSafeTrimUsd);
    if (boundedTrimUsd < MIN_ORDER_NOTIONAL_USD) return false;

    const trimQty = Math.min(holding.quantity, roundQty(boundedTrimUsd / price));
    if (trimQty <= 0 || trimQty * price < MIN_ORDER_NOTIONAL_USD) return false;

    return this.executeSleeveSell(
      userId,
      state,
      'long_term',
      holding,
      trimQty,
      price,
      'signal',
      reason,
      timestamp,
      warnings,
    );
  }

  private async rebalanceOverweightLongTerm(
    userId: string,
    state: UserSleeveState,
    longTermBudgetUsd: number,
    coreBudgetUsd: number,
    singleCoreCapUsd: number,
    macroRegime: MacroRegimeSnapshot,
    defensiveTargets: ReadonlyArray<{ item: DiscoveryInstrument; weightPct: number }>,
    defensiveTargetUsdByKey: ReadonlyMap<string, number>,
    selectedCoreTargetByKey: ReadonlyMap<string, number>,
    barsByKey: ReadonlyMap<string, Candlestick[]>,
    nowMs: number,
    warnings: string[],
  ): Promise<boolean> {
    let trimmedAny = false;

    // 1. Trim defensive anchors when significantly overweight (>1.35x macro target)
    for (const target of defensiveTargets) {
      const key = instrumentKey(target.item.symbol, target.item.market);
      const holding = state.holdings.long_term.get(key);
      if (!holding || holding.quantity <= 1e-9) continue;
      const mark = this.resolveLongTermMark(holding, barsByKey, nowMs);
      if (!mark) continue;
      const targetUsd = defensiveTargetUsdByKey.get(key) ?? 0;
      const currentValue = holding.quantity * mark.price;
      if (currentValue > targetUsd * 1.35 && currentValue - targetUsd >= MIN_ORDER_NOTIONAL_USD) {
        const sold = await this.trimLongTermHolding(
          userId,
          state,
          holding,
          mark.price,
          currentValue - targetUsd,
          targetUsd > 0 ? MIN_ORDER_NOTIONAL_USD : 0,
          `宏观状态(${macroRegime.label})调降防御仓位至 ${target.weightPct}%`,
          mark.timestamp,
          warnings,
        );
        if (sold) trimmedAny = true;
      }
    }

    // 2. Enforce per-position concentration cap (30% of long_term budget, with 10% hysteresis buffer)
    for (const holding of [...state.holdings.long_term.values()]) {
      if (!holding || holding.quantity <= 1e-9 || isDefensiveAnchorSymbol(holding.symbol)) continue;
      const mark = this.resolveLongTermMark(holding, barsByKey, nowMs);
      if (!mark) continue;
      const currentValue = holding.quantity * mark.price;
      if (currentValue > singleCoreCapUsd * LONG_TERM_SINGLE_CAP_TRIM_BUFFER) {
        const sold = await this.trimLongTermHolding(
          userId,
          state,
          holding,
          mark.price,
          currentValue - singleCoreCapUsd,
          MIN_ORDER_NOTIONAL_USD,
          `长线单仓超限减仓 (超过长期预算 ${Math.round(LONG_TERM_SINGLE_CORE_CAP_PCT * 100)}% 上限)`,
          mark.timestamp,
          warnings,
        );
        if (sold) trimmedAny = true;
      }
    }

    // 3. Enforce sleeve-level budget cap (60% of total equity, with 5% hysteresis buffer)
    let currentAllocated = this.computeSleeveAllocatedUsd(state, 'long_term');
    if (currentAllocated <= longTermBudgetUsd * LONG_TERM_SLEEVE_TRIM_BUFFER) {
      return trimmedAny;
    }

    const heldCoreCount = [...state.holdings.long_term.values()]
      .filter(h => h.quantity > 1e-9 && !isDefensiveAnchorSymbol(h.symbol))
      .length;
    const fallbackCoreTargetUsd = heldCoreCount > 0
      ? Math.min(coreBudgetUsd / heldCoreCount, singleCoreCapUsd)
      : 0;

    const overweightEntries: Array<{
      holding: InternalPositionMeta;
      price: number;
      timestamp: number;
      overweightUsd: number;
      isDefensive: boolean;
      targetUsd: number;
    }> = [];

    for (const [key, holding] of state.holdings.long_term.entries()) {
      if (!holding || holding.quantity <= 1e-9) continue;
      const mark = this.resolveLongTermMark(holding, barsByKey, nowMs);
      if (!mark) continue;
      const currentValue = holding.quantity * mark.price;
      const isDefensive = isDefensiveAnchorSymbol(holding.symbol);
      const targetUsd = isDefensive
        ? (defensiveTargetUsdByKey.get(key) ?? currentValue)
        : (selectedCoreTargetByKey.get(key) ?? fallbackCoreTargetUsd);
      const overweightUsd = currentValue - targetUsd;
      if (overweightUsd >= MIN_ORDER_NOTIONAL_USD) {
        overweightEntries.push({
          holding,
          price: mark.price,
          timestamp: mark.timestamp,
          overweightUsd,
          isDefensive,
          targetUsd,
        });
      }
    }

    // Trim core equities above target first, then any remaining defensive excess
    overweightEntries.sort((a, b) => {
      if (a.isDefensive !== b.isDefensive) return a.isDefensive ? 1 : -1;
      return b.overweightUsd - a.overweightUsd;
    });

    for (const entry of overweightEntries) {
      const remainingExcess = currentAllocated - longTermBudgetUsd;
      if (remainingExcess < MIN_ORDER_NOTIONAL_USD) break;
      const sold = await this.trimLongTermHolding(
        userId,
        state,
        entry.holding,
        entry.price,
        Math.min(entry.overweightUsd, remainingExcess),
        entry.targetUsd > 0 ? MIN_ORDER_NOTIONAL_USD : 0,
        `长线预算超配减仓 (目标总仓位 ${LONG_TERM_BUDGET_PCT}%)`,
        entry.timestamp,
        warnings,
      );
      if (sold) {
        trimmedAny = true;
        currentAllocated = this.computeSleeveAllocatedUsd(state, 'long_term');
      }
    }

    // Proportional backstop if sleeve still exceeds budget + buffer (e.g. heavy manual overweight across few symbols)
    if (currentAllocated > longTermBudgetUsd * LONG_TERM_SLEEVE_TRIM_BUFFER) {
      const remainingExcess = currentAllocated - longTermBudgetUsd;
      const ratio = currentAllocated > 0 ? Math.min(1, remainingExcess / currentAllocated) : 0;
      const holdingsBySize = [...state.holdings.long_term.values()]
        .filter(h => h.quantity > 1e-9)
        .map(holding => {
          const mark = this.resolveLongTermMark(holding, barsByKey, nowMs);
          return mark ? { holding, ...mark, value: holding.quantity * mark.price } : null;
        })
        .filter((x): x is { holding: InternalPositionMeta; price: number; timestamp: number; value: number } => x !== null)
        .sort((a, b) => b.value - a.value);

      for (const item of holdingsBySize) {
        const stillExcess = currentAllocated - longTermBudgetUsd;
        if (stillExcess < MIN_ORDER_NOTIONAL_USD) break;
        const sold = await this.trimLongTermHolding(
          userId,
          state,
          item.holding,
          item.price,
          Math.min(item.value * ratio, stillExcess),
          MIN_ORDER_NOTIONAL_USD,
          `长线预算超配减仓 (目标总仓位 ${LONG_TERM_BUDGET_PCT}%)`,
          item.timestamp,
          warnings,
        );
        if (sold) {
          trimmedAny = true;
          currentAllocated = this.computeSleeveAllocatedUsd(state, 'long_term');
        }
      }
    }

    return trimmedAny;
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
      if (holding.openedBarTimestamp !== undefined && latestBar.timestamp < holding.openedBarTimestamp) {
        continue;
      }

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
      return await this.withLock(state, 'accountLock', async () => {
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
      });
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
      return await this.withLock(state, 'accountLock', async () => {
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
      });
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
