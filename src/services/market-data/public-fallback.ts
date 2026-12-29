import axios from 'axios';
import { DateTime } from 'luxon';
import { logger } from '../../utils/logger';
import { normalizeSymbol } from './symbol';
import { Candlestick, ChartMarket, Quote, Timeframe } from './types';

const CHART_URL = 'https://query1.finance.yahoo.com/v8/finance/chart/';
const TENCENT_QUOTE_URL = 'https://qt.gtimg.cn/q=';
const TENCENT_KLINE_URL = 'https://web.ifzq.gtimg.cn/appstock/app/fqkline/get';
const SINA_US_KLINE_URL = 'https://stock.finance.sina.com.cn/usstock/api/json_v2.php/US_MinKService.getDailyK';
const SINA_FUTURES_KLINE_URL = 'https://stock2.finance.sina.com.cn/futures/api/jsonp.php/var%20_MP_KLINE=/GlobalFuturesService.getGlobalFuturesDailyKLine';
const SINA_FUTURES_QUOTE_URL = 'https://hq.sinajs.cn/list=';
const COINBASE_API_URL = 'https://api.exchange.coinbase.com/products/';
const BROWSER_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const HSTECH_PROXY_SYMBOL = '3033.HK';
const HSTECH_COOLDOWN_MS = 60 * 60 * 1000;
const YAHOO_FORBIDDEN_COOLDOWN_MS = 5 * 60 * 1000;
const MAX_FALLBACK_BARS = 600;
const HISTORY: Record<Timeframe, { interval: string; range: string }> = {
  '1d': { interval: '1d', range: '2y' },
  '1w': { interval: '1wk', range: '10y' },
  '1m': { interval: '1mo', range: 'max' },
};

const TENCENT_PERIOD: Record<Timeframe, string> = {
  '1d': 'day',
  '1w': 'week',
  '1m': 'month',
};

const SINA_FUTURES_MAP: Readonly<Record<string, { code: string; scale: number }>> = {
  'GC=F': { code: 'GC', scale: 1 },
  'CL=F': { code: 'CL', scale: 1 },
  'SI=F': { code: 'SI', scale: 1 },
  'HG=F': { code: 'HG', scale: 0.01 },
};

let hstechCooldownUntil = 0;
let yahooForbiddenUntil = 0;
let secondaryFallbackOverride: boolean | undefined;
const usExchangeCodeCache = new Map<string, string>();

export function resetPublicFallbackCooldownsForTests(): void {
  hstechCooldownUntil = 0;
  yahooForbiddenUntil = 0;
  secondaryFallbackOverride = undefined;
  usExchangeCodeCache.clear();
}

export function setSecondaryFallbackEnabledForTests(enabled?: boolean): void {
  secondaryFallbackOverride = enabled;
}

function isSecondaryFallbackEnabled(): boolean {
  return secondaryFallbackOverride ?? process.env.NODE_ENV !== 'test';
}

interface YahooChart {
  meta?: Record<string, unknown>;
  timestamp?: unknown[];
  indicators?: { quote?: Record<string, unknown[]>[] };
}
interface YahooResponse {
  chart?: { result?: YahooChart[] | null; error?: unknown };
}

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

const parsePositiveNum = (value: unknown): number | undefined => {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? n : undefined;
};

const parseNonNegativeNum = (value: unknown): number | undefined => {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
};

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

