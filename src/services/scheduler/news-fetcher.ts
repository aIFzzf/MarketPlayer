import cron from 'node-cron';
import { preFilter, markAsProcessed } from '../news/filter';
import { createNewsItem } from '../../db/queries';
import { enqueueNewsItem } from '../../queues/news-queue';
import { newsService } from '../news/adapters/service';
import { translateNewsItem, translateNewsItemsToChinese } from '../news/translator';
import { fetchVipSocialNews } from '../news/sources/vip-social';
import { filterHighSignalNews, isDemoNews, scoreNewsImportance } from '../news/quality-filter';
import { logger } from '../../utils/logger';
import { getMarketSession } from '../../utils/market-hours';
import { config } from '../../config';
import { NewsItem } from '../../models/signal';
import { Market } from '../../types/market';

// ─── 共用预过滤辅助 ──────────────────────────────────────────────────────────

async function applyPreFilter(
  items: Partial<NewsItem>[],
  market: Market,
): Promise<Partial<NewsItem>[]> {
  const filtered: Partial<NewsItem>[] = [];
  for (const item of items) {
    const rawItem = {
      // Macro tags (USD, EUR, etc.) are topics, not tradable-symbol cooldowns.
      symbol: market === 'macro' ? undefined : item.symbols?.find(symbol => symbol.trim()),
      market,
      source: item.source,
      externalId: item.externalId,
      url: item.url,
      title: item.title,
      triggerType: item.triggerType,
      changePercent: 0,
    };
    const { pass, reason } = await preFilter(rawItem);
    if (pass) {
      await markAsProcessed(rawItem);
      filtered.push(item);
    } else {
      logger.debug(`Filtered out: ${item.title} (${reason})`);
    }
  }
  return filtered;
}

// ─── 纯抓取函数（不写库、不入队）────────────────────────────────────────────
// 通过 newsService 调用适配器；采集路径先过滤低质资讯，再入库并过滤分析队列。
// 外部 adapter 可通过 NEWS_ADAPTERS 环境变量注册，priority < 100 即可优先于内置。

export async function fetchUSStockNewsRaw(filterForAnalysis = true): Promise<Partial<NewsItem>[]> {
  logger.debug(`Fetching US news during ${getMarketSession('us')} session`);
  const result = await newsService.fetchNews({
    market: 'us',
    symbols: config.NEWS_SYMBOLS_US,
  });
  return filterForAnalysis ? applyPreFilter(result.items, 'us') : result.items;
}

export async function fetchHKStockNewsRaw(filterForAnalysis = true): Promise<Partial<NewsItem>[]> {
  logger.debug(`Fetching HK news during ${getMarketSession('hk')} session`);
  const result = await newsService.fetchNews({
    market: 'hk',
    symbols: config.NEWS_SYMBOLS_HK,
  });
  return filterForAnalysis ? applyPreFilter(result.items, 'hk') : result.items;
}

export async function fetchAStockNewsRaw(filterForAnalysis = true): Promise<Partial<NewsItem>[]> {
  logger.debug(`Fetching A-stock news during ${getMarketSession('a')} session`);
  const result = await newsService.fetchNews({ market: 'a' });
  return filterForAnalysis ? applyPreFilter(result.items, 'a') : result.items;
}

export async function fetchBTCNewsRaw(filterForAnalysis = true): Promise<Partial<NewsItem>[]> {
  const result = await newsService.fetchNews({ market: 'btc' });
  return filterForAnalysis ? applyPreFilter(result.items, 'btc') : result.items;
}

export async function fetchMacroNewsRaw(filterForAnalysis = true): Promise<Partial<NewsItem>[]> {
  const result = await newsService.fetchNews({ market: 'macro' });
  return filterForAnalysis ? applyPreFilter(result.items, 'macro') : result.items;
}

// ─── 有界并发辅助（替代 Promise.all 防止 API 超频）──────────────────────────

async function pLimit<T>(tasks: Array<() => Promise<T>>, concurrency: number): Promise<T[]> {
  const results: T[] = [];
  let index = 0;
  async function worker(): Promise<void> {
    while (index < tasks.length) {
      const i = index++;
      results[i] = await tasks[i]();
    }
  }
  const workers = Array.from({ length: Math.min(concurrency, tasks.length) }, worker);
  await Promise.all(workers);
  return results;
}

// ─── 核心调度函数（写库 + 幂等入队）──────────────────────────────────────────

