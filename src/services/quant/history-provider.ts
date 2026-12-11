import { mkdir, readFile, rm, writeFile } from 'fs/promises';
import path from 'path';
import { z } from 'zod';
import { ChartMarket } from '../../types/market';
import { logger } from '../../utils/logger';
import { candlesticks as fetchLongbridgeCandlesticks, hasLongbridgeCredentials } from '../longbridge/quote';
import { normalizeSymbol } from '../market-data/symbol';
import type { Candlestick } from '../market-data/types';
import { validateBars } from './backtest';

const DEFAULT_CACHE_DIR = path.join(process.cwd(), 'data', 'quant-bars-cache');
const DEFAULT_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_DELAY_MS = 150;
const FETCH_TIMEOUT_MS = 8000;

export const candleBarSchema = z.object({
  timestamp: z.number().finite().nonnegative(),
  open: z.number().finite().positive(),
  high: z.number().finite().positive(),
  low: z.number().finite().positive(),
  close: z.number().finite().positive(),
  volume: z.number().finite().nonnegative(),
}).strict();

const cachedEntrySchema = z.object({
  symbol: z.string(),
  market: z.string(),
  provider: z.string(),
  fetchedAt: z.number().finite().nonnegative(),
  bars: z.array(candleBarSchema),
});

type CachedBarsEntry = z.infer<typeof cachedEntrySchema>;

export interface HistoricalBarsOptions {
  minBars?: number;
  cacheDir?: string;
  cacheTtlMs?: number;
  useCache?: boolean;
  maxRetries?: number;
  retryDelayMs?: number;
  fetchLongbridge?: (symbol: string, market: ChartMarket) => Promise<Candlestick[]>;
}

export interface HistoricalBarsResult {
  bars: Candlestick[];
  provider: 'cache' | 'yahoo' | 'stooq' | 'longbridge';
  cachedProvider?: string;
  fallbackReason?: string;
}

class ProviderError extends Error {
  readonly retryable: boolean;

  constructor(message: string, retryable: boolean) {
    super(message);
    this.name = 'ProviderError';
    this.retryable = retryable;
  }
}

const memoryCache = new Map<string, CachedBarsEntry>();

function cacheKey(symbol: string, market: ChartMarket): string {
  return `${market}_${symbol}`.replace(/[^a-zA-Z0-9._-]/g, '_');
}

export async function clearQuantBarsCache(cacheDir = DEFAULT_CACHE_DIR): Promise<void> {
  memoryCache.clear();
  try {
    await rm(cacheDir, { recursive: true, force: true });
  } catch {
    // Ignore cache cleanup errors when directory does not exist.
  }
}

export function clearQuantBarsMemoryCache(): void {
  memoryCache.clear();
}

export function toYahooSymbol(symbol: string, market: ChartMarket): string {
  const normalized = normalizeSymbol(symbol, market);
  if (market === 'us') return normalized.replace(/\.US$/, '').replace(/\./g, '-');
  if (market === 'hk') return `${normalized.slice(0, -3).padStart(4, '0')}.HK`;
  if (market === 'a') return normalized.replace(/\.SH$/, '.SS');
  return normalized;
}

export function toStooqSymbol(symbol: string, market: ChartMarket): string | null {
  const normalized = normalizeSymbol(symbol, market);
  if (market === 'us') return `${normalized.replace(/\.US$/, '').replace(/\./g, '-').toLowerCase()}.us`;
  if (market === 'hk') {
    const code = normalized.replace(/\.HK$/, '').replace(/^0+/, '') || '0';
    return `${code}.hk`;
  }
  if (market === 'commodity') {
    const match = normalized.match(/^([A-Z0-9]+)=F$/);
    return match ? `${match[1].toLowerCase()}.f` : null;
  }
  return null;
}

