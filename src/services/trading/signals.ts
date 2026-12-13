import { getActiveSignalForSymbol, getSignal, createSignal } from '../../db/queries';
import { transaction } from '../../db/postgres';
import { NewsItem, Signal } from '../../models/signal';
import { AnalysisResult, generateSignal } from '../ai/analyzer';

/** Shared news-to-signal creation, serialized per symbol to deduplicate workers. */
export async function createSignalFromAnalysis(newsItem: NewsItem, analysis: AnalysisResult): Promise<Signal | null> {
  const symbol = newsItem.symbols?.[0]?.trim();
  if (newsItem.market === 'macro' || !symbol) return null;
  const market = newsItem.market;
  return transaction(async client => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`signal:${market}:${symbol}`]);
    const existing = await getActiveSignalForSymbol(symbol, market);
    if (existing) {
      const signal = await getSignal(existing.id);
      if (signal) return signal;
    }
    const result = await generateSignal(newsItem, analysis);
    if (!result) return null;
    const signal = await createSignal({ newsItemId: newsItem.id, symbol, market,
      research: result.research && { ...result.research, source: newsItem.source },
      direction: result.direction, confidence: result.confidence,
      suggestedPositionPct: result.suggestedPositionPct, reasoning: result.reasoning,
      stopLossPct: result.stopLossPct, takeProfitPct: result.takeProfitPct,
      expiresAt: new Date(Date.now() + 15 * 60 * 1000) });
    return signal;
  });
}
