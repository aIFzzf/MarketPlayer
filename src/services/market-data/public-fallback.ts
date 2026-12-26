import axios from 'axios';
import { logger } from '../../utils/logger';
import { normalizeSymbol } from './symbol';
import { Candlestick, ChartMarket, Quote, Timeframe } from './types';

const YAHOO_CHART_HOSTS = ['query1.finance.yahoo.com', 'query2.finance.yahoo.com'] as const;
const YAHOO_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const TENCENT_KLINE_URL = 'https://web.ifzq.gtimg.cn/appstock/app/fqkline/get';
const SINA_US_KLINE_URL = 'https://stock.finance.sina.com.cn/usstock/api/jsonp.php/data/US_MinKService.getDailyK';
const SINA_FUTURES_KLINE_URL =
  'https://stock2.finance.sina.com.cn/futures/api/jsonp.php/var%20_x=/GlobalFuturesService.getGlobalFuturesDailyKLine';
const COINBASE_CANDLES_BASE = 'https://api.exchange.coinbase.com/products';
const HSTECH_PROXY_SYMBOL = '3033.HK';
const HSTECH_COOLDOWN_MS = 60 * 60 * 1000;
const YAHOO_COOLDOWN_MS = 15 * 60 * 1000;
const DAILY_FALLBACK_BAR_LIMIT = 520;
const HISTORY: Record<Timeframe, { interval: string; range: string }> = {
  '1d': { interval: '1d', range: '2y' },
  '1w': { interval: '1wk', range: '10y' },
  '1m': { interval: '1mo', range: 'max' },
};
const TENCENT_TIMEFRAME: Record<Timeframe, 'day' | 'week' | 'month'> = {
  '1d': 'day',
  '1w': 'week',
  '1m': 'month',
};
const TENCENT_INDEX_SYMBOLS: Record<string, string> = {
  '000001.SS': 'sh000001',
  '399001.SZ': 'sz399001',
  '^HSI': 'hkHSI',
  '^HSTECH': 'hkHSTECH',
};
const SINA_FUTURES_MAP: Record<string, { code: string; scale: number }> = {
  'GC=F': { code: 'GC', scale: 1 },
  'CL=F': { code: 'CL', scale: 1 },
  'SI=F': { code: 'SI', scale: 1 },
  'HG=F': { code: 'HG', scale: 0.01 },
  'NG=F': { code: 'NG', scale: 1 },
};

let hstechCooldownUntil = 0;
let yahooCooldownUntil = 0;

export function resetPublicFallbackCooldownsForTests(): void {
  hstechCooldownUntil = 0;
  yahooCooldownUntil = 0;
}

interface YahooChart {
  meta?: Record<string, unknown>;
  timestamp?: unknown[];
  indicators?: { quote?: Record<string, unknown[]>[] };
}
interface YahooResponse {
  chart?: { result?: YahooChart[] | null; error?: unknown };
}
interface YahooFetchResult {
  chart: YahooChart | null;
  failed: boolean;
}

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/** Keep the service/cache identity independent of Yahoo's exchange notation. */
export function toYahooSymbol(symbol: string, market: ChartMarket): string {
  const normalized = normalizeSymbol(symbol, market);
  if (market === 'us') return normalized.replace(/\.US$/, '').replace(/\./g, '-');
  if (market === 'hk') return `${normalized.slice(0, -3).padStart(4, '0')}.HK`;
  if (market === 'a') return normalized.replace(/\.SH$/, '.SS');
  // Macro/FX tickers retain Yahoo's ^, =X and .NYB notation, including FX direction.
  return normalized;
}

function getHttpStatus(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const err = error as { status?: unknown; response?: { status?: unknown } };
  if (typeof err.response?.status === 'number') return err.response.status;
  if (typeof err.status === 'number') return err.status;
  return undefined;
}

function isHstechIndex(normalized: string, market: ChartMarket): boolean {
  return normalized === '^HSTECH' && market === 'index';
}

