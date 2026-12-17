import { ChartMarket } from '../../types/market';
import { logger } from '../../utils/logger';
import { calculateEMA } from '../indicators/ema';
import { calculateKDJ } from '../indicators/kdj';
import { calculateMACD } from '../indicators/macd';
import { calculateRSI } from '../indicators/rsi';
import { candlesticks } from '../market-data/public-fallback';
import { normalizeSymbol } from '../market-data/symbol';
import type { Candlestick } from '../market-data/types';

export type AssetClass = 'us_equity' | 'commodity' | 'hk_equity' | 'crypto' | 'bond_cash';

export interface DiscoveryInstrument {
  symbol: string;
  market: ChartMarket;
  assetClass: AssetClass;
  role: 'core' | 'defensive_cash' | 'defensive_hedge' | 'commodity_trend' | 'swing' | 'news_catalyst';
  preferredSleeve: 'long_term' | 'short_term' | 'both';
  sector?: string;
}

export interface DiscoveredCandidate {
  symbol: string;
  market: ChartMarket;
  assetClass: AssetClass;
  sleeveFit: 'long_term' | 'short_term' | 'both';
  score: number;
  price: number;
  changePct: number;
  reason: string;
  held: boolean;
}

export interface ScanBatchOptions {
  heldInstruments?: readonly { symbol: string; market: ChartMarket }[];
  macroRegime?: 'expansion' | 'neutral' | 'defensive' | null;
  cycleIndex?: number;
  equitySliceSize?: number;
  newsCatalysts?: readonly DiscoveryInstrument[];
}

export interface ScoreCandidateOptions {
  macroRegime?: 'expansion' | 'neutral' | 'defensive' | null;
  held?: boolean;
}

export interface ScanOpportunitiesOptions extends ScanBatchOptions {
  fetchCandlesticks?: (symbol: string, market: ChartMarket, timeframe: '1d') => Promise<Candlestick[]>;
  cacheTtlMs?: number;
  includeNewsCatalysts?: boolean;
  topN?: number;
  nowMs?: number;
}

export interface ScanOpportunitiesResult {
  batch: DiscoveryInstrument[];
  barsByKey: Map<string, Candlestick[]>;
  candidates: DiscoveredCandidate[];
  warnings: string[];
}

export const KLINE_CACHE_TTL_MS = 10 * 60_000; // 10 minutes
const DEFAULT_EQUITY_SLICE_SIZE = 14;
const DEFAULT_TOP_N = 15;

const COMMODITY_ETFS = new Set([
  'GLD',
  'SLV',
  'USO',
  'CPER',
  'URA',
  'DBC',
  'XLE',
  'UNG',
  'PDBC',
  'GDX',
]);

const BOND_CASH_ETFS = new Set([
  'SGOV',
  'TLT',
  'SHY',
  'IEF',
  'BIL',
  'AGG',
  'BND',
]);

export function classifyAssetClass(symbol: string, market: ChartMarket): AssetClass {
  const upper = symbol.trim().toUpperCase();
  const base = upper.replace(/\.US$/i, '');

  if (market === 'commodity' || /^[A-Z]{1,5}=F$/.test(upper) || COMMODITY_ETFS.has(base)) {
    return 'commodity';
  }
  if (BOND_CASH_ETFS.has(base)) {
    return 'bond_cash';
  }
  if (market === 'btc' || market === 'crypto' || /-USD$/i.test(upper)) {
    return 'crypto';
  }
  if (market === 'hk' || /\.HK$/i.test(upper)) {
    return 'hk_equity';
  }
  return 'us_equity';
}

export function scannerInstrumentKey(symbol: string, market: ChartMarket): string {
  return `${market}:${normalizeSymbol(symbol, market)}`;
}

/**
 * Broad, institutional-grade Multi-Asset Discovery Pool covering:
 * - US Equities (mega-cap tech/AI, financials, energy, healthcare, industrials, sector ETFs)
 * - Commodities (gold, silver, crude oil, copper, uranium, broad commodities futures & ETFs)
 * - Defensive Bond/Cash ETFs
 * - HK & Crypto opportunistic leaders
 */
