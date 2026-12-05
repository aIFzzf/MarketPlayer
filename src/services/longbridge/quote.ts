import type { QuoteContext, PushQuote, SecurityQuote } from 'longport';
import { config } from '../../config';
import { logger } from '../../utils/logger';
import { marketFromSymbol } from '../market-data/symbol';
import { Candlestick, CalculatedIndexes, Quote, QuoteListener, SecurityInfo, Timeframe, UnsubscribeQuotes } from '../market-data/types';

let contextPromise: Promise<QuoteContext> | undefined;
const listeners = new Set<{ symbols: Set<string>; callback: QuoteListener }>();
let subscriptionQueue: Promise<unknown> = Promise.resolve();

export function hasLongbridgeCredentials(): boolean {
  return Boolean(config.LONGPORT_APP_KEY && config.LONGPORT_APP_SECRET && config.LONGPORT_ACCESS_TOKEN);
}

/** Lazy initialization keeps the native SDK optional for offline/cold starts. */
export async function getLongbridgeQuoteContext(): Promise<QuoteContext | null> {
  if (config.COLD_START_MODE || !hasLongbridgeCredentials()) return null;
  if (!contextPromise) {
    contextPromise = (async () => {
      const { Config, QuoteContext } = await import('longport');
      const context = await QuoteContext.new(Config.fromEnv());
      context.setOnQuote((error, event) => {
        if (error) {
          logger.warn('Longbridge quote push failed', error);
          return;
        }
        const update = normalizeQuote(event.symbol, event.data);
        for (const listener of listeners) {
          if (!listener.symbols.has(event.symbol)) continue;
          try { listener.callback(update); } catch (err) {
            logger.error('Longbridge quote listener failed', err);
          }
        }
      });
      return context;
    })().catch(error => {
      contextPromise = undefined;
      throw error;
    });
  }
  return contextPromise;
}

function normalizeQuote(symbol: string, data: SecurityQuote | PushQuote): Quote {
  return {
    symbol,
    market: marketFromSymbol(symbol),
    price: data.lastDone.toNumber(),
    timestamp: Math.floor(data.timestamp.getTime() / 1000),
    prevClose: 'prevClose' in data ? data.prevClose.toNumber() : undefined,
    open: data.open.toNumber(), high: data.high.toNumber(), low: data.low.toNumber(),
    volume: data.volume, turnover: data.turnover.toNumber(),
  };
}

export async function quote(symbols: string[]): Promise<Quote[]> {
  if (symbols.length === 0) return [];
  const context = await getLongbridgeQuoteContext();
  if (!context) return [];
  return (await context.quote(symbols)).map(data => normalizeQuote(data.symbol, data));
}

export async function candlesticks(symbol: string, timeframe: Timeframe, count = 300): Promise<Candlestick[]> {
  if (!['1d', '1w', '1m'].includes(timeframe)) throw new Error(`Unsupported timeframe: ${timeframe}`);
  if (!Number.isInteger(count) || count < 1 || count > 1000) throw new RangeError('Candlestick count must be 1..1000');
  const context = await getLongbridgeQuoteContext();
  if (!context) return [];
  const sdk = await import('longport');
  const periods = { '1d': sdk.Period.Day, '1w': sdk.Period.Week, '1m': sdk.Period.Month };
  const bars = await context.candlesticks(symbol, periods[timeframe], count, sdk.AdjustType.ForwardAdjust, sdk.TradeSessions.Intraday);
  return bars.map(bar => ({
    timestamp: Math.floor(bar.timestamp.getTime() / 1000),
    open: bar.open.toNumber(), high: bar.high.toNumber(), low: bar.low.toNumber(), close: bar.close.toNumber(),
    volume: bar.volume, turnover: bar.turnover.toNumber(),
  })).sort((a, b) => a.timestamp - b.timestamp);
}

export async function staticInfo(symbols: string[]): Promise<SecurityInfo[]> {
  if (symbols.length === 0) return [];
  const context = await getLongbridgeQuoteContext();
  if (!context) return [];
  return (await context.staticInfo(symbols)).map(info => ({
    symbol: info.symbol, currency: info.currency, lotSize: info.lotSize,
    totalShares: info.totalShares, circulatingShares: info.circulatingShares,
  }));
}

export async function calcIndexes(symbols: string[]): Promise<CalculatedIndexes[]> {
  if (symbols.length === 0) return [];
  const context = await getLongbridgeQuoteContext();
  if (!context) return [];
  const sdk = await import('longport');
  return (await context.calcIndexes(symbols, [sdk.CalcIndex.TurnoverRate])).map(index => ({
    symbol: index.symbol, turnoverRate: index.turnoverRate == null ? undefined : index.turnoverRate.toNumber() / 100,
  }));
}

function serializeSubscription<T>(operation: () => Promise<T>): Promise<T> {
  const result = subscriptionQueue.then(operation);
  subscriptionQueue = result.catch(() => undefined);
  return result;
}

/** Multiplex callbacks; overlapping consumers share the SDK subscription. */
export async function subscribeQuotes(symbols: string[], callback: QuoteListener): Promise<UnsubscribeQuotes> {
  if (symbols.length === 0) return async () => {};
  const context = await getLongbridgeQuoteContext();
  if (!context) return async () => {};
  const sdk = await import('longport');
  const listener = { symbols: new Set(symbols), callback };
  await serializeSubscription(async () => {
    const active = new Set([...listeners].flatMap(item => [...item.symbols]));
    const added = [...listener.symbols].filter(symbol => !active.has(symbol));
    listeners.add(listener);
    try {
      if (added.length) await context.subscribe(added, [sdk.SubType.Quote]);
    } catch (error) {
      listeners.delete(listener);
      if (added.length) await context.unsubscribe(added, [sdk.SubType.Quote]).catch(() => undefined);
      throw error;
    }
  });
  return () => serializeSubscription(async () => {
    if (!listeners.delete(listener)) return;
    const active = new Set([...listeners].flatMap(item => [...item.symbols]));
    const removed = [...listener.symbols].filter(symbol => !active.has(symbol));
    try {
      if (removed.length) await context.unsubscribe(removed, [sdk.SubType.Quote]);
    } catch (error) {
      listeners.add(listener);
      throw error;
    }
  });
}
