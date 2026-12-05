/**
 * Supported market types
 */
export type Market = 'us' | 'hk' | 'a' | 'btc' | 'macro';

/**
 * Core trading markets (excluding macro)
 */
export type TradingMarket = 'us' | 'hk' | 'a' | 'btc';

/** Analysis-only markets must never widen the order-placement market type. */
export type ChartMarket = TradingMarket | 'index' | 'commodity';