export const DISCOVERY_POOL: readonly DiscoveryInstrument[] = [
  // Defensive Cash & Hedge Anchors (always eligible for macro allocation)
  { symbol: 'SGOV.US', market: 'us', assetClass: 'bond_cash', role: 'defensive_cash', preferredSleeve: 'long_term', sector: 'Treasury Bills' },
  { symbol: 'TLT.US', market: 'us', assetClass: 'bond_cash', role: 'defensive_hedge', preferredSleeve: 'long_term', sector: 'Long Treasury' },

  // Commodities: Futures & Liquid Commodity ETFs
  { symbol: 'GC=F', market: 'commodity', assetClass: 'commodity', role: 'defensive_hedge', preferredSleeve: 'both', sector: 'Gold Futures' },
  { symbol: 'GLD.US', market: 'us', assetClass: 'commodity', role: 'commodity_trend', preferredSleeve: 'long_term', sector: 'Gold ETF' },
  { symbol: 'SI=F', market: 'commodity', assetClass: 'commodity', role: 'commodity_trend', preferredSleeve: 'both', sector: 'Silver Futures' },
  { symbol: 'SLV.US', market: 'us', assetClass: 'commodity', role: 'commodity_trend', preferredSleeve: 'both', sector: 'Silver ETF' },
  { symbol: 'CL=F', market: 'commodity', assetClass: 'commodity', role: 'commodity_trend', preferredSleeve: 'both', sector: 'WTI Crude Oil' },
  { symbol: 'USO.US', market: 'us', assetClass: 'commodity', role: 'commodity_trend', preferredSleeve: 'short_term', sector: 'Crude Oil ETF' },
  { symbol: 'HG=F', market: 'commodity', assetClass: 'commodity', role: 'commodity_trend', preferredSleeve: 'both', sector: 'Copper Futures' },
  { symbol: 'CPER.US', market: 'us', assetClass: 'commodity', role: 'commodity_trend', preferredSleeve: 'long_term', sector: 'Copper ETF' },
  { symbol: 'URA.US', market: 'us', assetClass: 'commodity', role: 'commodity_trend', preferredSleeve: 'both', sector: 'Uranium' },
  { symbol: 'DBC.US', market: 'us', assetClass: 'commodity', role: 'commodity_trend', preferredSleeve: 'long_term', sector: 'Broad Commodities' },
  { symbol: 'XLE.US', market: 'us', assetClass: 'commodity', role: 'commodity_trend', preferredSleeve: 'both', sector: 'Energy Sector' },

  // US Equities: Broad Index & Mega-Cap Tech/AI Leaders (ordered so slice 0 covers primary benchmarks & leaders)
  { symbol: 'SPY.US', market: 'us', assetClass: 'us_equity', role: 'core', preferredSleeve: 'long_term', sector: 'US Broad Index' },
  { symbol: 'QQQ.US', market: 'us', assetClass: 'us_equity', role: 'core', preferredSleeve: 'both', sector: 'Nasdaq 100' },
  { symbol: 'NVDA.US', market: 'us', assetClass: 'us_equity', role: 'core', preferredSleeve: 'both', sector: 'AI Semiconductors' },
  { symbol: 'AAPL.US', market: 'us', assetClass: 'us_equity', role: 'core', preferredSleeve: 'long_term', sector: 'Mega-Cap Tech' },
  { symbol: 'MSFT.US', market: 'us', assetClass: 'us_equity', role: 'core', preferredSleeve: 'long_term', sector: 'Cloud & AI' },
  { symbol: 'META.US', market: 'us', assetClass: 'us_equity', role: 'core', preferredSleeve: 'both', sector: 'Digital Platforms' },
  { symbol: 'AMZN.US', market: 'us', assetClass: 'us_equity', role: 'core', preferredSleeve: 'both', sector: 'Cloud & Commerce' },
  { symbol: 'GOOGL.US', market: 'us', assetClass: 'us_equity', role: 'core', preferredSleeve: 'long_term', sector: 'Search & AI' },
  { symbol: 'TSLA.US', market: 'us', assetClass: 'us_equity', role: 'swing', preferredSleeve: 'short_term', sector: 'EV & Autonomy' },
  { symbol: 'AMD.US', market: 'us', assetClass: 'us_equity', role: 'swing', preferredSleeve: 'both', sector: 'Semiconductors' },
  { symbol: 'AVGO.US', market: 'us', assetClass: 'us_equity', role: 'core', preferredSleeve: 'both', sector: 'AI Networking' },
  { symbol: 'TSM.US', market: 'us', assetClass: 'us_equity', role: 'core', preferredSleeve: 'both', sector: 'Foundry' },
  { symbol: 'PLTR.US', market: 'us', assetClass: 'us_equity', role: 'swing', preferredSleeve: 'short_term', sector: 'AI Software' },
  { symbol: 'ORCL.US', market: 'us', assetClass: 'us_equity', role: 'core', preferredSleeve: 'long_term', sector: 'Enterprise Cloud' },
  { symbol: 'NFLX.US', market: 'us', assetClass: 'us_equity', role: 'swing', preferredSleeve: 'both', sector: 'Streaming' },
  { symbol: 'COIN.US', market: 'us', assetClass: 'us_equity', role: 'swing', preferredSleeve: 'short_term', sector: 'Crypto Exchange' },

  // US Equities: Financials, Energy, Healthcare, Industrials & Sector ETFs
  { symbol: 'JPM.US', market: 'us', assetClass: 'us_equity', role: 'core', preferredSleeve: 'long_term', sector: 'Financials' },
  { symbol: 'GS.US', market: 'us', assetClass: 'us_equity', role: 'swing', preferredSleeve: 'both', sector: 'Investment Banking' },
  { symbol: 'XOM.US', market: 'us', assetClass: 'us_equity', role: 'core', preferredSleeve: 'long_term', sector: 'Integrated Oil' },
  { symbol: 'CVX.US', market: 'us', assetClass: 'us_equity', role: 'core', preferredSleeve: 'long_term', sector: 'Integrated Oil' },
  { symbol: 'LLY.US', market: 'us', assetClass: 'us_equity', role: 'core', preferredSleeve: 'long_term', sector: 'Pharma & GLP-1' },
  { symbol: 'COST.US', market: 'us', assetClass: 'us_equity', role: 'core', preferredSleeve: 'long_term', sector: 'Consumer Staples' },
  { symbol: 'CAT.US', market: 'us', assetClass: 'us_equity', role: 'core', preferredSleeve: 'both', sector: 'Industrials' },
  { symbol: 'LMT.US', market: 'us', assetClass: 'us_equity', role: 'core', preferredSleeve: 'long_term', sector: 'Defense' },
  { symbol: 'SMH.US', market: 'us', assetClass: 'us_equity', role: 'core', preferredSleeve: 'both', sector: 'Semiconductor ETF' },
  { symbol: 'XLF.US', market: 'us', assetClass: 'us_equity', role: 'core', preferredSleeve: 'long_term', sector: 'Financials ETF' },
  { symbol: 'XLK.US', market: 'us', assetClass: 'us_equity', role: 'core', preferredSleeve: 'long_term', sector: 'Tech Sector ETF' },

  // HK & Crypto Opportunistic Symbols
  { symbol: '700.HK', market: 'hk', assetClass: 'hk_equity', role: 'core', preferredSleeve: 'both', sector: 'HK Tech' },
  { symbol: '3033.HK', market: 'hk', assetClass: 'hk_equity', role: 'swing', preferredSleeve: 'short_term', sector: 'HK Tech ETF' },
  { symbol: '9988.HK', market: 'hk', assetClass: 'hk_equity', role: 'swing', preferredSleeve: 'both', sector: 'HK E-Commerce' },
  { symbol: '3690.HK', market: 'hk', assetClass: 'hk_equity', role: 'swing', preferredSleeve: 'short_term', sector: 'HK Local Services' },
  { symbol: '1211.HK', market: 'hk', assetClass: 'hk_equity', role: 'swing', preferredSleeve: 'both', sector: 'HK EV' },
  { symbol: 'BTC-USD', market: 'btc', assetClass: 'crypto', role: 'swing', preferredSleeve: 'short_term', sector: 'Bitcoin' },
  { symbol: 'ETH-USD', market: 'crypto', assetClass: 'crypto', role: 'swing', preferredSleeve: 'short_term', sector: 'Ethereum' },
];