export function parseYahooChart(payload: unknown): Candlestick[] {
  const data = payload as {
    chart?: {
      error?: unknown;
      result?: Array<{
        timestamp?: number[];
        indicators?: { quote?: Array<Record<string, Array<number | null>>> };
      }>;
    };
  };
  if (data?.chart?.error) throw new ProviderError('Yahoo chart error', false);
  const chart = data?.chart?.result?.[0];
  const values = chart?.indicators?.quote?.[0];
  if (!Array.isArray(chart?.timestamp) || !values) {
    throw new ProviderError('Malformed Yahoo historical quotes', false);
  }
  const bars = new Map<number, Candlestick>();
  chart.timestamp.forEach((timestamp, index) => {
    const parsed = candleBarSchema.safeParse({
      timestamp,
      open: values.open?.[index],
      high: values.high?.[index],
      low: values.low?.[index],
      close: values.close?.[index],
      volume: values.volume?.[index] ?? 0,
    });
    if (parsed.success) bars.set(timestamp, parsed.data);
  });
  return [...bars.values()].sort((a, b) => a.timestamp - b.timestamp);
}

export function parseStooqCsv(csv: string): Candlestick[] {
  const lines = csv.trim().split(/\r?\n/);
  if (lines.length < 2) throw new ProviderError('Empty Stooq CSV response', false);
  const header = lines[0].trim().toLowerCase();
  if (!header.startsWith('date,open,high,low,close')) {
    throw new ProviderError('Malformed Stooq CSV header', false);
  }
  const bars = new Map<number, Candlestick>();
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].trim().split(',');
    if (cols.length < 5) continue;
    const ms = Date.parse(`${cols[0]}T00:00:00Z`);
    if (!Number.isFinite(ms)) continue;
    const timestamp = Math.floor(ms / 1000);
    const parsed = candleBarSchema.safeParse({
      timestamp,
      open: Number(cols[1]),
      high: Number(cols[2]),
      low: Number(cols[3]),
      close: Number(cols[4]),
      volume: cols[5] !== undefined && cols[5] !== '' ? Number(cols[5]) : 0,
    });
    if (parsed.success) bars.set(timestamp, parsed.data);
  }
  return [...bars.values()].sort((a, b) => a.timestamp - b.timestamp);
}

function isRetryableError(error: unknown): boolean {
  if (error instanceof ProviderError) return error.retryable;
  return true;
}

async function withRetry<T>(
  operation: () => Promise<T>,
  maxRetries: number,
  retryDelayMs: number,
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (attempt >= maxRetries || !isRetryableError(error)) break;
      const delay = retryDelayMs * (2 ** attempt);
      if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

async function fetchYahooBars(symbol: string, market: ChartMarket): Promise<Candlestick[]> {
  const yahooSymbol = toYahooSymbol(symbol, market);
  const response = await fetch(
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSymbol)}?interval=1d&range=2y`,
    {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { Accept: 'application/json', 'User-Agent': 'MarketPlayer-PaperRegression/1.0' },
    },
  );
  if (!response.ok) {
    const retryable = response.status === 429 || response.status >= 500;
    throw new ProviderError(`Yahoo HTTP ${response.status}`, retryable);
  }
  return parseYahooChart(await response.json());
}

async function fetchStooqBars(symbol: string, market: ChartMarket): Promise<Candlestick[]> {
  const stooqSymbol = toStooqSymbol(symbol, market);
  if (!stooqSymbol) throw new ProviderError(`Stooq unsupported for ${market}:${symbol}`, false);
  const response = await fetch(
    `https://stooq.com/q/d/l/?s=${encodeURIComponent(stooqSymbol)}&i=d`,
    {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { Accept: 'text/csv,text/plain', 'User-Agent': 'MarketPlayer-PaperRegression/1.0' },
    },
  );
  if (!response.ok) {
    const retryable = response.status === 429 || response.status >= 500;
    throw new ProviderError(`Stooq HTTP ${response.status}`, retryable);
  }
  return parseStooqCsv(await response.text());
}

function validateAndCheckLength(bars: Candlestick[], minBars: number, provider: string): Candlestick[] {
  try {
    validateBars(bars);
  } catch (error) {
    throw new ProviderError(
      `${provider} invalid bars: ${error instanceof Error ? error.message : 'validation failed'}`,
      false,
    );
  }
  if (bars.length < minBars) {
    throw new ProviderError(`${provider} insufficient bars (${bars.length} < ${minBars})`, false);
  }
  return bars;
}

