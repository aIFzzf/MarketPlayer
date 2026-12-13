import { redisClient } from '../../db/redis';
import { TradingMarket } from '../../types/market';
import * as longbridge from '../longbridge/quote';
import * as publicFallback from './public-fallback';
import { logger } from '../../utils/logger';
import { normalizeSymbol } from './symbol';
import { BENCHMARKS, MARKET_LABELS } from './benchmarks';
import { BenchmarkSnapshot, Candlestick, ChartMarket, Quote, QuoteListener, SecurityInfo, Timeframe, UnsubscribeQuotes } from './types';

export * from './types';
export { normalizeSymbol } from './symbol';
export { BENCHMARKS, MARKET_LABELS, getMarketClassification } from './benchmarks';

const BAR_TTL: Record<Timeframe, number> = { '1d': 60, '1w': 300, '1m': 900 };
const QUOTE_TTL = 5;

const isEquity = (market: ChartMarket): boolean => ['us', 'hk', 'a'].includes(market);

async function tryLongbridge<T>(load: () => Promise<T>): Promise<T | null> {
  try { return await load(); } catch (error) {
    logger.warn(`Longbridge market data unavailable; using public fallback: ${error instanceof Error ? error.message : 'Request failed'}`);
    return null;
  }
}

async function cached<T>(key: string, ttl: number, load: () => Promise<T>, shouldCache: (value: T) => boolean): Promise<T> {
  try {
    const value = await redisClient.get(key);
    if (value) return JSON.parse(value) as T;
  } catch { /* Cache failures must not prevent a live read. */ }
  const value = await load();
  if (shouldCache(value)) {
    try { await redisClient.setEx(key, ttl, JSON.stringify(value)); } catch { /* Optional cache. */ }
  }
  return value;
}

export async function getCandlesticks(symbol: string, market: ChartMarket, timeframe: Timeframe): Promise<Candlestick[]> {
  if (!Object.hasOwn(BAR_TTL, timeframe)) throw new Error(`Unsupported timeframe: ${timeframe}`);
  const normalized = normalizeSymbol(symbol, market);
  return cached(`market-data:bars:${market}:${normalized}:${timeframe}`, BAR_TTL[timeframe],
    async () => {
      const bars = isEquity(market) ? await tryLongbridge(() => longbridge.candlesticks(normalized, timeframe)) : null;
      return bars?.length ? bars : publicFallback.candlesticks(normalized, market, timeframe);
    }, bars => bars.length > 0);
}

export async function getQuote(symbol: string, market: ChartMarket): Promise<Quote | null> {
  const normalized = normalizeSymbol(symbol, market);
  return cached(`market-data:quote:${market}:${normalized}`, QUOTE_TTL,
    async () => {
      const quotes = isEquity(market) ? await tryLongbridge(() => longbridge.quote([normalized])) : null;
      return quotes?.[0] ?? publicFallback.quote(normalized, market);
    }, value => value !== null);
}

export async function getLatestPrice(symbol: string, market: ChartMarket): Promise<number | null> {
  return (await getQuote(symbol, market))?.price ?? null;
}

export async function getSecurityInfo(symbol: string, market: ChartMarket): Promise<SecurityInfo | null> {
  const normalized = normalizeSymbol(symbol, market);
  if (!isEquity(market)) return null;
  return cached(`market-data:info:${market}:${normalized}`, 86400,
    async () => (await longbridge.staticInfo([normalized]))[0] ?? null, value => value !== null);
}

export async function subscribeQuotes(symbols: string[], market: TradingMarket, callback: QuoteListener): Promise<UnsubscribeQuotes> {
  const normalized = [...new Set(symbols.map(symbol => normalizeSymbol(symbol, market)))];
  if (!isEquity(market)) return async () => {};
  return longbridge.subscribeQuotes(normalized, update => {
    // Redis writes run independently so slow/unavailable Redis cannot delay quote delivery.
    void (async () => {
      try {
        await redisClient.setEx(`market-data:quote:${market}:${update.symbol}`, QUOTE_TTL, JSON.stringify(update));
      } catch { /* Optional cache. */ }
    })();
    callback(update);
  });
}

/** Each member reads its own quote cache; a failed member never hides the others. */
export async function getBenchmarks(): Promise<BenchmarkSnapshot[]> {
  const benchmarks = BENCHMARKS;
  const results = await Promise.allSettled(benchmarks.map(item => getQuote(item.symbol, item.market)));
  const snapshots = benchmarks.map((item, i) => {
    const result = results[i];
    const quote = result.status === 'fulfilled' ? result.value : null;
    return { ...item, marketLabel: MARKET_LABELS[item.group], quote,
      changePct: quote?.prevClose && quote.prevClose > 0 ? (quote.price / quote.prevClose - 1) * 100 : null };
  });
  const long = snapshots.find(item => item.symbol === '^TNX')?.quote;
  const short = snapshots.find(item => item.symbol === '^IRX')?.quote;
  // Yahoo publishes these yields in percent. Their difference times 100 is basis points.
  // IRX (13 weeks) is the short-end proxy; missing legs must never become zero yields.
  return snapshots.map(item => item.symbol === '^TNX' ? { ...item, rateSpread: {
    label: '10Y-3M 美债利差', longSymbol: '^TNX', shortSymbol: '^IRX', unit: 'bp' as const,
    value: long && short && Number.isFinite(long.price) && Number.isFinite(short.price)
      ? (long.price - short.price) * 100 : null,
  } } : item);
}