function normalizeCandlesticks(raw: readonly Candlestick[]): Candlestick[] {
  const bars = new Map<number, Candlestick>();
  for (const bar of raw) {
    if (
      !finite(bar.timestamp) || bar.timestamp <= 0
      || !finite(bar.open) || !finite(bar.high) || !finite(bar.low) || !finite(bar.close)
      || bar.high < bar.low || bar.open < bar.low || bar.open > bar.high
      || bar.close < bar.low || bar.close > bar.high
      || !finite(bar.volume) || bar.volume < 0
    ) {
      continue;
    }
    bars.set(bar.timestamp, bar);
  }
  return [...bars.values()].sort((a, b) => a.timestamp - b.timestamp);
}

function parseDateTimestamp(rawDate: unknown): number {
  if (typeof rawDate !== 'string') return Number.NaN;
  const trimmed = rawDate.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return Number.NaN;
  const ms = Date.parse(`${trimmed}T00:00:00Z`);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : Number.NaN;
}

function parseJsonpArray(payload: unknown): unknown[] {
  if (Array.isArray(payload)) return payload;
  if (typeof payload !== 'string') return [];
  const start = payload.indexOf('[');
  const end = payload.lastIndexOf(']');
  if (start === -1 || end <= start) return [];
  try {
    const parsed = JSON.parse(payload.slice(start, end + 1)) as unknown;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function aggregateDailyBars(dailyBars: readonly Candlestick[], timeframe: Timeframe): Candlestick[] {
  if (dailyBars.length === 0) return [];
  if (timeframe === '1d') return dailyBars.slice(-DAILY_FALLBACK_BAR_LIMIT);

  const buckets = new Map<number, Candlestick>();
  for (const bar of dailyBars) {
    const date = new Date(bar.timestamp * 1000);
    let bucketTs: number;
    if (timeframe === '1w') {
      const dayOfWeek = date.getUTCDay();
      const offsetDays = (dayOfWeek + 6) % 7;
      bucketTs = Math.floor(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() - offsetDays) / 1000);
    } else {
      bucketTs = Math.floor(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1) / 1000);
    }
    const existing = buckets.get(bucketTs);
    if (!existing) {
      buckets.set(bucketTs, {
        timestamp: bucketTs,
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
        volume: bar.volume,
      });
    } else {
      existing.high = Math.max(existing.high, bar.high);
      existing.low = Math.min(existing.low, bar.low);
      existing.close = bar.close;
      existing.volume += bar.volume;
    }
  }
  return [...buckets.values()].sort((a, b) => a.timestamp - b.timestamp);
}

async function fetchChart(symbol: string, interval: string, range: string): Promise<YahooFetchResult> {
  let lastError: unknown;
  let rateLimited = false;
  for (const host of YAHOO_CHART_HOSTS) {
    try {
      const { data } = await axios.get<YahooResponse>(`https://${host}/v8/finance/chart/${encodeURIComponent(symbol)}`, {
        params: { interval, range },
        timeout: 8000,
        headers: { 'User-Agent': YAHOO_USER_AGENT, Accept: 'application/json' },
      });
      if (data?.chart?.error || !Array.isArray(data?.chart?.result)) {
        return { chart: null, failed: false };
      }
      return { chart: data.chart.result[0] ?? null, failed: false };
    } catch (error) {
      const status = getHttpStatus(error);
      if (symbol === '^HSTECH' && (status === 404 || status === 410)) {
        hstechCooldownUntil = Date.now() + HSTECH_COOLDOWN_MS;
        logger.warn(`Yahoo chart unavailable for ${symbol} (HTTP ${status}); using ${HSTECH_PROXY_SYMBOL} proxy fallback for 60m`);
        return { chart: null, failed: false };
      }
      if (status === 404 || status === 410) {
        return { chart: null, failed: false };
      }
      if (status === 403 || status === 429) {
        rateLimited = true;
      }
      lastError = error;
    }
  }
  if (rateLimited && Date.now() >= yahooCooldownUntil) {
    yahooCooldownUntil = Date.now() + YAHOO_COOLDOWN_MS;
    logger.warn(`Yahoo chart rate-limited/blocked for ${symbol}; using secondary public fallbacks for 15m`);
  } else {
    logger.warn(`Yahoo chart unavailable for ${symbol}: ${lastError instanceof Error ? lastError.message : 'Request failed'}`);
  }
  return { chart: null, failed: true };
}

