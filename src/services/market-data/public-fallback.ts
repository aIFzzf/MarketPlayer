import axios from 'axios';
import { logger } from '../../utils/logger';
import { normalizeSymbol } from './symbol';
import { Candlestick, ChartMarket, Quote, Timeframe } from './types';

const YAHOO_CHART_HOSTS = ['query1.finance.yahoo.com', 'query2.finance.yahoo.com'] as const;
const YAHOO_BROWSER_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const EASTMONEY_KLINE_URL = 'https://push2his.eastmoney.com/api/qt/stock/kline/get';
const EASTMONEY_US_PREFIXES = ['105', '106', '107'] as const;
const EASTMONEY_COMMODITY_SECIDS: Record<string, string> = {
  'GC=F': '101.GC00Y',
  'SI=F': '101.SI00Y',
  'HG=F': '101.HG00Y',
  'CL=F': '102.CL00Y',
  'NG=F': '102.NG00Y',
};
const EASTMONEY_INDEX_SECIDS: Record<string, string> = {
  '^GSPC': '100.SPX',
  '^DJI': '100.DJIA',
  '^HSI': '100.HSI',
  '^HSTECH': '124.HSTECH',
  '000001.SS': '1.000001',
  '399001.SZ': '0.399001',
};
const EASTMONEY_INTERVAL_PARAMS: Record<string, { klt: number; lmt: number }> = {
  '1d': { klt: 101, lmt: 520 },
  '1wk': { klt: 102, lmt: 520 },
  '1mo': { klt: 103, lmt: 240 },
  '5m': { klt: 5, lmt: 520 },
};
const HSTECH_PROXY_SYMBOL = '3033.HK';
const HSTECH_COOLDOWN_MS = 60 * 60 * 1000;
const HISTORY: Record<Timeframe, { interval: string; range: string }> = {
  '1d': { interval: '1d', range: '2y' },
  '1w': { interval: '1wk', range: '10y' },
  '1m': { interval: '1mo', range: 'max' },
};

let hstechCooldownUntil = 0;
const eastmoneyUsSecidCache = new Map<string, string>();

