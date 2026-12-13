import { z } from 'zod';
import { getQuote } from '../../services/market-data';
import { getMarketClassification } from '../../services/market-data/benchmarks';
import { CHART_MARKETS } from '../../types/market';
import { getMarketAnalysis } from '../../services/market-data/analysis';
import { TradeError } from '../../services/trading';

const marketSchema = z.object({
  symbol: z.string().trim().min(1).max(32), market: z.enum(CHART_MARKETS),
});
const analysisSchema = marketSchema.extend({ timeframe: z.enum(['1d', '1w', '1m']).default('1d') });

export async function get_quote(params: z.infer<typeof marketSchema>) {
  const { symbol, market } = marketSchema.parse(params);
  const quote = await getQuote(symbol, market);
  if (!quote) throw new TradeError(503, 'Quote unavailable');
  return { ...quote, ...getMarketClassification(symbol, market), changePct: quote.prevClose && quote.prevClose > 0 ? (quote.price / quote.prevClose - 1) * 100 : null };
}

export async function get_market_analysis(params: z.input<typeof analysisSchema>) {
  const { symbol, market, timeframe } = analysisSchema.parse(params);
  return getMarketAnalysis(symbol, market, timeframe);
}
