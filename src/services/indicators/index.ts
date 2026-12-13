import { getCandlesticks, getSecurityInfo, normalizeSymbol, ChartMarket, Timeframe } from '../market-data';
import { logger } from '../../utils/logger';
import { calculateMACD } from './macd';
import { calculateChartChipDistribution } from './chip-distribution';
import { calculateRSI } from './rsi';
import { calculateMA, calculateBollingerBands } from './ma-boll';
import { calculateEMA } from './ema';
import { calculateKDJ } from './kdj';
import { scoreSymbolTechnicals } from './composite-scorer';
import { Candlestick } from '../market-data/types';

export * from './macd';
export * from './chip-distribution';
export * from './rsi';
export * from './ma-boll';
export * from './ema';
export * from './kdj';
export * from './composite-scorer';

export function calculateTechnicalIndicators(bars: readonly Candlestick[], circulatingShares?: number) {
  const indicators = {
    macd: calculateMACD(bars),
    chipDistribution: calculateChartChipDistribution(bars, circulatingShares),
    rsi: calculateRSI(bars),
    ma: calculateMA(bars),
    ema: calculateEMA(bars),
    kdj: calculateKDJ(bars),
    bollinger: calculateBollingerBands(bars),
  };
  return { ...indicators, technicalSignal: scoreSymbolTechnicals({ bars, ...indicators }) };
}

export async function analyzeSymbolIndicators(symbol: string, market: ChartMarket, timeframe: Timeframe = '1d') {
  const [bars, info] = await Promise.all([
    getCandlesticks(symbol, market, timeframe),
    getSecurityInfo(symbol, market).catch(error => {
      logger.warn(`Share data unavailable for ${symbol}; using volume-weighted chip profile`, error);
      return null;
    }),
  ]);
  return {
    symbol: normalizeSymbol(symbol, market), market, timeframe, bars,
    ...calculateTechnicalIndicators(bars, info?.circulatingShares && info.circulatingShares > 0 ? info.circulatingShares : undefined),
  };
}
