import type { QuoteContext, PushQuote, SecurityQuote } from 'longport';
import { config } from '../../config';
import { getActiveLongbridgeAccount } from '../../db/queries';
import { buildLongbridgeSdkConfigParams, decryptLongbridgeCredentials, LongbridgeCredentials } from './connection';
import { logger } from '../../utils/logger';
import { marketFromSymbol } from '../market-data/symbol';
import { Candlestick, CalculatedIndexes, Quote, QuoteListener, SecurityInfo, Timeframe, UnsubscribeQuotes } from '../market-data/types';

let contextSource: string | undefined;
let generation = 0;
let contextPromise: Promise<QuoteContext> | undefined;
const listeners = new Set<{ symbols: Set<string>; callback: QuoteListener }>();
let subscriptionQueue: Promise<unknown> = Promise.resolve();

export function hasLongbridgeCredentials(): boolean {
  return Boolean(config.LONGPORT_APP_KEY && config.LONGPORT_APP_SECRET && config.LONGPORT_ACCESS_TOKEN);
}

/** Lazy initialization keeps the native SDK optional for offline/cold starts. */
export async function getLongbridgeQuoteContext(): Promise<QuoteContext | null> {
  if (config.COLD_START_MODE) return null;
  let account = !config.LONGPORT_ACCESS_TOKEN ? await getActiveLongbridgeAccount() : null;
  let credentials: LongbridgeCredentials | null = null;
  const excluded: string[] = [];
  while (account) {
    const stored = decryptLongbridgeCredentials(account);
    if (!('authType' in stored)) { credentials = stored; break; }
    // Shared SDK market data must keep working when the latest login used OAuth.
    if (excluded.includes(account.id)) { account = null; break; }
    excluded.push(account.id);
    account = await getActiveLongbridgeAccount(excluded);
  }
  const source = credentials ? `${account!.id}:${account!.encryptedCredentials}` : 'env';
  if (!credentials && !hasLongbridgeCredentials()) {
    await resetLongbridgeQuoteContext();
    return null;
  }
  if (contextPromise && contextSource !== source) await resetLongbridgeQuoteContext();
  if (!contextPromise) {
    contextSource = source;
    const currentGeneration = generation;
    contextPromise = (async () => {
      const { Config, QuoteContext } = await import('longport');
      const context = await QuoteContext.new(credentials ? new Config(buildLongbridgeSdkConfigParams(credentials)) : Config.fromEnv());
      context.setOnQuote((error, event) => {
        if (currentGeneration !== generation) return;
        if (error) {
          logger.warn('Longbridge quote push failed');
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
      const symbols = [...new Set([...listeners].flatMap(item => [...item.symbols]))];
      if (symbols.length) {
        const { SubType } = await import('longport');
        await context.subscribe(symbols, [SubType.Quote]);
      }
      return context;
    })().catch(() => {
      if (currentGeneration === generation) contextPromise = undefined;
      throw new Error('Longbridge quotes unavailable');
    });
  }
  return contextPromise;
}

/** Detach the old credential's subscriptions; listeners resume on the next quote context. */
export async function resetLongbridgeQuoteContext(resumeListeners = false): Promise<void> {
  const previous = contextPromise;
  contextPromise = undefined;
  contextSource = undefined;
  generation++;
  try {
    if (!previous) return;
    const context = await previous;
    const symbols = [...new Set([...listeners].flatMap(item => [...item.symbols]))];
    if (symbols.length) {
      const { SubType } = await import('longport');
      await context.unsubscribe(symbols, [SubType.Quote]);
    }
  } catch { /* A failed context must remain invalidated. */ }
  finally {
    if (resumeListeners && listeners.size) {
      await getLongbridgeQuoteContext().catch(() => logger.warn('Longbridge quote reconnection deferred'));
    }
  }
}

/** A temporary quote connection values a login probe before its secrets are saved. */
export async function quoteWithLongbridgeCredentials(
  credentials: Pick<LongbridgeCredentials, 'appKey' | 'appSecret' | 'accessToken'>
    & Partial<Pick<LongbridgeCredentials, 'apiMode' | 'httpUrl' | 'quoteWsUrl' | 'tradeWsUrl' | 'enableOvernight'>>,
  symbols: string[],
): Promise<Quote[]> {
  const { Config, QuoteContext } = await import('longport');
  const context = await QuoteContext.new(new Config(buildLongbridgeSdkConfigParams(credentials)));
  return (await context.quote(symbols)).map(data => normalizeQuote(data.symbol, data));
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

export async function candlesticks(symbol: string, timeframe: Timeframe, count = 600): Promise<Candlestick[]> {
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
    symbol: info.symbol,
    ...(info.nameCn ? { nameCn: info.nameCn } : {}),
    ...(info.nameEn ? { nameEn: info.nameEn } : {}),
    currency: info.currency, lotSize: info.lotSize,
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
      if (removed.length) await (await getLongbridgeQuoteContext())?.unsubscribe(removed, [sdk.SubType.Quote]);
    } catch (error) {
      listeners.add(listener);
      throw error;
    }
  });
}