async function persistAndQueue(
  items: Partial<NewsItem>[],
  market: Market,
): Promise<number> {
  let persistedCount = 0;
  const fresh = freshNewsItems(items).filter(item => !isDemoNews(item));
  const eligible = config.NEWS_FILTER_COMMENTARY !== false ? filterHighSignalNews(fresh) : fresh;
  const createdItems: Array<{ created: NewsItem; item: Partial<NewsItem> }> = [];
  for (const item of await translateNewsItemsToChinese(eligible)) {
    const created = await createNewsItem(item);
    if (created) {
      persistedCount++;
      // Keep every source in the timeline, but notify/analyze a headline revision only once.
      if (created.firstRevision === false) continue;
      createdItems.push({ created, item });
    }
  }
  // Enqueue highest-importance catalysts first so critical shocks are not starved by routine items in the same batch.
  createdItems.sort((a, b) => {
    const scoreDiff = scoreNewsImportance(b.created).score - scoreNewsImportance(a.created).score;
    if (scoreDiff !== 0) return scoreDiff;
    const ta = a.created.publishedAt ? new Date(a.created.publishedAt).getTime() : 0;
    const tb = b.created.publishedAt ? new Date(b.created.publishedAt).getTime() : 0;
    return tb - ta;
  });
  for (const { created, item } of createdItems) {
    // Capture must not be blocked by signal cooldowns, AI budgets or queue outages.
    try {
      if (!config.ENABLE_AI_SIGNAL) {
        await enqueueNewsItem(created.id);
        continue;
      }
      const passed = await applyPreFilter([item], market);
      if (passed.length) await enqueueNewsItem(created.id);
    } catch (error) {
      logger.error(`News ${created.id} persisted but analysis enqueue failed:`, error);
    }
  }
  return persistedCount;
}

/** Unknown publication dates remain eligible, after all dated articles. */
export function freshNewsItems(items: Partial<NewsItem>[], now = Date.now()): Partial<NewsItem>[] {
  const timestamp = (item: Partial<NewsItem>): number | null => {
    if (item.publishedAt == null) return null;
    const value = new Date(item.publishedAt).getTime();
    return Number.isFinite(value) ? value : null;
  };
  const cutoff = now - config.NEWS_MAX_AGE_HOURS * 3600_000;
  return items.filter(item => { const time = timestamp(item); return time === null || time >= cutoff; })
    .map(item => item.publishedAt != null && timestamp(item) === null ? { ...item, publishedAt: undefined } : item)
    .sort((a, b) => (timestamp(b) ?? -Infinity) - (timestamp(a) ?? -Infinity));
}

export async function runUSStockFetch(): Promise<number> {
  try {
    logger.info('Fetching US stock news...');
    const items = await fetchUSStockNewsRaw(false);
    return await persistAndQueue(items, 'us');
  } catch (error) {
    logger.error('runUSStockFetch failed:', error);
    throw error;
  }
}

export async function runHKStockFetch(): Promise<number> {
  try {
    logger.info('Fetching HK stock news...');
    const items = await fetchHKStockNewsRaw(false);
    return await persistAndQueue(items, 'hk');
  } catch (error) {
    logger.error('runHKStockFetch failed:', error);
    throw error;
  }
}

export async function runAStockFetch(): Promise<number> {
  try {
    logger.info('Fetching A stock news...');
    const items = await fetchAStockNewsRaw(false);
    return await persistAndQueue(items, 'a');
  } catch (error) {
    logger.error('runAStockFetch failed:', error);
    throw error;
  }
}

export async function runBTCFetch(): Promise<number> {
  try {
    logger.info('Fetching BTC news...');
    const items = await fetchBTCNewsRaw(false);
    return await persistAndQueue(items, 'btc');
  } catch (error) {
    logger.error('runBTCFetch failed:', error);
    throw error;
  }
}

export async function runMacroFetch(): Promise<number> {
  try {
    logger.info('Fetching macro news...');
    const items = await fetchMacroNewsRaw(false);
    return await persistAndQueue(items, 'macro');
  } catch (error) {
    logger.error('runMacroFetch failed:', error);
    throw error;
  }
}

export async function runVipSocialFetch(): Promise<number> {
  try {
    logger.info('Fetching VIP social breaking news...');
    const rawItems = await fetchVipSocialNews();
    const fresh = freshNewsItems(rawItems).filter(item => !isDemoNews(item));
    let persistedCount = 0;

    for (const item of fresh) {
      const translated = await translateNewsItem(item);
      const created = await createNewsItem(translated);
      if (!created) continue;
      persistedCount++;
      if (created.firstRevision === false) continue;

      try {
        const { pushVipBreakingNewsToSubscribers } = await import('../notification/pusher');
        await pushVipBreakingNewsToSubscribers(created);
      } catch (error) {
        logger.error(`VIP news ${created.id} persisted but omnichannel push failed:`, error);
      }

      try {
        if (!config.ENABLE_AI_SIGNAL) {
          await enqueueNewsItem(created.id);
          continue;
        }
        const eligible = await applyPreFilter([translated], 'macro');
        if (eligible.length) await enqueueNewsItem(created.id);
      } catch (error) {
        logger.error(`VIP news ${created.id} persisted but analysis enqueue failed:`, error);
      }
    }

    return persistedCount;
  } catch (error) {
    logger.error('runVipSocialFetch failed:', error);
    throw error;
  }
}

// ─── Cron 注册 ────────────────────────────────────────────────────────────────

export function startUSStockFetcher() {
  const task = cron.schedule(config.NEWS_POLL_CRON, async () => {
    try { await runUSStockFetch(); } catch (error) { logger.error('Error in US stock fetcher:', error); }
  });
  logger.info('US stock fetcher started');
  return task;
}