function parseBars(chart: YahooChart | null): Candlestick[] {
  const values = chart?.indicators?.quote?.[0];
  if (!values || !Array.isArray(chart?.timestamp)) return [];
  const latestTimestamp = chart.timestamp.reduce<number>(
    (max, ts) => (finite(ts) && ts > max ? ts : max),
    0,
  );
  const meta = chart.meta ?? {};
  const metaPrice = finite(meta.regularMarketPrice) && meta.regularMarketPrice > 0
    ? meta.regularMarketPrice
    : undefined;
  const metaTime = finite(meta.regularMarketTime) ? meta.regularMarketTime : undefined;
  const metaVolume = finite(meta.regularMarketVolume) && meta.regularMarketVolume >= 0
    ? meta.regularMarketVolume
    : undefined;
  const rawBars: Candlestick[] = [];
  chart.timestamp.forEach((timestamp, i) => {
    const open = values.open?.[i], rawHigh = values.high?.[i], rawLow = values.low?.[i], rawClose = values.close?.[i];
    const volume = values.volume?.[i];
    let high = rawHigh;
    let low = rawLow;
    let close = rawClose;
    // Yahoo chart (especially range=2y) frequently leaves close=null on the latest active/just-closed
    // session while open/high/low and meta.regularMarketPrice are populated. Recover only that latest
    // session when meta.regularMarketTime falls in the same session window, never mid-history holes.
    if (!finite(close) && finite(timestamp) && timestamp === latestTimestamp
      && finite(open) && finite(rawHigh) && finite(rawLow)
      && metaPrice !== undefined && metaTime !== undefined
      && metaTime >= timestamp - 60 && metaTime <= timestamp + 86400) {
      close = metaPrice;
      high = Math.max(rawHigh, metaPrice);
      low = Math.min(rawLow, metaPrice);
    }
    // Yahoo leaves null holes for suspended/non-trading sessions. Never turn them into prices.
    if (!finite(timestamp) || !finite(open) || !finite(high) || !finite(low) || !finite(close)) return;
    if (volume != null && (!finite(volume) || volume < 0)) return;
    const resolvedVolume = volume ?? (!finite(rawClose) && timestamp === latestTimestamp ? metaVolume : undefined) ?? 0;
    // Live Yahoo responses may repeat a session. Keep the last valid revision,
    // before indicators/cache consumers see it; v4 requires strictly increasing times.
    rawBars.push({ timestamp, open, high, low, close, volume: resolvedVolume });
  });
  return normalizeCandlesticks(rawBars);
}

function toTencentSymbol(normalized: string, market: ChartMarket): string | null {
  if (market === 'hk') return `hk${normalized.slice(0, -3).padStart(5, '0')}`;
  if (market === 'a') return `${normalized.endsWith('.SH') ? 'sh' : 'sz'}${normalized.slice(0, 6)}`;
  if (market === 'index') return TENCENT_INDEX_SYMBOLS[normalized] ?? null;
  return null;
}

function parseTencentRows(rows: unknown): Candlestick[] {
  if (!Array.isArray(rows)) return [];
  const rawBars: Candlestick[] = [];
  for (const row of rows) {
    if (!Array.isArray(row) || row.length < 5) continue;
    const timestamp = parseDateTimestamp(row[0]);
    // Tencent K-line row layout: [date, open, close, high, low, volume]
    const open = Number(row[1]);
    const close = Number(row[2]);
    const high = Number(row[3]);
    const low = Number(row[4]);
    const volume = row[5] == null ? 0 : Number(row[5]);
    rawBars.push({ timestamp, open, high, low, close, volume });
  }
  return normalizeCandlesticks(rawBars);
}