const DISCOVERY_BY_KEY = new Map<string, DiscoveryInstrument>();
for (const item of DISCOVERY_POOL) {
  DISCOVERY_BY_KEY.set(scannerInstrumentKey(item.symbol, item.market), item);
}

export function lookupDiscoveryInstrument(symbol: string, market: ChartMarket): DiscoveryInstrument | undefined {
  try {
    return DISCOVERY_BY_KEY.get(scannerInstrumentKey(symbol, market));
  } catch {
    return undefined;
  }
}

/**
 * In-process 10-minute K-line cache used during live scans so rotating multi-asset
 * cycles finish in <10s without triggering Yahoo Finance rate limits.
 */
interface KlineCacheEntry {
  bars: Candlestick[];
  fetchedAtMs: number;
}

const liveKlineCache = new Map<string, KlineCacheEntry>();

export function clearScannerKlineCache(): void {
  liveKlineCache.clear();
}

function inferMarketForRawSymbol(raw: string): ChartMarket | null {
  const upper = raw.trim().toUpperCase();
  if (!upper || upper.length > 16) return null;
  if (/^[A-Z]{1,5}=F$/.test(upper)) return 'commodity';
  if (/^BTC(-USD)?$/.test(upper)) return 'btc';
  if (/^(ETH|SOL|BNB|XRP|DOGE|ADA|AVAX)(-USD)?$/.test(upper)) return 'crypto';
  if (/^\d{1,5}\.HK$|^HK\.\d{1,5}$/.test(upper)) return 'hk';
  if (/^[A-Z]{1,5}(\.US)?$/.test(upper)) return 'us';
  return null;
}

