import { TradingMarket } from '../types/market';
export interface Position {
  symbol: string;
  market: TradingMarket;
  quantity: number;
  marketValue: number;      // 当前市值
  positionPct: number;      // 占总资产百分比
  costPrice?: number;
  currentPrice?: number;
  unrealizedPnl?: number;
  currency?: string;        // Prices and marketValue use this currency
}

export interface AccountSnapshot {
  broker: string;
  totalAssets: number;
  availableCash: number;
  positions: Position[];
  totalPositionPct: number;
  fetchedAt: Date;
  source: 'live' | 'cache';
  currency?: string;        // Account totals use this currency
  /** Only IDs explicitly confirmed by the broker as already deducted from this snapshot's available balances. */
  reflectedBrokerOrderIds?: string[];
  /** Native currency/coin units; these rows are already included in account totals. */
  cashByCurrency?: { currency: string; availableCash: number; totalCash?: number }[];
  unrealizedPnl?: number;
  /** Positive percentage points lost today, when the provider supplies daily P&L. */
  dailyLossPct?: number;
  /** Signed cumulative external cash flow since Shanghai midnight, in account currency. */
  dailyNetCashFlow?: number;
}

