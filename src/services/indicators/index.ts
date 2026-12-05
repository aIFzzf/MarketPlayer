import { getCandlesticks, getSecurityInfo, normalizeSymbol, ChartMarket, Timeframe } from '../market-data';
import { logger } from '../../utils/logger';
import { calculateMACD } from './macd';
import { calculateChartChipDistribution } from './chip-distribution';

export * from './macd';
export * from './chip-distribution';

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
    macd: calculateMACD(bars),
    chipDistribution: calculateChartChipDistribution(bars, info?.circulatingShares && info.circulatingShares > 0 ? info.circulatingShares : undefined),
  };
}
