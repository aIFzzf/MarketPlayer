import decisionRouter from './decisions';
import { archiveAnalysis } from '../../services/research/decisions';
import type { StockAISynthesis } from '../../services/ai/analyzer';
import macroRouter from './macro';
import { readJournal, saveJournalEntry } from '../../services/trading/journal';
import { recentEventsSql } from '../../services/news/event';
import type { NewsItem } from '../../models/signal';
import { workbenchNews } from '../../services/news/quality-filter';
import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { requireTradingAuth, AuthPayload } from '../auth';
import * as db from '../../db/queries';
import { query } from '../../db/postgres';
import { getMarketAnalysis } from '../../services/market-data/analysis';
import { getBenchmarks, getQuote, getCandlesticks } from '../../services/market-data';
import { buildDailyMarketReview, pushDailyMarketReview } from '../../services/market-data/daily-review';
import {
  buildPreMarketReport,
  getPreMarketSettings,
  listPreMarketReports,
  preMarketMarketSchema,
  preMarketSettingsUpdateSchema,
  pushPreMarketReport,
  resolveEffectiveStrategyPrompt,
  upsertPreMarketSettings,
} from '../../services/market-data/pre-market-report';
import { normalizeSymbol } from '../../services/market-data/symbol';
import { getBenchmarkDisplay, getMarketClassification } from '../../services/market-data/benchmarks';
import { resolveChineseName } from '../../services/market-data/names';
import { searchStocks } from '../../services/market-data/search';
import { analyzeNewsImpact } from '../../services/news/impact-analyzer';
import { CHART_MARKETS, ChartMarket } from '../../types/market';
import { getBrokerAdapter } from '../../services/broker';
import { config } from '../../config';
import { logger } from '../../utils/logger';
import { translateNewsItemsToChinese } from '../../services/news/translator';
import { notificationChannelsSchema, notificationSettingsSchema, safeNotificationSettings } from '../../services/notification/settings';
import { notificationRegistry } from '../../services/notification/registry';
import { createNotificationPayload } from '../../services/notification/payload';
import { directOrderSchema, orderOptionsSchema, placeDirectOrder, confirmDeliveryOrder, ignoreDelivery,
  cancelEntryOrder, closeProtection, TradeError } from '../../services/trading';

import { previewOrder } from '../../services/trading/order-preview';
import { getBacktestBars, getBacktestHub, getBacktestStrategyDetail } from '../../services/quant/backtest-hub';
import { resolveReconciliationOrder } from '../../services/trading/orders';
import {
  dualSleeveAutoStartSchema,
  dualSleeveRunSchema,
  getDualSleeveStatus,
  placeSleevePaperOrder,
  runDualSleevePaperCycle,
  sleevePaperOrderSchema,
  startDualSleeveAutoPaper,
  stopDualSleeveAutoPaper,
} from '../../services/quant/dual-sleeve-paper';

const router = Router();
router.use(['/market', '/trade'], requireTradingAuth);
router.use('/market', macroRouter);
router.use('/market/decisions', decisionRouter);
const marketQuery = z.object({ symbol: z.string().trim().min(1).max(32), market: z.enum(CHART_MARKETS) });
function chartSymbol(symbol: string, market: ChartMarket): string {
  try {
    const normalized = normalizeSymbol(symbol, market);
    return market === 'index' ? normalized : symbol;
  } catch {
    throw new TradeError(400, 'Invalid symbol for market');
  }
}
const idSchema = z.string().uuid();
const userId = (res: Response): string => (res.locals.auth as AuthPayload).userId;
const endpoint = (handler: (req: Request, res: Response) => Promise<void>) =>
  (req: Request, res: Response, next: NextFunction): void => { void handler(req, res).catch(next); };

router.get('/trade/journal', endpoint(async (req, res) => {
  res.set('Cache-Control', 'no-store').json(await readJournal(userId(res), req.query));
}));
router.post('/trade/journal/review', endpoint(async (req, res) => {
  const { summary } = await readJournal(userId(res), req.body);
  const { reviewExecution } = await import('../../services/ai/analyzer');
  res.set('Cache-Control', 'no-store').json(await reviewExecution(summary));
}));
router.put('/trade/journal/:id', endpoint(async (req, res) => {
  res.set('Cache-Control', 'no-store').json(await saveJournalEntry(userId(res), idSchema.parse(req.params.id), req.body));
}));

