import { z } from 'zod';
import { newsService } from '../../services/news/adapters/service';
import { runUSStockFetch, runHKStockFetch, runAStockFetch, runBTCFetch, runMacroFetch } from '../../services/scheduler/news-fetcher';
import { config } from '../../config';
import { logger } from '../../utils/logger';
import { Market } from '../../types/market';

const NEWS_MARKETS = ['us', 'hk', 'a', 'btc', 'macro'] as const;

const fetchNewsSchema = z.object({
  market: z.enum(NEWS_MARKETS),
  symbols: z.array(z.string().trim().min(1)).optional(),
  limit: z.number().int().positive().max(200).optional(),
  since: z.string().refine(value => Number.isFinite(Date.parse(value)), 'Invalid since timestamp').optional(),
});

const processPipelineSchema = z.object({
  market: z.enum(NEWS_MARKETS),
});

/**
 * fetch_news — 通过 newsService 拉取指定市场资讯（不写库/不入队）
 */
export async function fetch_news(params: {
  market: Market;
  symbols?: string[];
  limit?: number;
  since?: string;
}) {
  const { market, limit, since, symbols: requestedSymbols } = fetchNewsSchema.parse(params);
  const symbols = requestedSymbols ?? (market === 'us' ? config.NEWS_SYMBOLS_US : market === 'hk' ? config.NEWS_SYMBOLS_HK : undefined);

  logger.info(`[MCP] fetch_news market=${market}`);

  // Exclude MCP adapters here so invoking fetch_news over MCP never loops back into itself.
  const result = await newsService.fetchNews(
    {
      market,
      symbols,
      limit,
      since: since ? new Date(since) : undefined,
    },
    { excludeAdapterTypes: ['mcp'] },
  );

  return {
    items: result.items,
    source: result.source,
    fetchedAt: result.fetchedAt,
    total: result.items.length,
  };
}

/**
 * process_pipeline — 完整资讯处理流程：抓取→过滤→写库→入队
 * 等同于 cron 触发一次，可由 Agent 手动调用
 */
export async function process_pipeline(params: { market: Market }) {
  const { market } = processPipelineSchema.parse(params);
  logger.info(`[MCP] process_pipeline market=${market}`);

  switch (market) {
    case 'us': await runUSStockFetch(); break;
    case 'hk': await runHKStockFetch(); break;
    case 'a':  await runAStockFetch(); break;
    case 'btc': await runBTCFetch(); break;
    case 'macro': await runMacroFetch(); break;
  }

  return { ok: true, market };
}