async function fetchChart(symbol: string, interval: string, range: string): Promise<YahooChart | null> {
  if (isSecondaryFallbackEnabled() && Date.now() < yahooForbiddenUntil) {
    return null;
  }
  try {
    const { data } = await axios.get<YahooResponse>(`${CHART_URL}${encodeURIComponent(symbol)}`, {
      params: { interval, range },
      timeout: 8000,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MarketPlayer/1.0)', Accept: 'application/json' },
    });
    if (data?.chart?.error || !Array.isArray(data?.chart?.result)) return null;
    return data.chart.result[0] ?? null;
  } catch (error) {
    const status = getHttpStatus(error);
    if (isSecondaryFallbackEnabled() && (status === 401 || status === 403)) {
      yahooForbiddenUntil = Date.now() + YAHOO_FORBIDDEN_COOLDOWN_MS;
    }
    if (symbol === '^HSTECH' && (status === 404 || status === 410)) {
      hstechCooldownUntil = Date.now() + HSTECH_COOLDOWN_MS;
      logger.warn(`Yahoo chart unavailable for ${symbol} (HTTP ${status}); using ${HSTECH_PROXY_SYMBOL} proxy fallback for 60m`);
      return null;
    }
    logger.warn(`Yahoo chart unavailable for ${symbol}: ${error instanceof Error ? error.message : 'Request failed'}`);
    return null;
  }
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
  const bars = new Map<number, Candlestick>();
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
    if (!finite(timestamp) || timestamp <= 0 || !finite(open) || !finite(high) || !finite(low) || !finite(close)
      || high < low || open < low || open > high || close < low || close > high) return;
    if (volume != null && (!finite(volume) || volume < 0)) return;
    const resolvedVolume = volume ?? (!finite(rawClose) && timestamp === latestTimestamp ? metaVolume : undefined) ?? 0;
    // Live Yahoo responses may repeat a session. Keep the last valid revision,
    // before indicators/cache consumers see it; v4 requires strictly increasing times.
    bars.set(timestamp, { timestamp, open, high, low, close, volume: resolvedVolume });
  });
  return [...bars.values()].sort((a, b) => a.timestamp - b.timestamp);
}

function normalizeValidCandle(
  timestamp: number | undefined,
  open: number | undefined,
  high: number | undefined,
  low: number | undefined,
  close: number | undefined,
  volume: number | undefined,
): Candlestick | null {
  if (!finite(timestamp) || timestamp <= 0 || !finite(open) || !finite(high) || !finite(low) || !finite(close)
    || open <= 0 || high <= 0 || low <= 0 || close <= 0
    || high < low || open < low || open > high || close < low || close > high) {
    return null;
  }
  return { timestamp, open, high, low, close, volume: finite(volume) && volume >= 0 ? volume : 0 };
}

function parseDateTimestamp(dateStr: string): number | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim());
  if (!m) return undefined;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : undefined;
}

function parseQuoteTimestamp(raw: string | undefined, zone: string): number {
  const text = raw?.trim();
  if (text) {
    for (const fmt of ['yyyy-MM-dd HH:mm:ss', 'yyyy/MM/dd HH:mm:ss', 'yyyyMMddHHmmss']) {
      const dt = DateTime.fromFormat(text, fmt, { zone });
      if (dt.isValid) return Math.floor(dt.toSeconds());
    }
  }
  return Math.floor(Date.now() / 1000);
}

function aggregateDailyBars(bars: readonly Candlestick[], timeframe: Timeframe): Candlestick[] {
  if (timeframe === '1d' || bars.length === 0) return [...bars];
  const buckets = new Map<string, Candlestick>();
  for (const bar of bars) {
    const dt = DateTime.fromSeconds(bar.timestamp, { zone: 'utc' });
    const key = timeframe === '1w'
      ? `${dt.weekYear}-W${String(dt.weekNumber).padStart(2, '0')}`
      : `${dt.year}-${String(dt.month).padStart(2, '0')}`;
    const existing = buckets.get(key);
    if (!existing) {
      buckets.set(key, { ...bar });
    } else {
      existing.high = Math.max(existing.high, bar.high);
      existing.low = Math.min(existing.low, bar.low);
      existing.close = bar.close;
      existing.volume += bar.volume;
    }
  }
  return [...buckets.values()].sort((a, b) => a.timestamp - b.timestamp);
}

async function fetchHttpText(url: string, headers: Record<string, string> = {}, decodeGb18030 = false): Promise<string | null> {
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(8000),
      headers: { 'User-Agent': BROWSER_UA, ...headers },
    });
    if (!response.ok) return null;
    if (decodeGb18030) {
      const buf = await response.arrayBuffer();
      return new TextDecoder('gb18030').decode(buf);
    }
    return await response.text();
  } catch {
    return null;
  }
}

async function fetchHttpJson<T>(url: string, headers: Record<string, string> = {}): Promise<T | null> {
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(8000),
      headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json', ...headers },
    });
    if (!response.ok) return null;
    return await response.json() as T;
  } catch {
    return null;
  }
}