async function readFromCache(
  key: string,
  cacheDir: string,
  ttlMs: number,
  minBars: number,
): Promise<CachedBarsEntry | null> {
  const now = Date.now();
  const inMem = memoryCache.get(key);
  if (inMem && now - inMem.fetchedAt <= ttlMs && inMem.bars.length >= minBars) {
    try {
      validateBars(inMem.bars);
      return inMem;
    } catch {
      memoryCache.delete(key);
    }
  }
  try {
    const raw = await readFile(path.join(cacheDir, `${key}.json`), 'utf8');
    const parsed = cachedEntrySchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return null;
    if (now - parsed.data.fetchedAt > ttlMs || parsed.data.bars.length < minBars) return null;
    validateBars(parsed.data.bars);
    memoryCache.set(key, parsed.data);
    return parsed.data;
  } catch {
    return null;
  }
}

async function writeToCache(
  key: string,
  cacheDir: string,
  entry: CachedBarsEntry,
): Promise<void> {
  memoryCache.set(key, entry);
  try {
    await mkdir(cacheDir, { recursive: true });
    await writeFile(path.join(cacheDir, `${key}.json`), JSON.stringify(entry), 'utf8');
  } catch {
    // Disk cache is best-effort; in-memory cache still protects the current process.
  }
}

/**
 * Fetches daily historical bars with retry, redundant public/broker fallbacks, and local TTL cache.
 */
export async function fetchHistoricalBarsWithFallback(
  symbol: string,
  market: ChartMarket,
  options: HistoricalBarsOptions = {},
): Promise<HistoricalBarsResult> {
  const normalized = normalizeSymbol(symbol, market);
  const minBars = options.minBars ?? 1;
  const cacheDir = options.cacheDir ?? DEFAULT_CACHE_DIR;
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const useCache = options.useCache ?? true;
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const key = cacheKey(normalized, market);

  if (useCache) {
    const cached = await readFromCache(key, cacheDir, cacheTtlMs, minBars);
    if (cached) {
      logger.info('Quant historical bars resolved', {
        provider: 'cache',
        cachedProvider: cached.provider,
        symbol: normalized,
        market,
        barsCount: cached.bars.length,
        fallbackReason: undefined,
      });
      return { bars: cached.bars, provider: 'cache', cachedProvider: cached.provider };
    }
  }

  const reasons: string[] = [];
  const providers: Array<{
    name: 'yahoo' | 'stooq' | 'longbridge';
    enabled: boolean;
    load: () => Promise<Candlestick[]>;
  }> = [
    {
      name: 'yahoo',
      enabled: true,
      load: () => fetchYahooBars(normalized, market),
    },
    {
      name: 'stooq',
      enabled: toStooqSymbol(normalized, market) !== null,
      load: () => fetchStooqBars(normalized, market),
    },
    {
      name: 'longbridge',
      enabled: ['us', 'hk', 'a'].includes(market) && (Boolean(options.fetchLongbridge) || hasLongbridgeCredentials()),
      load: () => options.fetchLongbridge
        ? options.fetchLongbridge(normalized, market)
        : fetchLongbridgeCandlesticks(normalized, '1d', 600),
    },
  ];

  for (const provider of providers) {
    if (!provider.enabled) continue;
    try {
      const bars = await withRetry(
        async () => validateAndCheckLength(await provider.load(), minBars, provider.name),
        maxRetries,
        retryDelayMs,
      );
      const fallbackReason = reasons.length ? reasons.join('; ') : undefined;
      if (useCache) {
        await writeToCache(key, cacheDir, {
          symbol: normalized,
          market,
          provider: provider.name,
          fetchedAt: Date.now(),
          bars,
        });
      }
      logger.info('Quant historical bars resolved', {
        provider: provider.name,
        symbol: normalized,
        market,
        barsCount: bars.length,
        fallbackReason,
      });
      return { bars, provider: provider.name, fallbackReason };
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'Request failed';
      reasons.push(`${provider.name}: ${reason}`);
    }
  }

  throw new Error(reasons.join('; ') || 'Historical quotes unavailable');
}