export function resetPublicFallbackCooldownsForTests(): void {
  hstechCooldownUntil = 0;
  eastmoneyUsSecidCache.clear();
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

interface YahooFetchResult {
  chart: YahooChart | null;
  failed: boolean;
}

interface EastmoneyKlineResponse {
  rc?: number;
  data?: {
    preKPrice?: number;
    klines?: unknown;
  } | null;
}

async function fetchChart(symbol: string, interval: string, range: string): Promise<YahooFetchResult> {
  let lastError: unknown;
  for (const host of YAHOO_CHART_HOSTS) {
    try {
      const { data } = await axios.get<YahooResponse>(`https://${host}/v8/finance/chart/${encodeURIComponent(symbol)}`, {
        params: { interval, range },
        timeout: 8000,
        headers: { 'User-Agent': YAHOO_BROWSER_USER_AGENT, Accept: 'application/json' },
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
      lastError = error;
    }
  }
  logger.warn(`Yahoo chart unavailable for ${symbol}: ${lastError instanceof Error ? lastError.message : 'Request failed'}`);
  return { chart: null, failed: true };
}

function eastmoneyCandidateSecids(normalized: string, market: ChartMarket): string[] {
  if (market === 'hk') return [`116.${normalized.slice(0, -3).padStart(5, '0')}`];
  if (market === 'a') return [`${normalized.endsWith('.SH') ? '1' : '0'}.${normalized.slice(0, 6)}`];
  if (market === 'commodity') return EASTMONEY_COMMODITY_SECIDS[normalized] ? [EASTMONEY_COMMODITY_SECIDS[normalized]] : [];
  if (market === 'index') return EASTMONEY_INDEX_SECIDS[normalized] ? [EASTMONEY_INDEX_SECIDS[normalized]] : [];
  if (market === 'us') {
    const ticker = normalized.replace(/\.US$/, '').replace(/\./g, '_');
    const all = EASTMONEY_US_PREFIXES.map(prefix => `${prefix}.${ticker}`);
    const cached = eastmoneyUsSecidCache.get(normalized);
    return cached ? [cached, ...all.filter(secid => secid !== cached)] : all;
  }
  return [];
}

function parseEastmoneyTimestamp(rawDate: string): number {
  const trimmed = rawDate.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return Math.floor(Date.parse(`${trimmed}T00:00:00Z`) / 1000);
  }
  if (/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}$/.test(trimmed)) {
    return Math.floor(Date.parse(`${trimmed.replace(/\s+/, 'T')}:00+08:00`) / 1000);
  }
  return Number.NaN;
}

function parseEastmoneyKlines(rawKlines: unknown): Candlestick[] {
  if (!Array.isArray(rawKlines)) return [];
  const bars = new Map<number, Candlestick>();
  for (const entry of rawKlines) {
    if (typeof entry !== 'string') continue;
    const parts = entry.split(',');
    if (parts.length < 6) continue;
    const timestamp = parseEastmoneyTimestamp(parts[0]);
    const open = Number(parts[1]);
    const close = Number(parts[2]);
    const high = Number(parts[3]);
    const low = Number(parts[4]);
    const volume = Number(parts[5]);
    if (!finite(timestamp) || timestamp <= 0 || !finite(open) || !finite(high) || !finite(low) || !finite(close)
      || !finite(volume) || volume < 0 || high < low || open < low || open > high || close < low || close > high) {
      continue;
    }
    bars.set(timestamp, { timestamp, open, high, low, close, volume });
  }
  return [...bars.values()].sort((a, b) => a.timestamp - b.timestamp);
}

async function fetchEastmoneyKlines(
  normalized: string,
  market: ChartMarket,
  interval: string,
  forQuote = false,
): Promise<{ bars: Candlestick[]; preKPrice?: number }> {
  const intervalConfig = EASTMONEY_INTERVAL_PARAMS[interval];
  const secids = eastmoneyCandidateSecids(normalized, market);
  if (!intervalConfig || !secids.length) return { bars: [] };
  const lmt = forQuote ? 2 : intervalConfig.lmt;
  for (const secid of secids) {
    try {
      const { data } = await axios.get<EastmoneyKlineResponse>(EASTMONEY_KLINE_URL, {
        params: {
          secid,
          fields1: 'f1,f2,f3,f4,f5,f6',
          fields2: 'f51,f52,f53,f54,f55,f56,f57,f58',
          klt: intervalConfig.klt,
          fqt: 1,
          end: '20500101',
          lmt,
        },
        timeout: 8000,
        headers: { 'User-Agent': YAHOO_BROWSER_USER_AGENT, Accept: 'application/json' },
      });
      if (data?.rc !== 0 || !data.data) continue;
      const bars = parseEastmoneyKlines(data.data.klines);
      if (bars.length > 0) {
        if (market === 'us') eastmoneyUsSecidCache.set(normalized, secid);
        const preKPrice = finite(data.data.preKPrice) ? data.data.preKPrice : undefined;
        return { bars, preKPrice };
      }
    } catch {
      // Try next secid candidate.
    }
  }
  return { bars: [] };
}

async function fetchEastmoneyQuote(normalized: string, market: ChartMarket): Promise<Quote | null> {
  const { bars, preKPrice } = await fetchEastmoneyKlines(normalized, market, '1d', true);
  const latest = bars[bars.length - 1];
  if (!latest) return null;
  const prevClose = bars.length >= 2 ? bars[bars.length - 2].close : preKPrice;
  return {
    symbol: normalized,
    market,
    price: latest.close,
    timestamp: latest.timestamp,
    prevClose,
    open: latest.open,
    high: latest.high,
    low: latest.low,
    volume: latest.volume,
  };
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

async function fetchBarsWithHstechFallback(
  symbol: string,
  market: ChartMarket,
  interval: string,
  range: string,
): Promise<Candlestick[]> {
  const normalized = normalizeSymbol(symbol, market);
  const hstechProxy = isHstechIndex(normalized, market);
  if (!hstechProxy || Date.now() >= hstechCooldownUntil) {
    const primary = await fetchChart(toYahooSymbol(normalized, market), interval, range);
    const bars = parseBars(primary.chart);
    if (bars.length > 0) return bars;
    if (!hstechProxy) {
      if (primary.failed) return (await fetchEastmoneyKlines(normalized, market, interval)).bars;
      return bars;
    }
  }
  const proxy = await fetchChart(HSTECH_PROXY_SYMBOL, interval, range);
  const proxyBars = parseBars(proxy.chart);
  if (proxyBars.length > 0) return proxyBars;
  if (proxy.failed) {
    const eastmoney = await fetchEastmoneyKlines(normalized, market, interval);
    if (eastmoney.bars.length > 0) return eastmoney.bars;
  }
  return proxyBars;
}

export async function candlesticks(symbol: string, market: ChartMarket, timeframe: Timeframe): Promise<Candlestick[]> {
  if (!Object.hasOwn(HISTORY, timeframe)) throw new Error(`Unsupported timeframe: ${timeframe}`);
  const { interval, range } = HISTORY[timeframe];
  return fetchBarsWithHstechFallback(symbol, market, interval, range);
}

export async function quote(symbol: string, market: ChartMarket): Promise<Quote | null> {
  const normalized = normalizeSymbol(symbol, market);
  const hstechProxy = isHstechIndex(normalized, market);
  if (!hstechProxy || Date.now() >= hstechCooldownUntil) {
    // A one-session chart supplies previous close relative to the current session, not a year ago.
    const primary = await fetchChart(toYahooSymbol(normalized, market), '1d', '1d');
    const result = parseQuote(primary.chart, normalized, market);
    if (result) return result;
    if (!hstechProxy) {
      return primary.failed ? fetchEastmoneyQuote(normalized, market) : null;
    }
  }
  // Yahoo does not consistently serve this index. Use the ETF's actual price and
  // previous close together, never a mixture of ETF and index levels.
  const proxy = await fetchChart(HSTECH_PROXY_SYMBOL, '1d', '1d');
  const fallback = parseQuote(proxy.chart, normalized, market);
  if (fallback) return { ...fallback, sourceSymbol: HSTECH_PROXY_SYMBOL };
  if (proxy.failed) {
    const eastmoneyIndex = await fetchEastmoneyQuote(normalized, market);
    if (eastmoneyIndex) return eastmoneyIndex;
    const eastmoneyEtf = await fetchEastmoneyQuote(HSTECH_PROXY_SYMBOL, 'hk');
    if (eastmoneyEtf) return { ...eastmoneyEtf, symbol: normalized, market, sourceSymbol: HSTECH_PROXY_SYMBOL };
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
  return fetchBarsWithHstechFallback(symbol, market, '5m', '1mo');
}