/**
 * Optionally pull recently mentioned liquid tickers from PostgreSQL `news_items`
 * (last 24h) so breaking catalysts can be autonomously scanned and traded.
 * Gracefully returns [] if DB is unavailable or mocked in tests.
 */
export async function loadDynamicNewsCatalysts(limit = 30, maxSymbols = 5): Promise<DiscoveryInstrument[]> {
  try {
    const { getRecentNews } = await import('../../db/queries');
    const items = await getRecentNews(limit);
    if (!Array.isArray(items) || items.length === 0) return [];

    const cutoffMs = Date.now() - 24 * 3600_000;
    const mentionCounts = new Map<string, { instrument: DiscoveryInstrument; count: number }>();

    for (const item of items) {
      const publishedMs = item.publishedAt ? new Date(item.publishedAt).getTime() : Date.now();
      if (Number.isFinite(publishedMs) && publishedMs < cutoffMs) continue;
      const symbols = Array.isArray(item.symbols) ? item.symbols : [];
      for (const rawSym of symbols) {
        if (typeof rawSym !== 'string') continue;
        const market = inferMarketForRawSymbol(rawSym);
        if (!market) continue;
        try {
          const norm = normalizeSymbol(rawSym, market);
          const key = `${market}:${norm}`;
          const existing = mentionCounts.get(key);
          if (existing) {
            existing.count += 1;
          } else {
            const known = DISCOVERY_BY_KEY.get(key);
            const instrument: DiscoveryInstrument = known ?? {
              symbol: norm,
              market,
              assetClass: classifyAssetClass(norm, market),
              role: 'news_catalyst',
              preferredSleeve: 'both',
              sector: 'News Catalyst',
            };
            mentionCounts.set(key, { instrument, count: 1 });
          }
        } catch {
          // Ignore malformed/non-tradable symbols
        }
      }
    }

    return [...mentionCounts.values()]
      .sort((a, b) => b.count - a.count)
      .slice(0, maxSymbols)
      .map(entry => entry.instrument);
  } catch (error) {
    logger.debug(`Dynamic news catalyst lookup skipped: ${error instanceof Error ? error.message : 'unavailable'}`);
    return [];
  }
}