async function fetchTencentBars(
  normalized: string,
  market: ChartMarket,
  timeframe: Timeframe,
  limit = DAILY_FALLBACK_BAR_LIMIT,
): Promise<{ bars: Candlestick[]; qt?: unknown[] }> {
  const tencentSymbol = toTencentSymbol(normalized, market);
  if (!tencentSymbol) return { bars: [] };
  const tf = TENCENT_TIMEFRAME[timeframe];
  try {
    const { data } = await axios.get<{ data?: Record<string, Record<string, unknown>> }>(TENCENT_KLINE_URL, {
      params: { param: `${tencentSymbol},${tf},,,${limit},qfq` },
      timeout: 8000,
      headers: { 'User-Agent': YAHOO_USER_AGENT, Accept: 'application/json' },
    });
    const entry = data?.data?.[tencentSymbol];
    if (!entry || typeof entry !== 'object') return { bars: [] };
    const bars = parseTencentRows(entry[`qfq${tf}`] ?? entry[tf]);
    const qtMap = entry.qt as Record<string, unknown> | undefined;
    const qt = Array.isArray(qtMap?.[tencentSymbol]) ? qtMap[tencentSymbol] as unknown[] : undefined;
    return { bars, qt };
  } catch (error) {
    logger.warn(`Tencent fallback unavailable for ${normalized}: ${error instanceof Error ? error.message : 'Request failed'}`);
    return { bars: [] };
  }
}

async function fetchSinaUsDailyBars(normalized: string): Promise<Candlestick[]> {
  const sinaSymbol = normalized.replace(/\.US$/, '');
  try {
    const { data } = await axios.get<unknown>(SINA_US_KLINE_URL, {
      params: { symbol: sinaSymbol, ___qn: 3 },
      timeout: 8000,
      headers: { 'User-Agent': YAHOO_USER_AGENT, Accept: '*/*' },
    });
    const rows = parseJsonpArray(data);
    const rawBars: Candlestick[] = [];
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const item = row as Record<string, unknown>;
      rawBars.push({
        timestamp: parseDateTimestamp(item.d),
        open: Number(item.o),
        high: Number(item.h),
        low: Number(item.l),
        close: Number(item.c),
        volume: item.v == null ? 0 : Number(item.v),
      });
    }
    return normalizeCandlesticks(rawBars);
  } catch (error) {
    logger.warn(`Sina US fallback unavailable for ${normalized}: ${error instanceof Error ? error.message : 'Request failed'}`);
    return [];
  }
}

async function fetchSinaFuturesDailyBars(normalized: string): Promise<Candlestick[]> {
  const spec = SINA_FUTURES_MAP[normalized];
  if (!spec) return [];
  try {
    const { data } = await axios.get<unknown>(SINA_FUTURES_KLINE_URL, {
      params: { symbol: spec.code },
      timeout: 8000,
      headers: { 'User-Agent': YAHOO_USER_AGENT, Accept: '*/*' },
    });
    const rows = parseJsonpArray(data);
    const rawBars: Candlestick[] = [];
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const item = row as Record<string, unknown>;
      rawBars.push({
        timestamp: parseDateTimestamp(item.date),
        open: Number(item.open) * spec.scale,
        high: Number(item.high) * spec.scale,
        low: Number(item.low) * spec.scale,
        close: Number(item.close) * spec.scale,
        volume: item.volume == null ? 0 : Number(item.volume),
      });
    }
    return normalizeCandlesticks(rawBars);
  } catch (error) {
    logger.warn(`Sina futures fallback unavailable for ${normalized}: ${error instanceof Error ? error.message : 'Request failed'}`);
    return [];
  }
}

async function fetchCoinbaseDailyBars(normalized: string): Promise<Candlestick[]> {
  try {
    const { data } = await axios.get<unknown>(`${COINBASE_CANDLES_BASE}/${encodeURIComponent(normalized)}/candles`, {
      params: { granularity: 86400 },
      timeout: 8000,
      headers: { 'User-Agent': YAHOO_USER_AGENT, Accept: 'application/json' },
    });
    if (!Array.isArray(data)) return [];
    const rawBars: Candlestick[] = [];
    for (const row of data) {
      if (!Array.isArray(row) || row.length < 6) continue;
      // Coinbase candle layout: [timestamp, low, high, open, close, volume]
      rawBars.push({
        timestamp: Number(row[0]),
        low: Number(row[1]),
        high: Number(row[2]),
        open: Number(row[3]),
        close: Number(row[4]),
        volume: Number(row[5]),
      });
    }
    return normalizeCandlesticks(rawBars);
  } catch (error) {
    logger.warn(`Coinbase fallback unavailable for ${normalized}: ${error instanceof Error ? error.message : 'Request failed'}`);
    return [];
  }
}