function toTencentBaseCode(normalized: string, market: ChartMarket): { qCode: string; fqklineCode: string; sourceSymbol?: string; zone: string } | null {
  if (market === 'us') {
    const base = normalized.replace(/\.US$/, '');
    const cached = usExchangeCodeCache.get(normalized);
    return { qCode: `us${base}`, fqklineCode: cached ? `us${cached}` : `us${base}`, zone: 'America/New_York' };
  }
  if (market === 'hk') {
    const code = `hk${normalized.slice(0, -3).padStart(5, '0')}`;
    return { qCode: code, fqklineCode: code, zone: 'Asia/Hong_Kong' };
  }
  if (market === 'a') {
    const prefix = normalized.endsWith('.SH') ? 'sh' : 'sz';
    const code = `${prefix}${normalized.slice(0, -3)}`;
    return { qCode: code, fqklineCode: code, zone: 'Asia/Shanghai' };
  }
  if (market === 'index') {
    if (normalized === '000001.SS') return { qCode: 'sh000001', fqklineCode: 'sh000001', zone: 'Asia/Shanghai' };
    if (normalized === '399001.SZ') return { qCode: 'sz399001', fqklineCode: 'sz399001', zone: 'Asia/Shanghai' };
    if (normalized === '^HSTECH') {
      return { qCode: 'hk03033', fqklineCode: 'hk03033', sourceSymbol: HSTECH_PROXY_SYMBOL, zone: 'Asia/Hong_Kong' };
    }
  }
  return null;
}

async function fetchTencentQuoteInfo(normalized: string, market: ChartMarket): Promise<{ quote: Quote; fqklineCode: string } | null> {
  const mapping = toTencentBaseCode(normalized, market);
  if (!mapping) return null;
  const text = await fetchHttpText(`${TENCENT_QUOTE_URL}${encodeURIComponent(mapping.qCode)}`, {}, true);
  if (!text) return null;
  const match = text.match(/="([^"]*)"/);
  if (!match?.[1]) return null;
  const fields = match[1].split('~');
  const price = parsePositiveNum(fields[3]);
  if (price === undefined) return null;
  const exchangeCode = fields[2]?.trim();
  const fqklineCode = market === 'us' && exchangeCode ? `us${exchangeCode}` : mapping.fqklineCode;
  if (market === 'us' && exchangeCode) {
    usExchangeCodeCache.set(normalized, exchangeCode);
  }
  const prevClose = parsePositiveNum(fields[4]);
  const open = parsePositiveNum(fields[5]) ?? price;
  const high = parsePositiveNum(fields[33]) ?? Math.max(open, price);
  const low = parsePositiveNum(fields[34]) ?? Math.min(open, price);
  const volume = parseNonNegativeNum(fields[36]) ?? 0;
  const timestamp = parseQuoteTimestamp(fields[30], mapping.zone);
  const q: Quote = {
    symbol: normalized,
    market,
    price,
    timestamp,
    prevClose,
    open,
    high: Math.max(high, open, price),
    low: Math.min(low, open, price),
    volume,
    ...(mapping.sourceSymbol ? { sourceSymbol: mapping.sourceSymbol } : {}),
  };
  return { quote: q, fqklineCode };
}

async function fetchTencentCandlesticks(normalized: string, market: ChartMarket, timeframe: Timeframe): Promise<Candlestick[]> {
  const mapping = toTencentBaseCode(normalized, market);
  if (!mapping) return [];
  let fqklineCode = mapping.fqklineCode;
  if (market === 'us' && !usExchangeCodeCache.has(normalized)) {
    const info = await fetchTencentQuoteInfo(normalized, market);
    if (info) fqklineCode = info.fqklineCode;
  }
  const period = TENCENT_PERIOD[timeframe];
  const url = `${TENCENT_KLINE_URL}?param=${encodeURIComponent(`${fqklineCode},${period},,,${MAX_FALLBACK_BARS},qfq`)}`;
  const payload = await fetchHttpJson<{ code?: number; data?: Record<string, Record<string, unknown[]>> }>(url);
  const entry = payload?.data?.[fqklineCode] ?? Object.values(payload?.data ?? {})[0];
  if (!entry) return [];
  const rawRows = entry[`qfq${period}`] ?? entry[period];
  if (!Array.isArray(rawRows)) return [];

  const bars = new Map<number, Candlestick>();
  for (const row of rawRows) {
    if (!Array.isArray(row) || row.length < 5) continue;
    const timestamp = parseDateTimestamp(String(row[0] ?? ''));
    // Tencent fqkline row format: [date, open, close, high, low, volume, ...]
    const candle = normalizeValidCandle(
      timestamp,
      parsePositiveNum(row[1]),
      parsePositiveNum(row[3]),
      parsePositiveNum(row[4]),
      parsePositiveNum(row[2]),
      parseNonNegativeNum(row[5]),
    );
    if (candle) bars.set(candle.timestamp, candle);
  }
  return [...bars.values()].sort((a, b) => a.timestamp - b.timestamp);
}