/**
 * Selects an efficient per-cycle scan batch:
 * 1. All currently held instruments (so SL/TP & exits always have fresh bars)
 * 2. Core defensive anchors (`SGOV.US`, `GC=F`)
 * 3. Top macro-favored commodities (always scanning key futures + ETFs, rotating the rest)
 * 4. Rotating/prioritized slice of 12-16 US equities + HK/crypto opportunists
 * 5. Any dynamic breaking news catalysts
 */
export function selectScanBatch(options: ScanBatchOptions = {}): DiscoveryInstrument[] {
  const batchMap = new Map<string, DiscoveryInstrument>();
  const addInstrument = (inst: DiscoveryInstrument) => {
    const norm = normalizeSymbol(inst.symbol, inst.market);
    const key = `${inst.market}:${norm}`;
    if (!batchMap.has(key)) {
      batchMap.set(key, { ...inst, symbol: norm });
    }
  };

  // 1. Always include currently held instruments
  for (const held of options.heldInstruments ?? []) {
    try {
      const norm = normalizeSymbol(held.symbol, held.market);
      const known = DISCOVERY_BY_KEY.get(`${held.market}:${norm}`);
      addInstrument(known ?? {
        symbol: norm,
        market: held.market,
        assetClass: classifyAssetClass(norm, held.market),
        role: 'swing',
        preferredSleeve: 'both',
      });
    } catch {
      // Skip invalid held symbol
    }
  }

  // 2. Always include macro defensive anchors
  for (const anchorSym of ['SGOV.US', 'GC=F'] as const) {
    const found = DISCOVERY_POOL.find(item => item.symbol === anchorSym);
    if (found) addInstrument(found);
  }

  const cycleIndex = Math.max(0, Math.floor(options.cycleIndex ?? 0));

  // 3. Macro-favored commodities: always include core 5 (GC=F, CL=F, SI=F, SLV.US, HG=F) + rotating commodity slice
  const commodities = DISCOVERY_POOL.filter(item => item.assetClass === 'commodity');
  const priorityCommodities = options.macroRegime === 'defensive'
    ? ['GC=F', 'GLD.US', 'SI=F', 'SLV.US', 'CL=F', 'DBC.US']
    : ['GC=F', 'CL=F', 'SI=F', 'SLV.US', 'HG=F', 'XLE.US'];
  for (const sym of priorityCommodities) {
    const found = commodities.find(c => c.symbol === sym);
    if (found) addInstrument(found);
  }
  const extraCommodities = commodities.filter(c => !priorityCommodities.includes(c.symbol));
  if (extraCommodities.length > 0) {
    const rotStart = (cycleIndex * 2) % extraCommodities.length;
    for (let i = 0; i < Math.min(2, extraCommodities.length); i += 1) {
      addInstrument(extraCommodities[(rotStart + i) % extraCommodities.length]);
    }
  }

  // 4. Rotating/prioritized slice of US equities (default 14 per cycle)
  const usEquities = DISCOVERY_POOL.filter(item => item.assetClass === 'us_equity');
  const sliceSize = Math.min(usEquities.length, Math.max(8, options.equitySliceSize ?? DEFAULT_EQUITY_SLICE_SIZE));
  const equityStart = usEquities.length > 0 ? (cycleIndex * 6) % usEquities.length : 0;
  for (let i = 0; i < sliceSize; i += 1) {
    addInstrument(usEquities[(equityStart + i) % usEquities.length]);
  }

  // 5. HK & Crypto rotating slice (include 700.HK, 3033.HK, BTC-USD on cycle 0, rotate across all 7)
  const hkAndCrypto = DISCOVERY_POOL.filter(item => item.assetClass === 'hk_equity' || item.assetClass === 'crypto');
  const hkCryptoSlice = Math.min(hkAndCrypto.length, 4);
  const hkStart = hkAndCrypto.length > 0 ? (cycleIndex * 2) % hkAndCrypto.length : 0;
  // Always ensure at least one HK + one Crypto are scanned
  for (let i = 0; i < hkCryptoSlice; i += 1) {
    addInstrument(hkAndCrypto[(hkStart + i) % hkAndCrypto.length]);
  }
  const btc = hkAndCrypto.find(item => item.symbol === 'BTC-USD');
  if (btc) addInstrument(btc);

  // 6. Dynamic breaking news catalysts
  for (const catalyst of options.newsCatalysts ?? []) {
    addInstrument(catalyst);
  }

  return [...batchMap.values()];
}