router.get('/trade/equity-history', endpoint(async (_req, res) => {
  const samples = await query(`SELECT b.broker, to_char(d.trading_day, 'YYYY-MM-DD') AS day,
    d.latest_equity::float8 AS equity, d.units_per_usd::float8 AS rate, d.currency, d.sampled_at
    FROM broker_accounts b LEFT JOIN daily_equity d
      ON d.account_id = b.id AND d.user_id = b.user_id AND d.broker = b.broker
      AND d.trading_day >= (NOW() AT TIME ZONE 'Asia/Shanghai')::date - 89
    WHERE b.user_id = $1 AND b.is_active AND b.broker IN ('longbridge','futu','binance')
    ORDER BY d.trading_day, b.broker, d.sampled_at DESC`, [userId(res)]);
  const benchmark = samples.some(row => row.day)
    ? await getCandlesticks('^GSPC', 'index', '1d').catch(() => []) : [];
  res.set('Cache-Control', 'no-store').json({ samples, benchmark: benchmark.slice(-100)
    .map(({ timestamp, close }) => ({ timestamp, close })) });
}));

router.get('/trade/signal-outcomes', endpoint(async (_req, res) => {
  const rows = await query(`SELECT s.id, s.symbol, s.market, s.direction, s.confidence, s.created_at, s.research,
    d.status AS delivery_status, s.evaluate_after, n.trigger_type AS event_type,
    EXISTS (SELECT 1 FROM orders f WHERE f.delivery_id = d.id AND f.user_id = d.user_id
      AND f.order_role = 'entry' AND (f.status = 'filled' OR f.filled_quantity > 0)) AS has_fill,
    COALESCE((SELECT jsonb_object_agg(o.horizon, jsonb_build_object('price', o.observed_price,
      'barTimestamp', o.observed_at, 'signedReturnPct', o.signed_return_pct,
      'benchmarkReturnPct', o.benchmark_return_pct, 'favorablePct', o.favorable_pct, 'adversePct', o.adverse_pct))
      FROM signal_outcomes o WHERE o.signal_id = s.id), '{}'::jsonb) AS outcomes
    FROM signals s JOIN signal_deliveries d ON d.signal_id = s.id
    LEFT JOIN news_items n ON n.id = s.news_item_id
    WHERE d.user_id = $1 AND s.research IS NOT NULL ORDER BY s.created_at DESC LIMIT 100`, [userId(res)]);
  res.set('Cache-Control', 'no-store').json(rows);
}));
router.get('/trade/market-review', endpoint(async (_req, res) => {
  res.set('Cache-Control', 'no-store').json(await buildDailyMarketReview());
}));
router.post('/trade/market-review/push', endpoint(async (_req, res) => {
  const user = await db.getUserById(userId(res));
  if (!user) throw new TradeError(404, 'User not found');
  const review = await buildDailyMarketReview();
  const results = await pushDailyMarketReview(user, review);
  res.set('Cache-Control', 'no-store').json({ review, results });
}));

router.get('/trade/pre-market/settings', endpoint(async (_req, res) => {
  const settings = await getPreMarketSettings(userId(res));
  res.set('Cache-Control', 'no-store').json(settings);
}));
router.put('/trade/pre-market/settings', endpoint(async (req, res) => {
  const input = preMarketSettingsUpdateSchema.parse(req.body);
  const settings = await upsertPreMarketSettings(userId(res), input);
  res.set('Cache-Control', 'no-store').json(settings);
}));
router.get('/trade/pre-market/report', endpoint(async (req, res) => {
  const market = preMarketMarketSchema.parse(req.query.market ?? 'hk');
  const override = typeof req.query.strategyPrompt === 'string' ? req.query.strategyPrompt.slice(0, 2000) : undefined;
  const settings = await getPreMarketSettings(userId(res));
  const strategyPrompt = resolveEffectiveStrategyPrompt(settings, market, override);
  const report = await buildPreMarketReport({ market, strategyPrompt });
  res.set('Cache-Control', 'no-store').json(report);
}));
router.post('/trade/pre-market/push', endpoint(async (req, res) => {
  const body = z.object({
    market: preMarketMarketSchema.default('hk'),
    strategyPrompt: z.string().trim().max(2000).optional(),
  }).strict().parse(req.body ?? {});
  const user = await db.getUserById(userId(res));
  if (!user) throw new TradeError(404, 'User not found');
  const settings = await getPreMarketSettings(user.id);
  const strategyPrompt = resolveEffectiveStrategyPrompt(settings, body.market, body.strategyPrompt);
  const report = await buildPreMarketReport({ market: body.market, strategyPrompt });
  const pushed = await pushPreMarketReport(user, report);
  res.set('Cache-Control', 'no-store').json(pushed);
}));
router.get('/trade/pre-market/history', endpoint(async (req, res) => {
  const market = req.query.market !== undefined ? preMarketMarketSchema.parse(req.query.market) : undefined;
  const limit = req.query.limit !== undefined ? Number(req.query.limit) : 15;
  const reports = await listPreMarketReports(userId(res), { market, limit: Number.isFinite(limit) ? limit : 15 });
  res.set('Cache-Control', 'no-store').json({ reports });
}));