interface SinaUsBar {
  d?: string;
  o?: string | number;
  h?: string | number;
  l?: string | number;
  c?: string | number;
  v?: string | number;
}

async function fetchSinaUsCandlesticks(normalized: string, timeframe: Timeframe): Promise<Candlestick[]> {
  const usSymbol = normalized.replace(/\.US$/, '').toLowerCase();
  const rows = await fetchHttpJson<SinaUsBar[]>(`${SINA_US_KLINE_URL}?symbol=${encodeURIComponent(usSymbol)}`);
  if (!Array.isArray(rows) || rows.length === 0) return [];
  const recent = rows.slice(-MAX_FALLBACK_BARS * (timeframe === '1d' ? 1 : 4));
  const bars = new Map<number, Candlestick>();
  for (const row of recent) {
    const timestamp = parseDateTimestamp(String(row.d ?? ''));
    const candle = normalizeValidCandle(
      timestamp,
      parsePositiveNum(row.o),
      parsePositiveNum(row.h),
      parsePositiveNum(row.l),
      parsePositiveNum(row.c),
      parseNonNegativeNum(row.v),
    );
    if (candle) bars.set(candle.timestamp, candle);
  }
  return aggregateDailyBars([...bars.values()].sort((a, b) => a.timestamp - b.timestamp), timeframe).slice(-MAX_FALLBACK_BARS);
}

interface SinaFuturesBar {
  date?: string;
  open?: string | number;
  high?: string | number;
  low?: string | number;
  close?: string | number;
  volume?: string | number;
}

async function fetchSinaFuturesCandlesticks(normalized: string, timeframe: Timeframe): Promise<Candlestick[]> {
  const cfg = SINA_FUTURES_MAP[normalized];
  if (!cfg) return [];
  const text = await fetchHttpText(`${SINA_FUTURES_KLINE_URL}?symbol=${encodeURIComponent(cfg.code)}`);
  if (!text) return [];
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  if (start === -1 || end <= start) return [];
  let rows: SinaFuturesBar[];
  try {
    rows = JSON.parse(text.slice(start, end + 1)) as SinaFuturesBar[];
  } catch {
    return [];
  }
  if (!Array.isArray(rows) || rows.length === 0) return [];
  const recent = rows.slice(-MAX_FALLBACK_BARS * (timeframe === '1d' ? 1 : 4));
  const bars = new Map<number, Candlestick>();
  for (const row of recent) {
    const timestamp = parseDateTimestamp(String(row.date ?? ''));
    const open = parsePositiveNum(row.open);
    const high = parsePositiveNum(row.high);
    const low = parsePositiveNum(row.low);
    const close = parsePositiveNum(row.close);
    const candle = normalizeValidCandle(
      timestamp,
      open !== undefined ? open * cfg.scale : undefined,
      high !== undefined ? high * cfg.scale : undefined,
      low !== undefined ? low * cfg.scale : undefined,
      close !== undefined ? close * cfg.scale : undefined,
      parseNonNegativeNum(row.volume),
    );
    if (candle) bars.set(candle.timestamp, candle);
  }
  return aggregateDailyBars([...bars.values()].sort((a, b) => a.timestamp - b.timestamp), timeframe).slice(-MAX_FALLBACK_BARS);
}