function roundTwo(val: number): number {
  return Math.round(val * 100) / 100;
}

/**
 * Scores a single multi-asset candidate (0-100) using momentum, EMA20/120 trend,
 * RSI/KDJ/MACD setup, volatility-adjusted upside, and macro regime fit.
 */
export function scoreCandidate(
  instrument: DiscoveryInstrument,
  bars: readonly Candlestick[],
  options: ScoreCandidateOptions = {},
): DiscoveredCandidate | null {
  if (bars.length < 5) return null;
  const latest = bars[bars.length - 1];
  const prev = bars[bars.length - 2];
  if (!latest || !Number.isFinite(latest.close) || latest.close <= 0) return null;

  const changePct = prev && prev.close > 0 ? ((latest.close - prev.close) / prev.close) * 100 : 0;

  let score = 40; // Neutral baseline
  const signals: string[] = [];

  // 1. EMA20 / EMA120 Trend Structure (up to +24 / -15)
  const ema = calculateEMA(bars, [20, 120]);
  const ema20 = ema[20]?.latest?.value;
  const ema120 = ema[120]?.latest?.value;
  let longTermConfirmed = false;
  if (ema20 !== undefined && ema120 !== undefined) {
    longTermConfirmed = latest.close > ema120 || ema20 > ema120;
    if (latest.close > ema20 && ema20 > ema120) {
      score += 22;
      signals.push('多头趋势(Close>EMA20>EMA120)');
    } else if (longTermConfirmed) {
      score += 12;
      signals.push('长线趋势确认(站上EMA120)');
    } else {
      score -= 12;
      signals.push('弱于EMA120');
    }
  }

  // 2. Momentum (5d & 20d returns) + Volatility-Adjusted Upside (up to +18 / -10)
  const close5 = bars.length >= 6 ? bars[bars.length - 6].close : bars[0].close;
  const close20 = bars.length >= 21 ? bars[bars.length - 21].close : bars[0].close;
  const ret5 = close5 > 0 ? ((latest.close - close5) / close5) * 100 : 0;
  const ret20 = close20 > 0 ? ((latest.close - close20) / close20) * 100 : 0;

  // Estimate 14-day annualized-ish daily volatility (stdev of daily returns)
  const volLookback = Math.min(14, bars.length - 1);
  const dailyReturns: number[] = [];
  for (let i = bars.length - volLookback; i < bars.length; i += 1) {
    const cPrev = bars[i - 1]?.close;
    const cCurr = bars[i]?.close;
    if (cPrev && cPrev > 0 && cCurr && cCurr > 0) {
      dailyReturns.push((cCurr - cPrev) / cPrev);
    }
  }
  const meanRet = dailyReturns.length > 0 ? dailyReturns.reduce((s, r) => s + r, 0) / dailyReturns.length : 0;
  const variance = dailyReturns.length > 1
    ? dailyReturns.reduce((s, r) => s + (r - meanRet) ** 2, 0) / dailyReturns.length
    : 0;
  const dailyVolPct = Math.max(0.4, Math.sqrt(variance) * 100);
  const volAdjMomentum = (ret20 * 0.6 + ret5 * 0.4) / dailyVolPct;

  if (volAdjMomentum > 1.5) {
    score += 15;
    signals.push(`动量强劲(20日${ret20 >= 0 ? '+' : ''}${ret20.toFixed(1)}%)`);
  } else if (volAdjMomentum > 0.3) {
    score += 8;
  } else if (volAdjMomentum < -1.5) {
    score -= 8;
  }

  // 3. Technical Swing Setup: KDJ / RSI / MACD (up to +24 / -14)
  let shortTermBuySignal = false;
  if (bars.length >= 16) {
    const kdj = calculateKDJ(bars);
    const rsi = calculateRSI(bars, 14);
    const macd = calculateMACD(bars);

    const currKdj = kdj.series.at(-1);
    const prevKdj = kdj.series.at(-2);
    const currRsi = rsi.series.at(-1);
    const prevRsi = rsi.series.at(-2);
    const currMacd = macd.series.at(-1);
    const prevMacd = macd.series.at(-2);

    if (currKdj && prevKdj && currRsi && prevRsi && currMacd && prevMacd) {
      const kdjGolden = prevKdj.k <= prevKdj.d && currKdj.k > currKdj.d && currKdj.k < 65;
      const rsiTurnUp = (prevRsi.value < 38 || currRsi.value < 38) && currRsi.value > prevRsi.value;
      const macdGolden = currMacd.crossSignal === 'golden' && currRsi.value < 65;
      const macdBullish = macdGolden || (currMacd.histogram > 0 && currMacd.histogram > prevMacd.histogram);

      if (kdjGolden) {
        score += 12;
        shortTermBuySignal = true;
        signals.push(`KDJ金叉(K=${currKdj.k.toFixed(0)})`);
      }
      if (rsiTurnUp) {
        score += 10;
        shortTermBuySignal = true;
        signals.push(`RSI超卖拐头(${currRsi.value.toFixed(0)})`);
      }
      if (macdGolden) {
        score += 10;
        shortTermBuySignal = true;
        signals.push('MACD金叉');
      } else if (macdBullish && currKdj.k > currKdj.d && currRsi.value < 62) {
        score += 7;
        shortTermBuySignal = true;
        signals.push(`MACD动能增强(RSI=${currRsi.value.toFixed(0)})`);
      }

      // Penalize overbought / death cross
      if (currRsi.value > 72) {
        score -= 10;
        signals.push(`RSI偏热(${currRsi.value.toFixed(0)})`);
      }
      if (currMacd.crossSignal === 'death') {
        score -= 8;
      }
    }
  }

  // 4. Macro Regime Alignment Bonus
  if (options.macroRegime === 'defensive') {
    if (instrument.assetClass === 'commodity' || instrument.assetClass === 'bond_cash') {
      score += 8;
      signals.push('宏观防御顺风');
    }
  } else if (options.macroRegime === 'expansion') {
    if (instrument.assetClass === 'us_equity' || ['HG=F', 'CPER.US', 'CL=F', 'XLE.US'].includes(instrument.symbol)) {
      score += 5;
    }
  }

  // Clamp score to [0, 100]
  const clampedScore = Math.max(0, Math.min(100, Math.round(score)));

  // Determine sleeveFit
  let sleeveFit: DiscoveredCandidate['sleeveFit'];
  if (instrument.role === 'defensive_cash') {
    sleeveFit = 'long_term';
  } else if (longTermConfirmed && shortTermBuySignal) {
    sleeveFit = 'both';
  } else if (shortTermBuySignal) {
    sleeveFit = 'short_term';
  } else if (longTermConfirmed) {
    sleeveFit = instrument.preferredSleeve === 'short_term' ? 'both' : 'long_term';
  } else {
    sleeveFit = instrument.preferredSleeve;
  }

  const reason = signals.length > 0
    ? signals.slice(0, 3).join(' · ')
    : `价格 ${latest.close.toFixed(2)} (日涨跌 ${changePct >= 0 ? '+' : ''}${changePct.toFixed(2)}%)`;

  return {
    symbol: instrument.symbol,
    market: instrument.market,
    assetClass: instrument.assetClass,
    sleeveFit,
    score: clampedScore,
    price: roundTwo(latest.close),
    changePct: roundTwo(changePct),
    reason,
    held: Boolean(options.held),
  };
}

