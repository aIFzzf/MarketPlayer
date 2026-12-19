/**
 * 统一资讯获取服务
 * 支持多种数据源：API、Skill、MCP
 */

import { NewsAdapter, NewsAdapterFactory, NewsFetchParams, NewsResult } from './base';
import { logger } from '../../../utils/logger';
import { isDemoNews } from '../quality-filter';
import { stripHeadlineDecorations } from '../event';
import { canonicalizeNewsUrl } from '../utils/rss';
import { SidecarUnavailableError } from './sidecar';

const EXTRA_TRACKING_PARAMS = new Set(['.tsrc', 'guccounter', 'guce_referrer', 'guce_referrer_sig']);

function canonicalizeHttpUrl(raw?: string): string {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) return '';
  if (!/^https?:\/\//i.test(trimmed)) return trimmed;
  const baseCanonical = canonicalizeNewsUrl(trimmed);
  try {
    const parsed = new URL(baseCanonical);
    let mutated = false;
    for (const key of [...parsed.searchParams.keys()]) {
      if (EXTRA_TRACKING_PARAMS.has(key.toLowerCase())) {
        parsed.searchParams.delete(key);
        mutated = true;
      }
    }
    return mutated ? parsed.toString() : baseCanonical;
  } catch {
    return baseCanonical;
  }
}

