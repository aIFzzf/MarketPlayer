import { createHash, randomUUID } from 'crypto';
import { z } from 'zod';
import { getUserById, getWatchlist } from '../../db/queries';
import { CHART_MARKETS } from '../../types/market';
import { getCandlesticks } from '../market-data';
import { normalizeSymbol } from '../market-data/symbol';
import { publishTradingEvent } from '../notification/events';
import { createNotificationPayload } from '../notification/payload';
import { DeliveryResults } from '../notification/types';
import { calculateBacktestIndicators, evaluateStrategy, quantStrategySchema, validateBars } from './backtest';

const scanSymbolSchema = z.object({
  symbol: z.string().trim().min(1).max(32), market: z.enum(CHART_MARKETS),
}).strict().transform((item, context) => {
  try { return { ...item, symbol: normalizeSymbol(item.symbol, item.market) }; }
  catch {
    context.addIssue({ code: 'custom', path: ['symbol'], message: 'Invalid symbol for market' });
    return z.NEVER;
  }
});

export const scanRequestSchema = z.object({
  strategy: quantStrategySchema,
  timeframe: z.enum(['1d', '1w', '1m']).default('1d'),
  // Optional explicit subset; each symbol carries its market to avoid ambiguous tickers.
  symbols: z.array(scanSymbolSchema).min(1).max(100).optional(),
}).strict();
export type ScanRequest = z.input<typeof scanRequestSchema>;
type ScanSymbol = z.output<typeof scanSymbolSchema>;
export interface ScanSignal extends ScanSymbol {
  id: string; source: 'watchlist_strategy'; side: 'entry' | 'exit'; direction: 'long' | 'short';
  timestamp: number; price: number; reasoning: string; requiresConfirmation: true; signalOnly: true;
}
export interface ScanResult extends ScanSymbol {
  status: 'signal' | 'no_signal' | 'insufficient_data' | 'duplicate' | 'error';
  signals: ScanSignal[];
  notifications?: DeliveryResults;
  error?: string;
}

// Process-local, bounded deduplication also claims concurrent scans before notification I/O.
// Restarting or scanning on another worker may repeat an alert, but can never execute it.
const published = new Map<string, number>();
function claimSignal(key: string, timestamp: number): boolean {
  const previous = published.get(key);
  if (previous !== undefined && previous >= timestamp) return false;
  published.delete(key);
  published.set(key, timestamp);
  if (published.size > 10000) published.delete(published.keys().next().value!);
  return true;
}

/** Alerts only. No deliveries, order tokens, execution queues or broker adapters are used. */
export async function scanWatchlistStrategy(userId: string, input: ScanRequest) {
  const request = scanRequestSchema.parse(input);
  const user = await getUserById(userId);
  if (!user?.isActive) throw new Error('Trading user unavailable');
  const items = request.symbols ?? await getWatchlist(userId);
  const unique = new Map(items.map(item => {
    const normalized = scanSymbolSchema.parse({ symbol: item.symbol, market: item.market });
    return [`${normalized.market}:${normalized.symbol}`, normalized] as const;
  }));
  const strategyKey = createHash('sha256').update(JSON.stringify(request.strategy)).digest('hex');
  const results: ScanResult[] = [];
  for (const item of unique.values()) {
    const result: ScanResult = { ...item, status: 'no_signal', signals: [] };
    results.push(result);
    try {
      const bars = await getCandlesticks(item.symbol, item.market, request.timeframe);
      validateBars(bars);
      if (bars.length < 2) { result.status = 'insufficient_data'; continue; }
      const indicators = calculateBacktestIndicators(bars), index = bars.length - 1;
      for (const side of ['entry', 'exit'] as const) {
        const group = side === 'entry' ? request.strategy : request.strategy.exit;
        // A persistent range/level is fresh only on its false-to-true transition.
        if (!group || !evaluateStrategy(group, index, bars, indicators) ||
            evaluateStrategy(group, index - 1, bars, indicators)) continue;
        const bar = bars[index];
        if (!claimSignal(JSON.stringify([userId, item.market, item.symbol, request.timeframe, strategyKey, side]), bar.timestamp)) {
          if (!result.signals.length) result.status = 'duplicate';
          continue;
        }
        const signal: ScanSignal = { ...item, id: randomUUID(), source: 'watchlist_strategy', side,
          direction: side === 'entry' ? 'long' : 'short', timestamp: bar.timestamp, price: bar.close,
          reasoning: `自选股策略 ${group.operator} 触发${side === 'entry' ? '入场' : '退出'}信号；仅供参考，需要手动预览并确认委托，不会自动下单。`,
          requiresConfirmation: true, signalOnly: true };
        result.signals.push(signal);
        result.status = 'signal';
        publishTradingEvent('signal', { signal, source: signal.source, requiresConfirmation: true, signalOnly: true }, userId);
        try {
          // The legacy pusher loads chat/queue transports; defer it until an alert is needed.
          const { pushNotification } = await import('../notification/pusher');
          const deliveries = await pushNotification(user, createNotificationPayload('signal',
            `MarketPlayer 策略信号 ${item.symbol} · 需确认`, signal.reasoning,
            { ...item, side, timeframe: request.timeframe, barTimestamp: bar.timestamp,
              source: signal.source, requiresConfirmation: true, signalOnly: true }), { channels: ['bark', 'email'] });
          result.notifications = deliveries;
        } catch { result.error = 'Notification unavailable'; }
      }
    } catch { result.status = 'error'; result.error = 'Market data or strategy unavailable'; }
  }
  return { signalOnly: true as const, requiresConfirmation: true as const, timeframe: request.timeframe,
    scannedCount: results.length, signalCount: results.reduce((sum, item) => sum + item.signals.length, 0), results };
}