async function fetchSinaFuturesQuote(normalized: string, market: ChartMarket): Promise<Quote | null> {
  const cfg = SINA_FUTURES_MAP[normalized];
  if (!cfg) return null;
  const text = await fetchHttpText(
    `${SINA_FUTURES_QUOTE_URL}hf_${encodeURIComponent(cfg.code)}`,
    { Referer: 'https://finance.sina.com.cn/' },
    true,
  );
  if (!text) return null;
  const match = text.match(/="([^"]*)"/);
  if (!match?.[1]) return null;
  const f = match[1].split(',');
  const rawPrice = parsePositiveNum(f[0]);
  if (rawPrice === undefined) return null;
  const price = rawPrice * cfg.scale;
  const rawPrev = parsePositiveNum(f[7]);
  const rawOpen = parsePositiveNum(f[8]);
  const rawHigh = parsePositiveNum(f[4]);
  const rawLow = parsePositiveNum(f[5]);
  const open = rawOpen !== undefined ? rawOpen * cfg.scale : price;
  const high = rawHigh !== undefined ? Math.max(rawHigh * cfg.scale, open, price) : Math.max(open, price);
  const low = rawLow !== undefined ? Math.min(rawLow * cfg.scale, open, price) : Math.min(open, price);
  const datePart = f[12]?.trim();
  const timePart = f[6]?.trim();
  const timestamp = datePart && timePart
    ? parseQuoteTimestamp(`${datePart} ${timePart}`, 'Asia/Shanghai')
    : Math.floor(Date.now() / 1000);
  return {
    symbol: normalized,
    market,
    price,
    timestamp,
    prevClose: rawPrev !== undefined ? rawPrev * cfg.scale : undefined,
    open,
    high,
    low,
    volume: parseNonNegativeNum(f[9]) ?? 0,
  };
}

async function fetchCoinbaseCandlesticks(normalized: string, timeframe: Timeframe): Promise<Candlestick[]> {
  const rows = await fetchHttpJson<unknown[]>(`${COINBASE_API_URL}${encodeURIComponent(normalized)}/candles?granularity=86400`);
  if (!Array.isArray(rows) || rows.length === 0) return [];
  const bars = new Map<number, Candlestick>();
  for (const row of rows) {
    if (!Array.isArray(row) || row.length < 6) continue;
    // Coinbase candles format: [time, low, high, open, close, volume]
    const candle = normalizeValidCandle(
      parsePositiveNum(row[0]),
      parsePositiveNum(row[3]),
      parsePositiveNum(row[2]),
      parsePositiveNum(row[1]),
      parsePositiveNum(row[4]),
      parseNonNegativeNum(row[5]),
    );
    if (candle) bars.set(candle.timestamp, candle);
  }
  return aggregateDailyBars([...bars.values()].sort((a, b) => a.timestamp - b.timestamp), timeframe);
}

async function fetchCoinbaseQuote(normalized: string, market: ChartMarket): Promise<Quote | null> {
  const [ticker, stats] = await Promise.all([
    fetchHttpJson<{ price?: string; volume?: string; time?: string }>(`${COINBASE_API_URL}${encodeURIComponent(normalized)}/ticker`),
    fetchHttpJson<{ open?: string; high?: string; low?: string; last?: string; volume?: string }>(`${COINBASE_API_URL}${encodeURIComponent(normalized)}/stats`),
  ]);
  const price = parsePositiveNum(ticker?.price) ?? parsePositiveNum(stats?.last);
  if (price === undefined) return null;
  const open = parsePositiveNum(stats?.open) ?? price;
  const high = parsePositiveNum(stats?.high) ?? Math.max(open, price);
  const low = parsePositiveNum(stats?.low) ?? Math.min(open, price);
  const parsedTime = ticker?.time ? Date.parse(ticker.time) : NaN;
  const timestamp = Number.isFinite(parsedTime) ? Math.floor(parsedTime / 1000) : Math.floor(Date.now() / 1000);
  return {
    symbol: normalized,
    market,
    price,
    timestamp,
    prevClose: open,
    open,
    high: Math.max(high, open, price),
    low: Math.min(low, open, price),
    volume: parseNonNegativeNum(ticker?.volume ?? stats?.volume) ?? 0,
  };
}

