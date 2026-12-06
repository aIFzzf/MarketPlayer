import { BenchmarkGroup, ChartMarket } from '../../types/market';

export type { ChartMarket } from '../../types/market';

export type Timeframe = '1d' | '1w' | '1m';

/** Bars are chronological; timestamps are Unix seconds. Turnover rate is a fraction (0..1). */
export interface Candlestick {
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  turnover?: number;
  turnoverRate?: number;
}

export interface Quote {
  symbol: string;
  market: ChartMarket;
  price: number;
  timestamp: number;
  prevClose?: number;
  open: number;
  high: number;
  low: number;
  volume: number;
  turnover?: number;
}

export interface SecurityInfo {
  symbol: string;
  currency: string;
  lotSize: number;
  totalShares: number;
  circulatingShares: number;
}

export interface CalculatedIndexes {
  symbol: string;
  turnoverRate?: number; // Fraction, converted from the SDK's percentage
}

export type QuoteListener = (quote: Quote) => void;
export type UnsubscribeQuotes = () => Promise<void>;

export interface BenchmarkSnapshot {
  id: string;
  name: string;
  symbol: string;
  market: ChartMarket;
  group: BenchmarkGroup;
  marketLabel: string;
  quote: Quote | null;
  changePct: number | null;
}