function hasSecondaryFallback(normalized: string, market: ChartMarket): boolean {
  if (market === 'us' || market === 'hk' || market === 'a' || market === 'btc' || market === 'crypto') return true;
  if (market === 'commodity') return Object.hasOwn(SINA_FUTURES_MAP, normalized);
  if (market === 'index') return Object.hasOwn(TENCENT_INDEX_SYMBOLS, normalized);
  return false;
}

async function fetchSecondaryCandlesticks(
  normalized: string,
  market: ChartMarket,
  timeframe: Timeframe,
): Promise<Candlestick[]> {
  if (market === 'us') {
    return aggregateDailyBars(await fetchSinaUsDailyBars(normalized), timeframe);
  }
  if (market === 'hk' || market === 'a' || market === 'index') {
    const { bars } = await fetchTencentBars(normalized, market, timeframe);
    return bars;
  }
  if (market === 'commodity') {
    return aggregateDailyBars(await fetchSinaFuturesDailyBars(normalized), timeframe);
  }
  if (market === 'btc' || market === 'crypto') {
    return aggregateDailyBars(await fetchCoinbaseDailyBars(normalized), timeframe);
  }
  return [];
}

function buildQuoteFromBars(
  bars: readonly Candlestick[],
  symbol: string,
  market: ChartMarket,
  overrides: { price?: number; prevClose?: number; open?: number; high?: number; low?: number; volume?: number } = {},
): Quote | null {
  const latest = bars[bars.length - 1];
  const prev = bars[bars.length - 2];
  const price = finite(overrides.price) && overrides.price > 0 ? overrides.price : latest?.close;
  const timestamp = latest?.timestamp;
  if (!finite(price) || !finite(timestamp) || timestamp <= 0) return null;
  const prevClose = finite(overrides.prevClose) && overrides.prevClose > 0 ? overrides.prevClose : prev?.close;
  return {
    symbol,
    market,
    price,
    timestamp,
    prevClose,
    open: finite(overrides.open) && overrides.open > 0 ? overrides.open : latest?.open ?? price,
    high: finite(overrides.high) ? overrides.high : latest?.high ?? price,
    low: finite(overrides.low) ? overrides.low : latest?.low ?? price,
    volume: finite(overrides.volume) && overrides.volume >= 0 ? overrides.volume : latest?.volume ?? 0,
  };
}

async function fetchSecondaryQuote(normalized: string, market: ChartMarket): Promise<Quote | null> {
  if (market === 'hk' || market === 'a' || market === 'index') {
    const { bars, qt } = await fetchTencentBars(normalized, market, '1d', 5);
    const qtPrice = qt ? Number(qt[3]) : Number.NaN;
    const qtPrevClose = qt ? Number(qt[4]) : Number.NaN;
    const qtOpen = qt ? Number(qt[5]) : Number.NaN;
    const qtHigh = qt ? Number(qt[33]) : Number.NaN;
    const qtLow = qt ? Number(qt[34]) : Number.NaN;
    const qtVol = qt ? Number(qt[36]) : Number.NaN;
    return buildQuoteFromBars(bars, normalized, market, {
      price: qtPrice,
      prevClose: qtPrevClose,
      open: qtOpen,
      high: qtHigh,
      low: qtLow,
      volume: qtVol,
    });
  }
  const daily = await fetchSecondaryCandlesticks(normalized, market, '1d');
  return buildQuoteFromBars(daily, normalized, market);
}

async function fetchBarsWithHstechFallback(
  symbol: string,
  market: ChartMarket,
  interval: string,
  range: string,
): Promise<{ bars: Candlestick[]; failed: boolean }> {
  const normalized = normalizeSymbol(symbol, market);
  const hstechProxy = isHstechIndex(normalized, market);
  if (!hstechProxy || Date.now() >= hstechCooldownUntil) {
    const res = await fetchChart(toYahooSymbol(normalized, market), interval, range);
    const bars = parseBars(res.chart);
    if (bars.length > 0 || !hstechProxy || res.failed) return { bars, failed: res.failed };
  }
  const fallbackRes = await fetchChart(HSTECH_PROXY_SYMBOL, interval, range);
  return { bars: parseBars(fallbackRes.chart), failed: fallbackRes.failed };
}

