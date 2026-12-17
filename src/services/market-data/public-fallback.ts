import axios from 'axios';
import { logger } from '../../utils/logger';
import { normalizeSymbol } from './symbol';
import { Candlestick, ChartMarket, Quote, Timeframe } from './types';

const CHART_URL = 'https://query1.finance.yahoo.com/v8/finance/chart/';
const HSTECH_PROXY_SYMBOL = '3033.HK';
const HSTECH_COOLDOWN_MS = 60 * 60 * 1000;
const HISTORY: Record<Timeframe, { interval: string; range: string }> = {
  '1d': { interval: '1d', range: '2y' },
  '1w': { interval: '1wk', range: '10y' },
  '1m': { interval: '1mo', range: 'max' },
};

let hstechCooldownUntil = 0;

export function resetPublicFallbackCooldownsForTests(): void {
  hstechCooldownUntil = 0;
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

async function fetchChart(symbol: string, interval: string, range: string): Promise<YahooChart | null> {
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
  const bars = new Map<number, Candlestick>();
  chart.timestamp.forEach((timestamp, i) => {
    const open = values.open?.[i], high = values.high?.[i], low = values.low?.[i], close = values.close?.[i];
    const volume = values.volume?.[i];
    // Yahoo leaves null holes for suspended/non-trading sessions. Never turn them into prices.
    if (!finite(timestamp) || timestamp <= 0 || !finite(open) || !finite(high) || !finite(low) || !finite(close)
      || high < low || open < low || open > high || close < low || close > high) return;
    if (volume != null && (!finite(volume) || volume < 0)) return;
    // Live Yahoo responses may repeat a session. Keep the last valid revision,
    // before indicators/cache consumers see it; v4 requires strictly increasing times.
    bars.set(timestamp, { timestamp, open, high, low, close, volume: volume ?? 0 });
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
    const bars = parseBars(await fetchChart(toYahooSymbol(normalized, market), interval, range));
    if (bars.length > 0 || !hstechProxy) return bars;
  }
  return parseBars(await fetchChart(HSTECH_PROXY_SYMBOL, interval, range));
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
    const chart = await fetchChart(toYahooSymbol(normalized, market), '1d', '1d');
    const result = parseQuote(chart, normalized, market);
    if (result || !hstechProxy) return result;
  }
  // Yahoo does not consistently serve this index. Use the ETF's actual price and
  // previous close together, never a mixture of ETF and index levels.
  const fallback = parseQuote(await fetchChart(HSTECH_PROXY_SYMBOL, '1d', '1d'), normalized, market);
  return fallback ? { ...fallback, sourceSymbol: HSTECH_PROXY_SYMBOL } : null;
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