function normalizeCrossAdapterTitle(rawTitle?: string): string {
  if (!rawTitle) return '';
  const stripped = stripHeadlineDecorations(rawTitle);
  return (stripped || rawTitle).toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * 资讯服务配置
 */
interface NewsServiceConfig {
  adapters: {
    name: string;
    type: 'api' | 'skill' | 'mcp' | 'custom';
    config: any;
    markets: string[];
    priority: number;
    enabled: boolean;
  }[];
}

/**
 * 资讯服务 fetchNews 过滤选项
 */
export interface NewsFetchOptions {
  excludeAdapterTypes?: Array<NewsAdapter['getType'] extends () => infer T ? T : never>;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', '0.0.0.0']);

/**
 * Returns true when `MCP_NEWS_SERVER` points at this process's own MCP `fetch_news` endpoint,
 * which would otherwise cause recursive HTTP self-calls and duplicate upstream fetches.
 */
export function isSelfMcpNewsServer(
  mcpServer: string,
  mcpTool = 'fetch_news',
  mcpPortRaw = process.env.MCP_SERVER_PORT,
  mcpHostRaw = process.env.MCP_HOST,
): boolean {
  if (mcpTool !== 'fetch_news') return false;
  const mcpPort = mcpPortRaw ? Number.parseInt(mcpPortRaw, 10) : NaN;
  if (!Number.isInteger(mcpPort) || mcpPort <= 0) return false;
  try {
    const parsed = new URL(mcpServer);
    const urlPort = parsed.port ? Number.parseInt(parsed.port, 10) : (parsed.protocol === 'https:' ? 443 : 80);
    if (urlPort !== mcpPort) return false;
    const host = parsed.hostname.toLowerCase();
    const configuredHost = mcpHostRaw?.trim().toLowerCase();
    return LOOPBACK_HOSTS.has(host) || (configuredHost ? host === configuredHost : false);
  } catch {
    return false;
  }
}

/**
 * 统一资讯获取服务
 */
export class NewsService {
  private adapters: Map<string, NewsAdapter> = new Map();
  private marketAdapters: Map<string, NewsAdapter[]> = new Map();
  
  constructor(private serviceConfig: NewsServiceConfig) {
    this.initializeAdapters();
  }
  
  /**
   * 初始化适配器
   */
  private initializeAdapters(): void {
    // 按 priority 升序排列（越小优先级越高，外部 adapter 可设 1-10 覆盖内置 100）
    const sorted = [...this.serviceConfig.adapters].sort((a, b) => a.priority - b.priority);
    for (const adapterConfig of sorted) {
      if (!adapterConfig.enabled) {
        logger.info(`Adapter ${adapterConfig.name} is disabled, skipping`);
        continue;
      }
      
      try {
        const adapter = NewsAdapterFactory.create(adapterConfig.type, adapterConfig.config);
        this.adapters.set(adapterConfig.name, adapter);
        
        // 为每个市场注册适配器
        for (const market of adapterConfig.markets) {
          if (!this.marketAdapters.has(market)) {
            this.marketAdapters.set(market, []);
          }
          this.marketAdapters.get(market)!.push(adapter);
        }
        
        logger.info(`Initialized adapter: ${adapterConfig.name} (${adapterConfig.type}) for markets: ${adapterConfig.markets.join(', ')}`);
      } catch (error) {
        logger.error(`Failed to initialize adapter ${adapterConfig.name}:`, error);
      }
    }
  }
  
  /**
   * 获取资讯
   */
  async fetchNews(params: NewsFetchParams, options?: NewsFetchOptions): Promise<NewsResult> {
    const excludedTypes = options?.excludeAdapterTypes;
    const adapters = (this.marketAdapters.get(params.market) ?? [])
      .filter(adapter => !excludedTypes?.includes(adapter.getType()));
    
    if (adapters.length === 0) {
      logger.warn(`No adapters configured for market: ${params.market}`);
      return {
        items: [],
        source: 'none',
        fetchedAt: new Date(),
      };
    }
    
    // 并发从所有 adapter 获取，失败的跳过（聚合模式）
    const results = await Promise.allSettled(
      adapters.map(adapter => {
        logger.debug(`Fetching news from ${adapter.getName()} for market ${params.market}`);
        return adapter.fetchNews(params);
      }),
    );

    // allSettled 保留输入顺序，因此按已排序的 adapter 优先级合并，与完成时间无关。
    // 同时比较 externalId、url 和标题，避免不同源的 ID 遮盖相同的 URL/标题。
    const seen = new Set<string>();
    const allItems: NewsResult['items'] = [];
    const sources: string[] = [];

    for (const result of results) {
      if (result.status === 'fulfilled' && result.value.items.length > 0) {
        sources.push(result.value.source);
        for (const item of result.value.items) {
          if (isDemoNews(item)) continue;
          const canonicalExternalId = canonicalizeHttpUrl(item.externalId);
          const canonicalUrl = canonicalizeHttpUrl(item.url);
          const title = normalizeCrossAdapterTitle(item.title);
          const keys = [
            canonicalExternalId ? `id:${canonicalExternalId}` : '',
            canonicalUrl ? `url:${canonicalUrl}` : '',
            title ? `title:${title}` : '',
          ].filter(Boolean);
          const duplicate = keys.some(key => seen.has(key));
          keys.forEach(key => seen.add(key));
          if (keys.length > 0 && !duplicate) {
            const externalIdChanged = Boolean(item.externalId && canonicalExternalId !== item.externalId.trim());
            const urlChanged = Boolean(item.url && canonicalUrl !== item.url.trim());
            allItems.push(
              externalIdChanged || urlChanged
                ? {
                    ...item,
                    ...(externalIdChanged ? { externalId: canonicalExternalId } : {}),
                    ...(urlChanged ? { url: canonicalUrl } : {}),
                  }
                : item,
            );
          }
        }
      } else if (result.status === 'rejected') {
        if (result.reason instanceof SidecarUnavailableError) logger.debug('Local adapter skipped:', result.reason.message);
        else logger.error('Adapter failed:', result.reason);
      }
    }

    logger.info(`Aggregated ${allItems.length} items from [${sources.join(', ')}] for market ${params.market}`);
    return {
      items: allItems,
      source: sources.join('+') || 'none',
      fetchedAt: new Date(),
    };
  }
  
  /**
   * 健康检查
   */
  async healthCheck(): Promise<Map<string, boolean>> {
    const results = new Map<string, boolean>();
    
    for (const [name, adapter] of this.adapters) {
      try {
        const healthy = await adapter.healthCheck();
        results.set(name, healthy);
      } catch (error) {
        logger.error(`Health check failed for ${name}:`, error);
        results.set(name, false);
      }
    }
    
    return results;
  }
  
  /**
   * 获取所有适配器
   */
  getAdapters(): Map<string, NewsAdapter> {
    return this.adapters;
  }
  
  /**
   * 获取市场适配器
   */
  getMarketAdapters(market: string): NewsAdapter[] {
    return this.marketAdapters.get(market) || [];
  }
}

/**
 * 从环境变量加载资讯服务
 * NEWS_ADAPTERS 为 JSON 数组时优先使用，否则合并内置默认 adapter
 */
export function createNewsService(): NewsService {
  let externalAdapters: NewsServiceConfig['adapters'] = [];
  const rawAdapters = process.env.NEWS_ADAPTERS;
  if (rawAdapters?.trim()) {
    try {
      externalAdapters = JSON.parse(rawAdapters) as NewsServiceConfig['adapters'];
    } catch (e) {
      logger.warn(`Invalid NEWS_ADAPTERS JSON, ignoring external adapters: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // 外部 adapter + 内置 adapter 合并，外部优先（priority 较小）
  const serviceConfig: NewsServiceConfig = {
    adapters: [...externalAdapters, ...getDefaultAdapters()],
  };

  return new NewsService(serviceConfig);
}

const BLOOMBERG_CACHE_TTL_MS = 3 * 60 * 1000;

/**
 * 内置默认 adapter — Bloomberg 优先级 60，Global Media 优先级 65，其余 source 为 80–100。
 * 若设置 MCP_NEWS_SERVER，自动注册 priority=50 的 MCP adapter，覆盖内置 source。
 * 可被 NEWS_ADAPTERS 中 priority ≤ 10 的外部 adapter 进一步覆盖。
 *
 * 优先级顺序：外部 (1-10) > MCP (50) > Bloomberg (60) > Global Media (65) > Finnhub (80) > Google (90) > 其他内置 (100)
 */
function getDefaultAdapters(): NewsServiceConfig['adapters'] {
  const mcpServer = process.env.MCP_NEWS_SERVER;
  const mcpTool = process.env.MCP_NEWS_TOOL ?? 'fetch_news';

  // Single in-flight + 3-minute cache shared across all 5 markets to prevent Bloomberg 429 storms.
  // Items retain their accurate classified market and are filtered per requested market.
  let bloombergCache: { items: NewsResult['items']; fetchedAt: number } | null = null;
  let bloombergInFlight: Promise<NewsResult['items']> | null = null;

  const fetchBloombergCached = async (market: NewsFetchParams['market']): Promise<NewsResult> => {
    const now = Date.now();
    if (bloombergCache && now - bloombergCache.fetchedAt < BLOOMBERG_CACHE_TTL_MS) {
      return {
        items: bloombergCache.items.filter(item => item.market === market),
        source: 'bloomberg',
        fetchedAt: new Date(bloombergCache.fetchedAt),
      };
    }

    if (!bloombergInFlight) {
      bloombergInFlight = (async () => {
        const { fetchBloombergNews } = await import('../sources/bloomberg');
        const items = await fetchBloombergNews();
        bloombergCache = { items, fetchedAt: Date.now() };
        return items;
      })().finally(() => {
        bloombergInFlight = null;
      });
    }

    const items = await bloombergInFlight;
    return {
      items: items.filter(item => item.market === market),
      source: 'bloomberg',
      fetchedAt: new Date(bloombergCache?.fetchedAt ?? Date.now()),
    };
  };

  const selfLoopMcp = mcpServer ? isSelfMcpNewsServer(mcpServer, mcpTool) : false;
  if (selfLoopMcp) {
    logger.warn(`Skipping self-referential MCP_NEWS_SERVER (${mcpServer}) to avoid recursive fetch_news calls`);
  }

  const mcpAdapter: NewsServiceConfig['adapters'] = mcpServer && !selfLoopMcp ? [
    {
      name: 'mcp-news-source',
      type: 'mcp' as const,
      config: {
        server: mcpServer,
        tool: mcpTool,
        timeout: 30000,
      },
      markets: ['us', 'hk', 'a', 'btc'],
      priority: 50,
      enabled: true,
    },
  ] : [];

  return [...mcpAdapter,
    {
      name: 'bloomberg',
      type: 'custom' as const,
      config: {
        name: 'bloomberg',
        fetchFunction: async (params: NewsFetchParams): Promise<NewsResult> => fetchBloombergCached(params.market),
      },
      markets: ['us', 'hk', 'a', 'btc', 'macro'],
      priority: 60,
      enabled: true,
    },
    // ─── 国际权威媒体聚合层（WSJ/FT/Reuters/CNBC/Fed/ECB/Nikkei/SCMP/华尔街见闻，优先级 65）─
    {
      name: 'global-media',
      type: 'custom' as const,
      config: {
        name: 'global-media',
        fetchFunction: async (params: NewsFetchParams): Promise<NewsResult> => {
          const { fetchGlobalMediaNews } = await import('../sources/global-media');
          const items = await fetchGlobalMediaNews(params.market);
          return { items, source: 'global_media', fetchedAt: new Date() };
        },
      },
      markets: ['us', 'hk', 'a', 'btc', 'macro'],
      priority: 65,
      enabled: true,
    },
    {
      name: 'us-stock-builtin',
      type: 'custom' as const,
      config: {
        name: 'us-stock-builtin',
        fetchFunction: async (_params: NewsFetchParams): Promise<NewsResult> => {
          const { fetchUSStockNews } = await import('../sources/us-stock');
          const items = await fetchUSStockNews();
          return { items, source: 'alpha_vantage', fetchedAt: new Date() };
        },
      },
      markets: ['us'],
      priority: 100,
      enabled: true,
    },
    {
      name: 'hk-stock-builtin',
      type: 'custom' as const,
      config: {
        name: 'hk-stock-builtin',
        fetchFunction: async (_params: NewsFetchParams): Promise<NewsResult> => {
          const { fetchHKStockNews } = await import('../sources/hk-stock');
          const items = await fetchHKStockNews();
          return { items, source: 'yahoo_finance_hk', fetchedAt: new Date() };
        },
      },
      markets: ['hk'],
      priority: 100,
      enabled: true,
    },
    {
      name: 'a-stock-builtin',
      type: 'custom' as const,
      config: {
        name: 'a-stock-builtin',
        fetchFunction: async (_params: NewsFetchParams): Promise<NewsResult> => {
          const { fetchAStockNews } = await import('../sources/a-stock');
          const items = await fetchAStockNews();
          return { items, source: 'eastmoney', fetchedAt: new Date() };
        },
      },
      markets: ['a'],
      priority: 100,
      enabled: true,
    },
    {
      name: 'btc-builtin',
      type: 'custom' as const,
      config: {
        name: 'btc-builtin',
        fetchFunction: async (_params: NewsFetchParams): Promise<NewsResult> => {
          const { fetchBTCNews } = await import('../sources/btc');
          const items = await fetchBTCNews();
          return { items, source: 'coingecko', fetchedAt: new Date() };
        },
      },
      markets: ['btc'],
      priority: 100,
      enabled: true,
    },
    // ─── Google News 聚合层（优先级 90，覆盖内置 source，但低于外部 adapter）────
    {
      name: 'google-news-us',
      type: 'custom' as const,
      config: {
        name: 'google-news-us',
        fetchFunction: async (_params: NewsFetchParams): Promise<NewsResult> => {
          const { fetchUSMarketNewsViaGoogle } = await import('../sources/google-news');
          const items = await fetchUSMarketNewsViaGoogle();
          return { items, source: 'google_news_us', fetchedAt: new Date() };
        },
      },
      markets: ['us'],
      priority: 90,
      enabled: true,
    },
    {
      name: 'google-news-hk',
      type: 'custom' as const,
      config: {
        name: 'google-news-hk',
        fetchFunction: async (_params: NewsFetchParams): Promise<NewsResult> => {
          const { fetchHKMarketNewsViaGoogle } = await import('../sources/google-news');
          const items = await fetchHKMarketNewsViaGoogle();
          return { items, source: 'google_news_hk', fetchedAt: new Date() };
        },
      },
      markets: ['hk'],
      priority: 90,
      enabled: true,
    },
    {
      name: 'google-news-a',
      type: 'custom' as const,
      config: {
        name: 'google-news-a',
        fetchFunction: async (_params: NewsFetchParams): Promise<NewsResult> => {
          const { fetchAStockNewsViaGoogle } = await import('../sources/google-news');
          const items = await fetchAStockNewsViaGoogle();
          return { items, source: 'google_news_a', fetchedAt: new Date() };
        },
      },
      markets: ['a'],
      priority: 90,
      enabled: true,
    },
    // ─── Finnhub（优先级 80，需 FINNHUB_API_KEY）──────────────────────────────
    {
      name: 'finnhub-us',
      type: 'custom' as const,
      config: {
        name: 'finnhub-us',
        fetchFunction: async (_params: NewsFetchParams): Promise<NewsResult> => {
          const { fetchFinnhubNews } = await import('../sources/finnhub');
          const items = await fetchFinnhubNews();
          return { items, source: 'finnhub', fetchedAt: new Date() };
        },
      },
      markets: ['us'],
      priority: 80,
      enabled: !!process.env.FINNHUB_API_KEY,
    },
    // ─── 加密货币扩展源（Cointelegraph + The Block，优先级 90）────────────────
    {
      name: 'crypto-extra',
      type: 'custom' as const,
      config: {
        name: 'crypto-extra',
        fetchFunction: async (_params: NewsFetchParams): Promise<NewsResult> => {
          const { fetchCryptoExtraNews } = await import('../sources/crypto-extra');
          const items = await fetchCryptoExtraNews();
          return { items, source: 'crypto_extra', fetchedAt: new Date() };
        },
      },
      markets: ['btc'],
      priority: 90,
      enabled: true,
    },
    // ─── 宏观经济（新市场 'macro'，美联储/ECB/IMF，优先级 100）─────────────────
    {
      name: 'macro-builtin',
      type: 'custom' as const,
      config: {
        name: 'macro-builtin',
        fetchFunction: async (_params: NewsFetchParams): Promise<NewsResult> => {
          const { fetchMacroNews } = await import('../sources/macro');
          const items = await fetchMacroNews();
          return { items, source: 'macro', fetchedAt: new Date() };
        },
      },
      markets: ['macro'],
      priority: 100,
      enabled: true,
    },
  ];}



// 导出单例
export const newsService = createNewsService();

