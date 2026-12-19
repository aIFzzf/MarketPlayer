import { getCandlesticks, getQuote, getSecurityInfo } from './index';
import { ChartMarket, Timeframe } from './types';
import { calculateTechnicalIndicators } from '../indicators';
import { getBenchmarkDisplay, getMarketClassification } from './benchmarks';
import { resolveChineseName } from './names';
import { normalizeSymbol } from './symbol';

/** A chart remains usable when optional quote or share-capital metadata is unavailable. */
export async function getMarketAnalysis(symbol: string, market: ChartMarket, timeframe: Timeframe) {
  const [candlesticks, quote, security] = await Promise.all([
    getCandlesticks(symbol, market, timeframe),
    getQuote(symbol, market).catch(() => null),
    getSecurityInfo(symbol, market).catch(() => null),
  ]);
  const normalized = normalizeSymbol(symbol, market);
  const nameCn = await resolveChineseName(normalized, market, security?.nameCn).catch(() => null);
  const shares = security && security.circulatingShares > 0 ? security.circulatingShares : undefined;
  const display = getBenchmarkDisplay(normalized, market);
  return {
    symbol, market, ...getMarketClassification(symbol, market),
    ...(nameCn ? { nameCn } : {}),
    ...(security?.nameEn ? { nameEn: security.nameEn } : {}),
    ...(display ? { display } : {}), timeframe, candlesticks, quote, ...(shares ? { circulatingShares: shares } : {}),
    changePct: quote?.prevClose && quote.prevClose > 0 ? (quote.price / quote.prevClose - 1) * 100 : null,
    ...calculateTechnicalIndicators(candlesticks, shares),
  };
}
