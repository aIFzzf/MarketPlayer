/**
 * Supported market types
 */
export type Market = 'us' | 'hk' | 'a' | 'btc' | 'macro';

/**
 * Core trading markets (excluding macro)
 */
export type TradingMarket = 'us' | 'hk' | 'a' | 'btc';

/** Analysis-only markets must never widen the order-placement market type. */
export const CHART_MARKETS = ['us', 'hk', 'a', 'btc', 'index', 'commodity', 'jp', 'eu', 'kr', 'crypto', 'macro', 'fx'] as const;
export type ChartMarket = typeof CHART_MARKETS[number];

/** Geographic/asset grouping is independent of the provider's index market. */
export type BenchmarkGroup = 'us' | 'hk' | 'a' | 'jp' | 'eu' | 'kr' | 'crypto' | 'commodity' | 'macro';