export async function candlesticks(symbol: string, market: ChartMarket, timeframe: Timeframe): Promise<Candlestick[]> {
  if (!Object.hasOwn(HISTORY, timeframe)) throw new Error(`Unsupported timeframe: ${timeframe}`);
  const normalized = normalizeSymbol(symbol, market);
  const inYahooCooldown = Date.now() < yahooCooldownUntil;
  if (inYahooCooldown && hasSecondaryFallback(normalized, market)) {
    const secondary = await fetchSecondaryCandlesticks(normalized, market, timeframe);
    if (secondary.length > 0) return secondary;
  }
  const { interval, range } = HISTORY[timeframe];
  if (!inYahooCooldown) {
    const res = await fetchBarsWithHstechFallback(normalized, market, interval, range);
    if (res.bars.length > 0 || !res.failed) return res.bars;
  }
  if (hasSecondaryFallback(normalized, market)) {
    return fetchSecondaryCandlesticks(normalized, market, timeframe);
  }
  return [];
}

export async function quote(symbol: string, market: ChartMarket): Promise<Quote | null> {
  const normalized = normalizeSymbol(symbol, market);
  const inYahooCooldown = Date.now() < yahooCooldownUntil;
  if (inYahooCooldown && hasSecondaryFallback(normalized, market)) {
    const secondary = await fetchSecondaryQuote(normalized, market);
    if (secondary) return secondary;
  }

  const hstechProxy = isHstechIndex(normalized, market);
  if (!inYahooCooldown) {
    if (!hstechProxy || Date.now() >= hstechCooldownUntil) {
      // A one-session chart supplies previous close relative to the current session, not a year ago.
      const res = await fetchChart(toYahooSymbol(normalized, market), '1d', '1d');
      const result = parseQuote(res.chart, normalized, market);
      if (result) return result;
      if (!hstechProxy) {
        return res.failed && hasSecondaryFallback(normalized, market)
          ? fetchSecondaryQuote(normalized, market)
          : null;
      }
      if (res.failed && hasSecondaryFallback(normalized, market)) {
        const directIndex = await fetchSecondaryQuote(normalized, market);
        if (directIndex) return directIndex;
      }
    }
    // Yahoo does not consistently serve this index. Use the ETF's actual price and
    // previous close together, never a mixture of ETF and index levels.
    const fallbackRes = await fetchChart(HSTECH_PROXY_SYMBOL, '1d', '1d');
    const fallback = parseQuote(fallbackRes.chart, normalized, market);
    if (fallback) return { ...fallback, sourceSymbol: HSTECH_PROXY_SYMBOL };
    if (fallbackRes.failed && hasSecondaryFallback(normalized, market)) {
      return fetchSecondaryQuote(normalized, market);
    }
    return null;
  }

  return hasSecondaryFallback(normalized, market) ? fetchSecondaryQuote(normalized, market) : null;
}

function parseQuote(chart: YahooChart | null, symbol: string, market: ChartMarket): Quote | null {
  if (!chart) return null;
  const meta = chart.meta ?? {};
  const bars = parseBars(chart);
  const latest = bars[bars.length - 1];
  const price = finite(meta.regularMarketPrice) ? meta.regularMarketPrice : latest?.close;
  const timestamp = finite(meta.regularMarketTime) ? meta.regularMarketTime : latest?.timestamp;
  if (!finite(price) || !finite(timestamp) || timestamp <= 0) return null;
  const prevClose = finite(meta.previousClose) ? meta.previousClose
    : finite(meta.chartPreviousClose) ? meta.chartPreviousClose : undefined;
  return {
    symbol, market, price, timestamp, prevClose,
    open: latest?.open ?? price,
    high: finite(meta.regularMarketDayHigh) ? meta.regularMarketDayHigh : latest?.high ?? price,
    low: finite(meta.regularMarketDayLow) ? meta.regularMarketDayLow : latest?.low ?? price,
    volume: finite(meta.regularMarketVolume) && meta.regularMarketVolume >= 0 ? meta.regularMarketVolume : latest?.volume ?? 0,
  };
}

export async function fiveMinuteBars(symbol: string, market: ChartMarket): Promise<Candlestick[]> {
  if (Date.now() < yahooCooldownUntil) return [];
  const res = await fetchBarsWithHstechFallback(symbol, market, '5m', '1mo');
  return res.bars;
}
