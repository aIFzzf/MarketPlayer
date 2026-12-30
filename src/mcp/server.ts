/**
 * MCP 工具服务器 — Agent 可调用层
 *
 * 将系统各模块的关键函数暴露为 HTTP 工具端点，供 AI Agent 按需调用。
 * 运行模式：
 *   - 独立进程: MCP_SERVER_PORT=3001 ts-node src/mcp/server.ts
 *   - 随主服务: 在 src/index.ts 中设置 MCP_SERVER_PORT 后自动启动
 *
 * 调用格式（与现有 callMCP 兼容）：
 *   POST http://localhost:{MCP_SERVER_PORT}/tools/{toolName}
 *   Content-Type: application/json
 *   Body: { ...params } 或 { arguments: { ...params } }
 */

import crypto from 'crypto';
import express, { Request, Response, NextFunction } from 'express';
import { Server } from 'http';
import { z } from 'zod';
import { logger } from '../utils/logger';
import { TradeError } from '../services/trading';

import { fetch_news, process_pipeline } from './tools/news';
import { analyze_news, generate_signal } from './tools/analysis';
import { check_risk } from './tools/risk';
import { get_positions, get_account, get_broker_balance } from './tools/position';
import { get_deliveries, get_delivery, confirm_order } from './tools/order';
import { execute_longbridge_order, cancel_longbridge_order } from './tools/execute-order';
import { get_quote, get_market_analysis } from './tools/market';
import { get_protections, close_protection } from './tools/protection';

// ─── 工具注册表 ───────────────────────────────────────────────────────────────

const tools: Record<string, (body: any) => Promise<any>> = {
  // 资讯
  fetch_news,
  process_pipeline,
  // AI 分析
  analyze_news,
  generate_signal,
  // 风控
  check_risk,
  // 持仓 / 账户
  get_positions,
  get_account,
  get_broker_balance,
  // 订单
  get_deliveries,
  get_delivery,
  confirm_order,
  // 长桥下单
  execute_longbridge_order,
  cancel_longbridge_order,
  get_quote,
  get_market_analysis,
  get_protections,
  close_protection,
};

// ─── Express 路由 ─────────────────────────────────────────────────────────────

export const app = express();
app.use(express.json());

const MCP_WRITE_TOOLS = new Set([
  'execute_longbridge_order',
  'cancel_longbridge_order',
  'confirm_order',
  'close_protection',
]);

function requireMcpAuth(req: Request, res: Response, next: NextFunction): void {
  const expectedToken = process.env.MCP_AUTH_TOKEN?.trim();
  if (!expectedToken) {
    if (process.env.NODE_ENV !== 'test' && MCP_WRITE_TOOLS.has(req.params?.name ?? '')) {
      res.status(401).json({ error: 'MCP_AUTH_TOKEN is required for write/trading tools' });
      return;
    }
    next();
    return;
  }
  const authHeader = req.header('authorization') ?? '';
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  const provided = match?.[1]?.trim() ?? '';
  const expectedBuf = Buffer.from(expectedToken, 'utf8');
  const providedBuf = Buffer.from(provided, 'utf8');
  if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
    res.status(401).json({ error: 'Unauthorized: valid MCP Bearer token required' });
    return;
  }
  next();
}

/** 列出所有已注册工具 */
app.get('/tools', requireMcpAuth, (_req, res) => {
  res.json({
    tools: Object.keys(tools),
    count: Object.keys(tools).length,
  });
});

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Unwrap MCP `{ arguments: { ...params } }` envelopes (such as `MCPClient.callTool`)
 * while preserving direct flat `{ ...params }` request bodies.
 */
export function extractToolParams(body: unknown): unknown {
  if (
    isPlainObject(body) &&
    Object.keys(body).length === 1 &&
    Object.hasOwn(body, 'arguments') &&
    isPlainObject(body.arguments)
  ) {
    return body.arguments;
  }
  return body ?? {};
}

/** 调用工具 */
app.post('/tools/:name', requireMcpAuth, async (req, res) => {
  const { name } = req.params;
  const handler = Object.hasOwn(tools, name) ? tools[name] : undefined;
  if (!handler) {
    res.status(404).json({ error: `Unknown tool: ${name}` });
    return;
  }
  try {
    const result = await handler(extractToolParams(req.body));
    res.json(result);
  } catch (err: unknown) {
    if (err instanceof z.ZodError) { res.status(400).json({ error: 'Invalid request', details: err.issues }); return; }
    if (err instanceof TradeError) { res.status(err.status).json({ error: err.message, details: err.details }); return; }
    logger.error(`[MCP] tool error [${name}]:`, err);
    res.status(500).json({ error: 'Internal error' });
  }
});

/** 健康检查 */
app.get('/health', (_req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// ─── 启动函数（被 index.ts 调用，或独立运行）─────────────────────────────────

export function startMCPServer(port: number, host = process.env.MCP_HOST?.trim() || '127.0.0.1'): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = app.listen(port, host, () => {
      server.off('error', reject);
      logger.info(`MCP tool server listening on ${host}:${port}`);
      logger.info(`Tools: ${Object.keys(tools).join(', ')}`);
      resolve(server);
    });
    server.once('error', reject);
  });
}

// 独立进程入口（初始化 DB/Redis 后再启动）
if (require.main === module) {
  const port = parseInt(process.env.MCP_SERVER_PORT ?? '3001', 10);
  let server: Server | undefined;
  let closing: Promise<void> | undefined;
  const shutdown = (): Promise<void> => {
    if (closing) return closing;
    closing = (async () => {
      const failures: unknown[] = [];
      const close = async (name: string, work: () => Promise<unknown> | void): Promise<void> => {
        try { await work(); }
        catch (error) { failures.push(error); logger.error(`Failed to close ${name}`, error); }
      };
      const { closePostgres } = await import('../db/postgres');
      const { closeRedis } = await import('../db/redis');
      const { closeTradingEventBus } = await import('../services/notification/events');
      await close('MCP server', () => new Promise<void>((resolve, reject) => {
        if (!server?.listening) { resolve(); return; }
        server.close(error => error ? reject(error) : resolve());
        server.closeIdleConnections();
      }));
      await close('trading events', () => closeTradingEventBus());
      await close('Postgres', () => closePostgres());
      await close('Redis', () => closeRedis());
      if (failures.length) process.exitCode = 1;
    })();
    return closing;
  };
  (async () => {
    const { initPostgres } = await import('../db/postgres');
    const { initRedis } = await import('../db/redis');
    await initPostgres();
    await initRedis();
    server = await startMCPServer(port);
    process.once('SIGTERM', () => { void shutdown(); });
    process.once('SIGINT', () => { void shutdown(); });
  })().catch(async err => {
    logger.error('Failed to start MCP server:', err);
    process.exitCode = 1;
    await shutdown();
  });
}
