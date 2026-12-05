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
  unrealizedPnl?: number;
  /** Positive percentage points lost today, when the provider supplies daily P&L. */
  dailyLossPct?: number;
}