export function rankDiscoveredCandidates(
  instruments: readonly DiscoveryInstrument[],
  barsByKey: ReadonlyMap<string, Candlestick[]>,
  options: {
    macroRegime?: 'expansion' | 'neutral' | 'defensive' | null;
    heldKeys?: ReadonlySet<string>;
    topN?: number;
  } = {},
): DiscoveredCandidate[] {
  const scored: DiscoveredCandidate[] = [];
  for (const inst of instruments) {
    const key = scannerInstrumentKey(inst.symbol, inst.market);
    const bars = barsByKey.get(key);
    if (!bars || bars.length === 0) continue;
    const candidate = scoreCandidate(inst, bars, {
      macroRegime: options.macroRegime,
      held: options.heldKeys?.has(key) ?? false,
    });
    if (candidate) {
      scored.push(candidate);
    }
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.symbol.localeCompare(b.symbol);
  });

  const topN = options.topN ?? DEFAULT_TOP_N;
  return scored.slice(0, topN);
}

/**
 * Full autonomous scan helper: selects a multi-asset batch (US equities + commodities + HK/crypto
 * + optional news catalysts), fetches daily bars with a 10-min cache, and returns ranked opportunities.
 */
export async function scanOpportunities(
  options: ScanOpportunitiesOptions = {},
): Promise<ScanOpportunitiesResult> {
  const newsCatalysts = options.newsCatalysts
    ?? (options.includeNewsCatalysts !== false ? await loadDynamicNewsCatalysts() : []);

  const batch = selectScanBatch({
    heldInstruments: options.heldInstruments,
    macroRegime: options.macroRegime,
    cycleIndex: options.cycleIndex,
    equitySliceSize: options.equitySliceSize,
    newsCatalysts,
  });

  const fetcher = options.fetchCandlesticks ?? candlesticks;
  // Default to 10-min cache for live fetcher, disabled (0) when custom fetcher injected unless explicitly set
  const cacheTtlMs = options.cacheTtlMs ?? (options.fetchCandlesticks ? 0 : KLINE_CACHE_TTL_MS);
  const nowMs = options.nowMs ?? Date.now();

  const barsByKey = new Map<string, Candlestick[]>();
  const warnings: string[] = [];

  await Promise.all(
    batch.map(async item => {
      const key = scannerInstrumentKey(item.symbol, item.market);
      try {
        if (cacheTtlMs > 0) {
          const cached = liveKlineCache.get(key);
          if (cached && nowMs - cached.fetchedAtMs < cacheTtlMs) {
            barsByKey.set(key, cached.bars);
            return;
          }
        }
        const bars = await fetcher(item.symbol, item.market, '1d');
        if (bars.length > 0) {
          barsByKey.set(key, bars);
          if (cacheTtlMs > 0) {
            liveKlineCache.set(key, { bars, fetchedAtMs: nowMs });
          }
        } else {
          warnings.push(`未获取到 ${item.symbol} (${item.market}) 日线行情`);
        }
      } catch (error) {
        warnings.push(`获取 ${item.symbol} 日线失败: ${error instanceof Error ? error.message : 'unknown error'}`);
      }
    }),
  );

  const heldKeys = new Set<string>();
  for (const held of options.heldInstruments ?? []) {
    try {
      heldKeys.add(scannerInstrumentKey(held.symbol, held.market));
    } catch {
      // ignore invalid
    }
  }

  const candidates = rankDiscoveredCandidates(batch, barsByKey, {
    macroRegime: options.macroRegime,
    heldKeys,
    topN: options.topN ?? DEFAULT_TOP_N,
  });

  return { batch, barsByKey, candidates, warnings };
}