export function startHKStockFetcher() {
  const task = cron.schedule(config.NEWS_POLL_CRON, async () => {
    try { await runHKStockFetch(); } catch (error) { logger.error('Error in HK stock fetcher:', error); }
  });
  logger.info('HK stock fetcher started');
  return task;
}

export function startAStockFetcher() {
  const task = cron.schedule(config.NEWS_POLL_CRON, async () => {
    try { await runAStockFetch(); } catch (error) { logger.error('Error in A stock fetcher:', error); }
  });
  logger.info('A stock fetcher started');
  return task;
}

export function startBTCFetcher() {
  const task = cron.schedule(config.NEWS_POLL_CRON, async () => {
    try { await runBTCFetch(); } catch (error) { logger.error('Error in BTC fetcher:', error); }
  });
  logger.info('BTC fetcher started');
  return task;
}

export function startMacroFetcher() {
  const task = cron.schedule(config.MACRO_POLL_CRON, async () => {
    try { await runMacroFetch(); } catch (error) { logger.error('Error in macro fetcher:', error); }
  });
  logger.info('Macro news fetcher started');
  return task;
}

export function startVipSocialFetcher(): cron.ScheduledTask | null {
  if (config.COLD_START_MODE) {
    logger.info('VIP social fetcher skipped in COLD_START_MODE');
    return null;
  }
  const cronExpr = process.env.VIP_SOCIAL_CRON?.trim() || config.VIP_SOCIAL_CRON || '*/3 * * * *';
  const task = cron.schedule(cronExpr, async () => {
    try { await runVipSocialFetch(); } catch (error) { logger.error('Error in VIP social fetcher:', error); }
  });
  logger.info(`VIP social fetcher started (${cronExpr})`);
  return task;
}

export function startAllFetchers() {
  const tasks: cron.ScheduledTask[] = [
    startUSStockFetcher(),
    startHKStockFetcher(),
    startAStockFetcher(),
    startBTCFetcher(),
    startMacroFetcher(),
  ];
  const vipTask = startVipSocialFetcher();
  if (vipTask) tasks.push(vipTask);
  logger.info('All news fetchers started');
  return tasks;
}

// ─── 多市场并发拉取（供 MCP pipeline 等场景调用，最多3并发防止 API 超频）──────

export async function runAllFetchesConcurrent(): Promise<void> {
  const tasks = [
    () => runUSStockFetch().catch((e: Error) => logger.error('runUSStockFetch failed:', e)),
    () => runHKStockFetch().catch((e: Error) => logger.error('runHKStockFetch failed:', e)),
    () => runAStockFetch().catch((e: Error) => logger.error('runAStockFetch failed:', e)),
    () => runBTCFetch().catch((e: Error) => logger.error('runBTCFetch failed:', e)),
    () => runMacroFetch().catch((e: Error) => logger.error('runMacroFetch failed:', e)),
    () => runVipSocialFetch().catch((e: Error) => logger.error('runVipSocialFetch failed:', e)),
  ];
  await pLimit(tasks, 3);
}

export interface ImmediateNewsRefreshResult {
  persistedCount: number;
  cooldown: boolean;
  retryAfterMs: number;
}

const IMMEDIATE_REFRESH_COOLDOWN_MS = 15_000;
let lastImmediateRefreshAt: number | undefined;
let immediateRefreshInFlight = false;

/** One process-wide refresh at a time, shared by all authenticated users. */
export async function triggerImmediateNewsRefresh(): Promise<ImmediateNewsRefreshResult> {
  const now = Date.now();
  const remaining = lastImmediateRefreshAt === undefined ? 0
    : Math.max(0, IMMEDIATE_REFRESH_COOLDOWN_MS - (now - lastImmediateRefreshAt));
  if (immediateRefreshInFlight || remaining > 0) {
    return { persistedCount: 0, cooldown: true, retryAfterMs: remaining || IMMEDIATE_REFRESH_COOLDOWN_MS };
  }
  lastImmediateRefreshAt = now;
  immediateRefreshInFlight = true;
  try {
    const fetches = [runUSStockFetch, runHKStockFetch, runAStockFetch, runBTCFetch, runMacroFetch];
    const results = await pLimit(fetches.map(fetch => async () => {
      try { return await fetch(); } catch (error) {
        logger.error('Immediate news refresh market failed:', error);
        return null;
      }
    }), 3);
    const vipCount = await runVipSocialFetch().catch(error => {
      logger.error('Immediate news refresh VIP social failed:', error);
      return 0;
    });
    if (results.every(count => count === null) && vipCount === 0) throw new Error('All news sources failed to refresh');
    return {
      persistedCount: results.reduce<number>((total, count) => total + (count ?? 0), 0) + vipCount,
      cooldown: false,
      retryAfterMs: Math.max(0, IMMEDIATE_REFRESH_COOLDOWN_MS - (Date.now() - now)),
    };
  } finally {
    immediateRefreshInFlight = false;
  }
}