async function fetchSecondaryCandlesticks(normalized: string, market: ChartMarket, timeframe: Timeframe): Promise<Candlestick[]> {
  if (market === 'us' || market === 'hk' || market === 'a' || market === 'index') {
    const tencent = await fetchTencentCandlesticks(normalized, market, timeframe);
    if (tencent.length >= 2) return tencent;
    if (market === 'us') {
      const sina = await fetchSinaUsCandlesticks(normalized, timeframe);
      if (sina.length > 0) return sina;
    }
    return tencent;
  }
  if (market === 'commodity') {
    return fetchSinaFuturesCandlesticks(normalized, timeframe);
  }
  if (market === 'btc' || market === 'crypto') {
    return fetchCoinbaseCandlesticks(normalized, timeframe);
  }
  return [];
}

async function fetchSecondaryQuote(normalized: string, market: ChartMarket): Promise<Quote | null> {
  if (market === 'us' || market === 'hk' || market === 'a' || market === 'index') {
    return (await fetchTencentQuoteInfo(normalized, market))?.quote ?? null;
  }
  if (market === 'commodity') {
    return fetchSinaFuturesQuote(normalized, market);
  }
  if (market === 'btc' || market === 'crypto') {
    return fetchCoinbaseQuote(normalized, market);
  }
  return null;
}

async function fetchBarsWithHstechFallback(
  symbol: string,
  market: ChartMarket,
  interval: string,
  range: string,
  timeframe: Timeframe,
): Promise<Candlestick[]> {
  const normalized = normalizeSymbol(symbol, market);
  const hstechProxy = isHstechIndex(normalized, market);
  if (!hstechProxy || Date.now() >= hstechCooldownUntil) {
    const bars = parseBars(await fetchChart(toYahooSymbol(normalized, market), interval, range));
    if (bars.length > 0) return bars;
  }
  if (hstechProxy) {
    const proxyBars = parseBars(await fetchChart(HSTECH_PROXY_SYMBOL, interval, range));
    if (proxyBars.length > 0) return proxyBars;
  }
  if (isSecondaryFallbackEnabled()) {
    return fetchSecondaryCandlesticks(normalized, market, timeframe);
  }
  return [];
}

export async function candlesticks(symbol: string, market: ChartMarket, timeframe: Timeframe): Promise<Candlestick[]> {
  if (!Object.hasOwn(HISTORY, timeframe)) throw new Error(`Unsupported timeframe: ${timeframe}`);
  const { interval, range } = HISTORY[timeframe];
  return fetchBarsWithHstechFallback(symbol, market, interval, range, timeframe);
}

export async function quote(symbol: string, market: ChartMarket): Promise<Quote | null> {
  const normalized = normalizeSymbol(symbol, market);
  const hstechProxy = isHstechIndex(normalized, market);
  if (!hstechProxy || Date.now() >= hstechCooldownUntil) {
    // A one-session chart supplies previous close relative to the current session, not a year ago.
    const chart = await fetchChart(toYahooSymbol(normalized, market), '1d', '1d');
    const result = parseQuote(chart, normalized, market);
    if (result) return result;
  }
  if (hstechProxy) {
    // Yahoo does not consistently serve this index. Use the ETF's actual price and
    // previous close together, never a mixture of ETF and index levels.
    const fallback = parseQuote(await fetchChart(HSTECH_PROXY_SYMBOL, '1d', '1d'), normalized, market);
    if (fallback) return { ...fallback, sourceSymbol: HSTECH_PROXY_SYMBOL };
  }
  if (isSecondaryFallbackEnabled()) {
    return fetchSecondaryQuote(normalized, market);
  }
  return null;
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
  const normalized = normalizeSymbol(symbol, market);
  const hstechProxy = isHstechIndex(normalized, market);
  if (!hstechProxy || Date.now() >= hstechCooldownUntil) {
    const bars = parseBars(await fetchChart(toYahooSymbol(normalized, market), '5m', '1mo'));
    if (bars.length > 0 || !hstechProxy) return bars;
  }
  return parseBars(await fetchChart(HSTECH_PROXY_SYMBOL, '5m', '1mo'));
}
