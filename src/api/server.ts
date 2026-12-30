import { createServer } from 'http';
import { attachWebSocketHub } from './ws';
import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import path from 'path';
import { config } from '../config';
import { logger } from '../utils/logger';
import routes from './routes';
import { escapeHtml } from '../services/notification/formatting';
import { isBrokerDeepLink } from '../services/notification/broker-link';

const app = express();

// CORS 配置 — 白名单模式，生产环境通过 CORS_ORIGINS 环境变量配置实际域名
const allowedOrigins = process.env.CORS_ORIGINS
  ? process.env.CORS_ORIGINS.split(',').map((o) => o.trim())
  : ['http://localhost:3000', 'http://localhost:3001',
    `http://localhost:${config.PORT}`, `http://127.0.0.1:${config.PORT}`];
const originDenied = new Error('Not allowed by CORS');

app.use(cors({
  origin: (origin, cb) => {
    // 允许无 Origin 头的请求（curl、服务端调用等）
    if (!origin) return cb(null, true);
    if (allowedOrigins.includes(origin)) return cb(null, true);
    return cb(originDenied);
  },
  credentials: true,
}));

app.use(express.json());

// 基础安全响应头
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});

// 请求追踪日志中间件
app.use((req, res, next) => {
  const start = Date.now();
  res.on('finish', () => {
    logger.info(`${req.method} ${req.path} ${res.statusCode} ${Date.now() - start}ms`);
  });
  next();
});

// Dashboard 静态文件服务（__dirname 编译后为 dist/api/，../../public 指向项目根目录）
app.use('/dashboard', express.static(path.join(__dirname, '../../public')));
// 共享前端 JS 模块（dashboard.html 中绝对路径 /js/ 引用）
app.use('/js', express.static(path.join(__dirname, '../../public/js')));

// Preserve old bookmarks without exposing the entire public directory at the root.
app.get(['/', '/index.html'], (_req, res) => res.redirect('/dashboard/dashboard.html'));
app.get(['/trade.html', '/dashboard.html'], (req, res) => {
  res.redirect('/dashboard' + req.originalUrl);
});
app.get(['/panel-:name.html', '/sentiment-suggestions.html'], (req, res) => {
  res.redirect('/dashboard/legacy/' + encodeURIComponent(path.basename(req.path)));
});

// Native broker schemes cannot be used directly in Discord link buttons.
app.get('/api/broker-link', (req, res) => {
  const url = req.query.url;
  res.set('Cache-Control', 'no-store');
  res.set('Referrer-Policy', 'no-referrer');
  if (typeof url !== 'string' || !isBrokerDeepLink(url)) {
    res.status(400).send('Invalid broker link');
    return;
  }
  res.type('html').send(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>前往券商下单</title><body><p>请在券商应用中核对订单后确认。</p><a href="${escapeHtml(url)}">前往券商下单</a></body></html>`);
});

// 路由
app.use('/api', routes);

// 全局错误处理中间件（必须在路由之后）
app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
  if (err === originDenied) {
    res.status(403).json({ error: '当前页面来源未获允许，请检查服务端 CORS_ORIGINS 配置。' });
    return;
  }
  logger.error('Unhandled API error:', err);
  res.status(500).json({ error: 'Internal server error' });
});

export const httpServer = createServer(app);
export const webSocketHub = attachWebSocketHub(httpServer);

export async function startAPIServer(): Promise<{ httpServer: typeof httpServer; webSocketHub: typeof webSocketHub }> {
  const host = config.API_HOST || '127.0.0.1';
  return new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(config.PORT, host, () => {
      httpServer.off('error', reject);
      logger.info(`API server listening on ${host}:${config.PORT}`);
      resolve({ httpServer, webSocketHub });
    });
  });
}

export { app };