router.get('/trade/notifications/settings', endpoint(async (_req, res) => {
  const user = await db.getUserById(userId(res));
  if (!user) throw new TradeError(404, 'User not found');
  res.set('Cache-Control', 'no-store').json(safeNotificationSettings(user));
}));
router.put('/trade/notifications/settings', endpoint(async (req, res) => {
  const settings = notificationSettingsSchema.parse(req.body);
  const user = await db.updateNotificationSettings(userId(res), settings);
  if (!user) throw new TradeError(404, 'User not found');
  res.set('Cache-Control', 'no-store').json(safeNotificationSettings(user));
}));
router.post('/trade/notifications/test', endpoint(async (req, res) => {
  const { channels } = z.object({ channels: notificationChannelsSchema.refine(value => value.length > 0, 'Select at least one channel').optional() }).strict().parse(req.body ?? {});
  const user = await db.getUserById(userId(res));
  if (!user) throw new TradeError(404, 'User not found');
  if (channels?.some(channel => !(user.notificationChannels ?? ['discord']).includes(channel))) {
    throw new TradeError(400, 'Selected channels must be enabled');
  }
  const payload = createNotificationPayload('news', 'MarketPlayer 测试通知', '通知渠道已连接。点击打开交易工作台。', { test: true });
  const results = await notificationRegistry.dispatch(user, payload, { channels, test: true });
  res.set('Cache-Control', 'no-store').json({ results });
}));

