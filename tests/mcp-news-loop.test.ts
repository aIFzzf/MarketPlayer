import { createServer } from 'http';
import { AddressInfo } from 'net';
import { once } from 'events';
import { app } from '../src/mcp/server';
import { fetch_news, process_pipeline } from '../src/mcp/tools/news';
import { createNewsService, isSelfMcpNewsServer, NewsService, newsService } from '../src/services/news/adapters/service';
import * as newsFetcher from '../src/services/scheduler/news-fetcher';

jest.mock('../src/config', () => ({
  config: {
    PREFERRED_BROKER: 'longbridge',
    NEWS_SYMBOLS_US: ['AAPL', 'MSFT'],
    NEWS_SYMBOLS_HK: ['0700.HK'],
  },
}));
jest.mock('../src/services/scheduler/news-fetcher', () => ({
  runUSStockFetch: jest.fn().mockResolvedValue(1),
  runHKStockFetch: jest.fn().mockResolvedValue(1),
  runAStockFetch: jest.fn().mockResolvedValue(1),
  runBTCFetch: jest.fn().mockResolvedValue(1),
  runMacroFetch: jest.fn().mockResolvedValue(1),
}));
jest.mock('../src/utils/logger', () => ({
  logger: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

describe('MCP fetch_news envelope unwrapping and self-loop guard', () => {
  const server = createServer(app);
  let base: string;

  beforeAll(async () => {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('unwraps { arguments: { market } } for /tools/fetch_news and excludes mcp adapters', async () => {
    const fetchSpy = jest.spyOn(newsService, 'fetchNews').mockResolvedValue({
      items: [{ title: 'Fed steady', source: 'bloomberg', market: 'us' }],
      source: 'bloomberg',
      fetchedAt: new Date('2026-12-17T00:00:00Z'),
    });

    const res = await fetch(`${base}/tools/fetch_news`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ arguments: { market: 'us', limit: 10 } }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { total: number; source: string; items: unknown[] };
    expect(body).toMatchObject({ total: 1, source: 'bloomberg' });
    expect(fetchSpy).toHaveBeenCalledWith(
      expect.objectContaining({ market: 'us', symbols: ['AAPL', 'MSFT'], limit: 10 }),
      { excludeAdapterTypes: ['mcp'] },
    );
  });

  it('returns 400 when fetch_news is missing a valid market', async () => {
    const fetchSpy = jest.spyOn(newsService, 'fetchNews');
    const res = await fetch(`${base}/tools/fetch_news`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ arguments: {} }),
    });
    expect(res.status).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();

    await expect(fetch_news({ market: undefined as unknown as 'us' })).rejects.toThrow();
  });

  it('excludes mcp adapters in NewsService.fetchNews when excludeAdapterTypes includes mcp', async () => {
    const mcpFetch = jest.fn();
    const service = new NewsService({
      adapters: [
        {
          name: 'mcp-loop',
          type: 'mcp',
          markets: ['us'],
          priority: 50,
          enabled: true,
          config: { server: 'http://localhost:3001', tool: 'fetch_news' },
        },
        {
          name: 'custom-news',
          type: 'custom',
          markets: ['us'],
          priority: 60,
          enabled: true,
          config: {
            fetchFunction: async () => ({
              items: [{ title: 'Non-MCP story', externalId: 'story-1' }],
              source: 'custom',
              fetchedAt: new Date(),
            }),
          },
        },
      ],
    });

    const adapter = [...service.getAdapters().values()].find(a => a.getType() === 'mcp')!;
    jest.spyOn(adapter, 'fetchNews').mockImplementation(mcpFetch);

    const result = await service.fetchNews({ market: 'us' }, { excludeAdapterTypes: ['mcp'] });
    expect(mcpFetch).not.toHaveBeenCalled();
    expect(result.source).toBe('custom');
    expect(result.items).toHaveLength(1);
  });

  it('skips self-referential MCP_NEWS_SERVER in createNewsService while keeping external MCP servers', () => {
    expect(isSelfMcpNewsServer('http://localhost:3001', 'fetch_news', '3001')).toBe(true);
    expect(isSelfMcpNewsServer('http://127.0.0.1:3001/mcp', 'fetch_news', '3001')).toBe(true);
    expect(isSelfMcpNewsServer('http://127.0.0.1:3101', 'fetch_news', '3001')).toBe(false);
    expect(isSelfMcpNewsServer('http://localhost:3001', 'custom_news_tool', '3001')).toBe(false);

    const saved = {
      MCP_NEWS_SERVER: process.env.MCP_NEWS_SERVER,
      MCP_NEWS_TOOL: process.env.MCP_NEWS_TOOL,
      MCP_SERVER_PORT: process.env.MCP_SERVER_PORT,
      NEWS_ADAPTERS: process.env.NEWS_ADAPTERS,
    };
    try {
      delete process.env.NEWS_ADAPTERS;
      process.env.MCP_SERVER_PORT = '3001';
      process.env.MCP_NEWS_TOOL = 'fetch_news';
      process.env.MCP_NEWS_SERVER = 'http://localhost:3001';
      expect(createNewsService().getAdapters().has('mcp-news-source')).toBe(false);

      process.env.MCP_NEWS_SERVER = 'http://127.0.0.1:3101';
      expect(createNewsService().getAdapters().has('mcp-news-source')).toBe(true);
    } finally {
      for (const [key, val] of Object.entries(saved)) {
        if (val === undefined) delete process.env[key];
        else process.env[key] = val;
      }
    }
  });

  it('validates market and dispatches macro in process_pipeline', async () => {
    await expect(process_pipeline({ market: 'macro' })).resolves.toEqual({ ok: true, market: 'macro' });
    expect(newsFetcher.runMacroFetch).toHaveBeenCalledTimes(1);
    await expect(process_pipeline({ market: 'invalid' as 'us' })).rejects.toThrow();
  });
});