router.get('/market/candlesticks', endpoint(async (req, res) => {
  const { symbol, market, timeframe } = marketQuery.extend({ timeframe: z.enum(['1d', '1w', '1m']).default('1d') }).parse(req.query);
  res.json(await getMarketAnalysis(chartSymbol(symbol, market), market, timeframe));
}));
router.post('/market/analyze', endpoint(async (req, res) => {
  const { symbol, market, timeframe, includeAi } = marketQuery.extend({
    timeframe: z.enum(['1d', '1w', '1m']).default('1d'),
    includeAi: z.boolean().default(false),
  }).strict().parse(req.body);
  let normalized: string;
  try { normalized = normalizeSymbol(symbol, market); } catch {
    throw new TradeError(400, 'Invalid symbol for market');
  }
  const analysis = await getMarketAnalysis(normalized, market, timeframe);
  let aiSynthesis: StockAISynthesis = { status: 'skipped', reason: 'not_requested' };
  if (includeAi) {
    try {
      const { synthesizeStockAnalysis } = await import('../../services/ai/analyzer');
      aiSynthesis = await synthesizeStockAnalysis(analysis);
    } catch {
      aiSynthesis = { status: 'failed', reason: 'provider_unavailable' };
    }
  }
  const decisionId = await archiveAnalysis(userId(res), analysis, aiSynthesis).catch(() => null);
  res.set('Cache-Control', 'no-store').json({ ...analysis, aiSynthesis, decisionId });
}));
router.get('/market/quote', endpoint(async (req, res) => {
  const { symbol, market } = marketQuery.parse(req.query);
  const ticker = chartSymbol(symbol, market);
  const [quote, nameCn] = await Promise.all([
    getQuote(ticker, market),
    resolveChineseName(ticker, market).catch(() => null),
  ]);
  if (!quote) throw new TradeError(503, 'Quote unavailable');
  res.json({
    ...quote,
    ...getMarketClassification(ticker, market),
    ...(nameCn ? { nameCn } : {}),
    display: getBenchmarkDisplay(quote.symbol, market),
    changePct: quote.prevClose && quote.prevClose > 0 ? (quote.price / quote.prevClose - 1) * 100 : null,
  });
}));
router.get('/market/symbol-name', endpoint(async (req, res) => {
  const { symbol, market } = marketQuery.parse(req.query);
  let normalized: string;
  try { normalized = chartSymbol(symbol, market); } catch {
    res.json({ symbol: symbol.trim().toUpperCase(), market, nameCn: null });
    return;
  }
  const nameCn = await resolveChineseName(normalized, market).catch(() => null);
  res.json({ symbol: normalized, market, nameCn });
}));
router.get('/market/benchmarks', endpoint(async (_req, res) => {
  res.json(await getBenchmarks());
}));
router.get('/market/search', endpoint(async (req, res) => {
  const { q } = z.object({ q: z.string().trim().min(1).max(100) }).parse(req.query);
  res.set('Cache-Control', 'no-store').json(await searchStocks(q));
}));
router.get('/market/watchlist', endpoint(async (_req, res) => {
  const items = await db.getWatchlist(userId(res));
  const quotes = await Promise.allSettled(items.map(item => getQuote(item.symbol, item.market)));
  res.set('Cache-Control', 'no-store').json(items.map((item, index) => {
    const result = quotes[index];
    const quote = result.status === 'fulfilled' ? result.value : null;
    return { ...item, quote,
      changePct: quote?.prevClose && quote.prevClose > 0 ? (quote.price / quote.prevClose - 1) * 100 : null };
  }));
}));
router.post('/market/watchlist', endpoint(async (req, res) => {
  const data = marketQuery.extend({ alias: z.string().trim().max(64).nullable().optional() }).strict().parse(req.body);
  let symbol: string;
  try { symbol = normalizeSymbol(data.symbol, data.market); } catch {
    throw new TradeError(400, 'Invalid symbol for market');
  }
  if (symbol.length > 32) throw new TradeError(400, 'Normalized symbol exceeds 32 characters');
  const item = await db.upsertWatchlistItem(userId(res), { ...data, symbol });
  res.status(201).set('Cache-Control', 'no-store').json(item);
}));
router.delete('/market/watchlist/:id', endpoint(async (req, res) => {
  const removed = await db.deleteWatchlistItem(userId(res), idSchema.parse(req.params.id));
  if (!removed) throw new TradeError(404, 'Watchlist item not found');
  res.status(204).end();
}));
router.post('/market/news/refresh', endpoint(async (_req, res) => {
  // Load the ingestion queue only when a refresh is requested.
  const { triggerImmediateNewsRefresh } = await import('../../services/scheduler/news-fetcher');
  const result = await triggerImmediateNewsRefresh();
  const recentNews = (await translateNewsItemsToChinese(workbenchNews(await db.getRecentNews(150)))).map(item => ({
    ...item,
    impactAnalysis: analyzeNewsImpact(item),
  }));
  res.set('Cache-Control', 'no-store').json({ ...result, recentNews });
}));
router.get('/trade/overview', endpoint(async (_req, res) => {
  const id = userId(res);
  const fallbackSnapshot = {
    broker: config.PREFERRED_BROKER,
    totalAssets: 0,
    availableCash: 0,
    cashByCurrency: [],
    positions: [],
    totalPositionPct: 0,
    fetchedAt: new Date().toISOString(),
    source: 'fallback',
  };
  const [accountSnapshot, signals, deliveries, orders, protections, recentNews] = await Promise.all([
    getBrokerAdapter(config.PREFERRED_BROKER).getAccountSnapshotForOrder(id).catch((err) => {
      logger.warn(`trade/overview account snapshot fallback: ${err instanceof Error ? err.message : String(err)}`);
      return fallbackSnapshot;
    }),
    query('SELECT s.* FROM signals s WHERE EXISTS (SELECT 1 FROM signal_deliveries d WHERE d.signal_id = s.id AND d.user_id = $1) ORDER BY s.created_at DESC LIMIT 50', [id]),
    query('SELECT * FROM signal_deliveries WHERE user_id = $1 ORDER BY sent_at DESC LIMIT 50', [id]),
    query('SELECT * FROM orders WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50', [id]),
    db.getPositionProtections(id, 'active'),
    query<NewsItem>(recentEventsSql, [150]),
  ]);
  const enrichedNews = (await translateNewsItemsToChinese(workbenchNews(recentNews))).map(item => ({
    ...item,
    impactAnalysis: analyzeNewsImpact(item),
  }));
  res.set('Cache-Control', 'no-store').json({ accountSnapshot, signals, deliveries, orders, protections,
    recentNews: enrichedNews });
}));
router.post('/trade/orders/preview', endpoint(async (req, res) => {
  res.set('Cache-Control', 'no-store').json(await previewOrder(userId(res), directOrderSchema.parse(req.body)));
}));
router.post('/trade/orders', endpoint(async (req, res) => {
  res.status(201).json(await placeDirectOrder(userId(res), directOrderSchema.parse(req.body)));
}));
for (const action of ['confirm', 'adjust'] as const) {
  router.post(`/trade/deliveries/:id/${action}`, endpoint(async (req, res) => {
    const id = idSchema.parse(req.params.id);
    const options = orderOptionsSchema.parse(req.body ?? {});
    if (action === 'adjust' && Object.keys(options).length === 0) throw new TradeError(400, 'Adjustment required');
    res.status(201).json(await confirmDeliveryOrder(userId(res), id, options));
  }));
}
router.post('/trade/deliveries/:id/ignore', endpoint(async (req, res) => {
  const id = idSchema.parse(req.params.id);
  res.json(await ignoreDelivery(userId(res), id));
}));
router.post('/trade/orders/:id/cancel', endpoint(async (req, res) => {
  res.status(202).json(await cancelEntryOrder(userId(res), idSchema.parse(req.params.id)));
}));
const resolveReconciliationSchema = z.object({ resolution: z.enum(['cancelled', 'filled']) }).strict();
router.post('/trade/orders/:id/resolve-reconciliation', endpoint(async (req, res) => {
  const id = idSchema.parse(req.params.id);
  const { resolution } = resolveReconciliationSchema.parse(req.body ?? {});
  res.set('Cache-Control', 'no-store').json(await resolveReconciliationOrder(userId(res), id, resolution));
}));
router.post('/trade/protections/:id/close', endpoint(async (req, res) => {
  res.status(202).json(await closeProtection(userId(res), idSchema.parse(req.params.id)));
}));

const paperEndpoint = (handler: (req: Request, res: Response) => Promise<void>) =>
  endpoint(async (req, res) => {
    try {
      await handler(req, res);
    } catch (err) {
      if (err instanceof RangeError) throw new TradeError(400, err.message);
      throw err;
    }
  });

router.get('/trade/paper/dual-sleeve/status', paperEndpoint(async (_req, res) => {
  res.set('Cache-Control', 'no-store').json(await getDualSleeveStatus(userId(res)));
}));
router.post('/trade/paper/dual-sleeve/run', paperEndpoint(async (req, res) => {
  const options = dualSleeveRunSchema.parse(req.body ?? {});
  res.set('Cache-Control', 'no-store').json(await runDualSleevePaperCycle(userId(res), options));
}));
router.post('/trade/paper/dual-sleeve/order', paperEndpoint(async (req, res) => {
  const input = sleevePaperOrderSchema.parse(req.body ?? {});
  res.status(201).set('Cache-Control', 'no-store').json(await placeSleevePaperOrder(userId(res), input));
}));
router.post('/trade/paper/dual-sleeve/auto/start', paperEndpoint(async (req, res) => {
  const parsed = dualSleeveAutoStartSchema.parse(req.body ?? {});
  res.set('Cache-Control', 'no-store').json(await startDualSleeveAutoPaper(userId(res), parsed));
}));
router.post('/trade/paper/dual-sleeve/auto/stop', paperEndpoint(async (_req, res) => {
  res.set('Cache-Control', 'no-store').json(await stopDualSleeveAutoPaper(userId(res)));
}));
// 回测中心：只读，不允许下单或重置
router.get('/trade/backtests', paperEndpoint(async (_req, res) => {
  res.set('Cache-Control', 'no-store').json(await getBacktestHub());
}));
router.get('/trade/backtests/bars/:symbol', paperEndpoint(async (req, res) => {
  res.set('Cache-Control', 'no-store').json({ bars: await getBacktestBars(String(req.params.symbol)) });
}));
router.get('/trade/backtests/:strategyId', paperEndpoint(async (req, res) => {
  const run = typeof req.query.run === 'string' ? req.query.run : undefined;
  const detail = await getBacktestStrategyDetail(String(req.params.strategyId), run);
  if (!detail.run) throw new TradeError(404, 'Backtest not found');
  res.set('Cache-Control', 'no-store').json(detail);
}));
// Return a stable validation/conflict contract without exposing broker internals on unexpected failures.
router.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
  if (err instanceof z.ZodError) { res.status(400).json({ error: 'Invalid request', details: err.issues }); return; }
  if (err instanceof TradeError) { res.status(err.status).json({ error: err.message, details: err.details }); return; }
  next(err);
});
export default router;
