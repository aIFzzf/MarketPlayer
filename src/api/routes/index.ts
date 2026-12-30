import crypto from 'crypto';
import legacyRoutes from './legacy';
import express, { Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { query, queryOne } from '../../db/postgres';
import { getUserByDiscordId, getUserByEmail, upsertUserByEmail, createUser, getManualPositions } from '../../db/queries';
import { config } from '../../config';
import { logger } from '../../utils/logger';
import { handleFeishuEvent } from '../../services/feishu/handler';

import { requireAuth, requireAdmin, requireTradingAuth, resolveTokenUser, issueTradingToken, AuthPayload } from '../auth';
import tradeRoutes from './trade';
import accountRoutes from './account';
import rulesRoutes from './rules';
import quantRoutes, { paperRoutes } from './quant';
import governanceRoutes from './governance';
import dualLoopRoutes from './dual-loop';

const router = express.Router();
router.use('/trade/quant', quantRoutes);
router.use('/trade/paper', paperRoutes);
router.use('/dual-loop', dualLoopRoutes);
router.use(tradeRoutes);
router.use('/account', accountRoutes);
router.use('/rules', rulesRoutes);
router.use('/governance', governanceRoutes);
// Keep the original paths, but require an administrator for shared legacy data.
router.use(['/technical', '/portfolio', '/sentiment', '/dashboard', '/watchlist', '/futu'], requireAuth, requireAdmin);
router.use(legacyRoutes);

// ─── 公开端点 ──────────────────────────────────────────────────────────────────

// 健康检查
router.get('/health', (_req: Request, res: Response) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

const seenFeishuWebhookEvents = new Map<string, number>();

function isDuplicateFeishuEvent(eventId: string | undefined): boolean {
  if (!eventId) return false;
  const now = Date.now();
  if (seenFeishuWebhookEvents.size > 500) {
    for (const [key, ts] of seenFeishuWebhookEvents) {
      if (now - ts > 10 * 60_000) seenFeishuWebhookEvents.delete(key);
    }
  }
  const prev = seenFeishuWebhookEvents.get(eventId);
  if (prev && now - prev <= 10 * 60_000) return true;
  seenFeishuWebhookEvents.set(eventId, now);
  return false;
}

// 飞书事件回调（Fail-Closed：未配置 FEISHU_VERIFICATION_TOKEN 时拒绝外部请求）
router.post('/feishu/webhook', async (req: Request, res: Response): Promise<void> => {
  try {
    const expectedToken = (config.FEISHU_VERIFICATION_TOKEN ?? process.env.FEISHU_VERIFICATION_TOKEN)?.trim();
    if (!expectedToken) {
      res.status(503).json({ error: 'Feishu webhook verification token not configured; use WS long-connection instead' });
      return;
    }

    const token = String(req.body?.header?.token ?? req.body?.token ?? '');
    if (!token || !timingSafeEquals(expectedToken, token)) {
      res.status(401).json({ error: 'Invalid verification token' });
      return;
    }

    const isUrlVerification =
      req.body?.header?.event_type === 'url_verification' || req.body?.type === 'url_verification';
    const createTimeRaw = req.body?.header?.create_time;
    if (!isUrlVerification) {
      const tsNum = Number(createTimeRaw);
      const tsMs = tsNum > 1e12 ? tsNum : tsNum * 1000;
      if (!createTimeRaw || !Number.isFinite(tsMs) || tsMs <= 0) {
        res.status(401).json({ error: 'Missing or invalid Feishu event timestamp' });
        return;
      }
      if (Math.abs(Date.now() - tsMs) > 5 * 60_000) {
        res.status(401).json({ error: 'Stale Feishu webhook event' });
        return;
      }
    }

    const eventId = req.body?.header?.event_id;
    if (isDuplicateFeishuEvent(eventId)) {
      res.json({ code: 0, duplicate: true });
      return;
    }

    const result = await handleFeishuEvent(req.body);
    res.json(result);
  } catch (error) {
    logger.error('Error handling Feishu webhook:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// 注册用户（Discord Bot 内部调用，需 admin token）
router.post('/users', requireAuth, requireAdmin, async (req: Request, res: Response): Promise<void> => {
  try {
    const { discordUserId, discordUsername, riskPreference } = req.body as {
      discordUserId?: string;
      discordUsername?: string;
      riskPreference?: string;
    };

    if (!discordUserId || !discordUsername) {
      res.status(400).json({ error: 'discordUserId and discordUsername are required' });
      return;
    }

    const existing = await getUserByDiscordId(discordUserId);
    if (existing) {
      res.status(409).json({ error: 'User already exists', user: existing });
      return;
    }

    const user = await createUser({ discordUserId, discordUsername, riskPreference });
    res.status(201).json(user);
  } catch (error) {
    logger.error('Error creating user:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Legacy user resources remain available to their owner and administrators.
router.get('/users/:discordUserId', requireTradingAuth, async (req: Request, res: Response): Promise<void> => {
  try {
    const user = await getUserByDiscordId(req.params.discordUserId);
    const auth = res.locals.auth as AuthPayload;
    if (!user || (auth.role !== 'admin' && user.id !== auth.userId)) {
      res.status(404).json({ error: 'User not found' });
      return;
    }
    res.json(user);
  } catch (error) {
    logger.error('Error fetching user:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});
router.use('/users/:userId/*', requireTradingAuth, (req: Request, res: Response, next: NextFunction) => {
  const auth = res.locals.auth as AuthPayload;
  if (auth.role !== 'admin' && req.params.userId !== auth.userId) {
    res.status(404).json({ error: 'User resource not found' });
    return;
  }
  next();
});

// 获取用户信号历史
router.get('/users/:userId/signals', async (req: Request, res: Response) => {
  try {
    const limit = Math.min(parseInt(String(req.query.limit ?? '50')), 100);
    const signals = await query(`
      SELECT sd.*, s.symbol, s.market, s.direction, s.confidence, s.suggested_position_pct
      FROM signal_deliveries sd
      JOIN signals s ON sd.signal_id = s.id
      WHERE sd.user_id = $1
      ORDER BY sd.sent_at DESC
      LIMIT $2
    `, [req.params.userId, limit]);

    res.json(signals);
  } catch (error) {
    logger.error('Error fetching signals:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// 获取用户持仓（手动持仓）
router.get('/users/:userId/positions', async (req: Request, res: Response) => {
  try {
    const positions = await getManualPositions(req.params.userId);
    res.json(positions);
  } catch (error) {
    logger.error('Error fetching positions:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// 获取用户订单历史
router.get('/users/:userId/orders', async (req: Request, res: Response) => {
  try {
    const limit = Math.min(parseInt(String(req.query.limit ?? '50')), 100);
    const orders = await query(`
      SELECT o.*, sd.adjusted_position_pct
      FROM orders o
      LEFT JOIN signal_deliveries sd ON o.delivery_id = sd.id
      WHERE o.user_id = $1
      ORDER BY o.created_at DESC
      LIMIT $2
    `, [req.params.userId, limit]);

    res.json(orders);
  } catch (error) {
    logger.error('Error fetching orders:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ─── 管理员端点 ────────────────────────────────────────────────────────────────

// 获取AI成本统计
router.get('/admin/costs', requireAuth, requireAdmin, async (_req: Request, res: Response) => {
  try {
    const today = await queryOne(`
      SELECT
        COUNT(*)::int AS call_count,
        ROUND(SUM(estimated_cost_usd)::numeric, 4) AS total_cost_usd
      FROM ai_cost_logs
      WHERE created_at >= CURRENT_DATE
    `);

    const thisMonth = await queryOne(`
      SELECT
        COUNT(*)::int AS call_count,
        ROUND(SUM(estimated_cost_usd)::numeric, 4) AS total_cost_usd
      FROM ai_cost_logs
      WHERE created_at >= DATE_TRUNC('month', CURRENT_DATE)
    `);

    const byCallType = await query(`
      SELECT call_type, COUNT(*)::int AS call_count,
             ROUND(SUM(estimated_cost_usd)::numeric, 4) AS total_cost_usd
      FROM ai_cost_logs
      WHERE created_at >= CURRENT_DATE
      GROUP BY call_type
      ORDER BY total_cost_usd DESC
    `);

    res.json({ today, thisMonth, byCallType });
  } catch (error) {
    logger.error('Error fetching costs:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// 获取所有订单（管理员视图）
router.get('/admin/orders', requireAuth, requireAdmin, async (req: Request, res: Response) => {
  try {
    const limit = Math.min(parseInt(String(req.query.limit ?? '100')), 500);
    const status = req.query.status as string | undefined;

    const conditions = status ? 'WHERE o.status = $2' : '';
    const params = status ? [limit, status] : [limit];

    const orders = await query(`
      SELECT o.*, u.discord_username
      FROM orders o
      JOIN users u ON o.user_id = u.id
      ${conditions}
      ORDER BY o.created_at DESC
      LIMIT $1
    `, params);

    res.json(orders);
  } catch (error) {
    logger.error('Error fetching admin orders:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ─── Admin Dashboard 端点 ──────────────────────────────────────────────────────

// 聚合统计数据
router.get('/admin/dashboard/stats', requireAuth, requireAdmin, async (_req: Request, res: Response) => {
  try {
    const [news, signals, orders, deliveries, protections] = await Promise.all([
      queryOne(`
        SELECT
          COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE created_at >= CURRENT_DATE)::int AS today,
          COUNT(*) FILTER (WHERE ai_processed = true)::int AS ai_processed,
          COUNT(*) FILTER (WHERE ai_processed = false)::int AS pending
        FROM news_items
      `),
      queryOne(`
        SELECT
          COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE created_at >= CURRENT_DATE)::int AS today,
          COALESCE(ROUND(AVG(confidence), 1), 0) AS avg_confidence
        FROM signals
      `),
      queryOne(`
        SELECT
          COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE created_at >= CURRENT_DATE)::int AS today,
          COUNT(*) FILTER (WHERE status = 'filled')::int AS filled,
          COUNT(*) FILTER (WHERE status = 'failed')::int AS failed
        FROM orders
      `),
      queryOne(`
        SELECT
          COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE status = 'pending')::int AS pending,
          COUNT(*) FILTER (WHERE status = 'sent')::int AS sent,
          COUNT(*) FILTER (WHERE status = 'confirmed')::int AS confirmed,
          COUNT(*) FILTER (WHERE status = 'ignored')::int AS ignored,
          COUNT(*) FILTER (WHERE status = 'expired')::int AS expired,
          COUNT(*) FILTER (WHERE status = 'order_placed')::int AS order_placed,
          COUNT(*) FILTER (WHERE status = 'order_failed')::int AS order_failed,
          COUNT(*) FILTER (WHERE status = 'completed')::int AS completed
        FROM signal_deliveries
      `),
      queryOne(`
        SELECT COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE status = 'pending_entry')::int AS pending_entry,
          COUNT(*) FILTER (WHERE status = 'active')::int AS active,
          COUNT(*) FILTER (WHERE status = 'triggered')::int AS triggered,
          COUNT(*) FILTER (WHERE status = 'cancelled')::int AS cancelled,
          COUNT(*) FILTER (WHERE status = 'completed')::int AS completed
        FROM position_protections
      `),
    ]);

    res.json({
      news: {
        total: news?.total ?? 0,
        today: news?.today ?? 0,
        aiProcessed: news?.aiProcessed ?? 0,
        pending: news?.pending ?? 0,
      },
      signals: {
        total: signals?.total ?? 0,
        today: signals?.today ?? 0,
        avgConfidence: Number(signals?.avgConfidence) || 0,
      },
      orders: {
        total: orders?.total ?? 0,
        today: orders?.today ?? 0,
        filled: orders?.filled ?? 0,
        failed: orders?.failed ?? 0,
      },
      deliveries: {
        total: deliveries?.total ?? 0,
        pending: deliveries?.pending ?? 0,
        sent: deliveries?.sent ?? 0,
        confirmed: deliveries?.confirmed ?? 0,
        ignored: deliveries?.ignored ?? 0,
        expired: deliveries?.expired ?? 0,
        orderPlaced: deliveries?.orderPlaced ?? 0,
        orderFailed: deliveries?.orderFailed ?? 0,
        completed: deliveries?.completed ?? 0,
      },
      protections: {
        total: protections?.total ?? 0,
        pendingEntry: protections?.pendingEntry ?? 0,
        active: protections?.active ?? 0,
        triggered: protections?.triggered ?? 0,
        cancelled: protections?.cancelled ?? 0,
        completed: protections?.completed ?? 0,
      },
    });
  } catch (error) {
    logger.error('Error fetching dashboard stats:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// 资讯列表
router.get('/admin/dashboard/news', requireAuth, requireAdmin, async (req: Request, res: Response) => {
  try {
    const limit = Math.min(parseInt(String(req.query.limit ?? '50')), 100);
    const rows = await query(`
      SELECT
        id, title, source, market, symbols,
        ai_summary, ai_processed, ai_processed_at,
        published_at, created_at
      FROM news_items
      ORDER BY created_at DESC
      LIMIT $1
    `, [limit]);

    res.json(rows);
  } catch (error) {
    logger.error('Error fetching dashboard news:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// 信号列表（含推送统计）
router.get('/admin/dashboard/signals', requireAuth, requireAdmin, async (req: Request, res: Response) => {
  try {
    const limit = Math.min(parseInt(String(req.query.limit ?? '50')), 100);
    const rows = await query(`
      SELECT * FROM (
        SELECT DISTINCT ON (s.symbol, s.market)
          s.id, s.symbol, s.market, s.direction,
          s.confidence, s.suggested_position_pct, s.reasoning,
          s.stop_loss_pct, s.take_profit_pct, s.trailing_stop_pct, s.status,
          s.expires_at, s.created_at,
          COUNT(sd.id)::int AS delivery_count,
          COUNT(sd.id) FILTER (WHERE sd.status = 'pending')::int AS pending_count,
          COUNT(sd.id) FILTER (WHERE sd.status = 'completed')::int AS completed_count
        FROM signals s
        LEFT JOIN signal_deliveries sd ON s.id = sd.signal_id
        GROUP BY s.id
        ORDER BY s.symbol, s.market, s.created_at DESC
      ) deduped
      ORDER BY created_at DESC
      LIMIT $1
    `, [limit]);

    res.json(rows);
  } catch (error) {
    logger.error('Error fetching dashboard signals:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// 推送记录列表（管理员视图）
router.get('/admin/deliveries', requireAuth, requireAdmin, async (req: Request, res: Response) => {
  try {
    const limit = Math.min(parseInt(String(req.query.limit ?? '100')), 500);
    const status = req.query.status as string | undefined;

    const conditions = status ? 'WHERE sd.status = $2' : '';
    const params: (number | string)[] = status ? [limit, status] : [limit];

    const rows = await query(`
      SELECT
        sd.id, sd.sent_at, sd.status,
        sd.adjusted_position_pct, sd.override_risk_warning,
        sd.risk_check_result, sd.confirmed_at, sd.ignored_at,
        u.discord_username,
        s.symbol, s.market, s.direction, s.confidence
      FROM signal_deliveries sd
      JOIN signals s ON sd.signal_id = s.id
      JOIN users u ON sd.user_id = u.id
      ${conditions}
      ORDER BY sd.sent_at DESC
      LIMIT $1
    `, params);

    res.json(rows);
  } catch (error) {
    logger.error('Error fetching admin deliveries:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// 用户列表（管理员视图，含信号数和订单数统计）
router.get('/admin/users', requireAuth, requireAdmin, async (req: Request, res: Response) => {
  try {
    const limit = Math.min(parseInt(String(req.query.limit ?? '100')), 500);

    const rows = await query(`
      SELECT
        u.id, u.discord_username, u.risk_preference,
        u.custom_single_position_limit, u.custom_total_position_limit,
        u.daily_signal_limit, u.is_active, u.created_at,
        COUNT(DISTINCT sd.id)::int AS signal_count,
        COUNT(DISTINCT o.id)::int  AS order_count
      FROM users u
      LEFT JOIN signal_deliveries sd ON sd.user_id = u.id
      LEFT JOIN orders o ON o.user_id = u.id
      GROUP BY u.id
      ORDER BY u.created_at DESC
      LIMIT $1
    `, [limit]);

    res.json(rows);
  } catch (error) {
    logger.error('Error fetching admin users:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Admin protection inventory, including pending/triggered and completed records.
router.get('/admin/protections', requireAuth, requireAdmin, async (req: Request, res: Response) => {
  const parsed = z.object({
    limit: z.coerce.number().int().min(1).max(500).default(100),
    status: z.enum(['pending_entry', 'active', 'triggered', 'cancelled', 'completed']).optional(),
  }).safeParse(req.query);
  if (!parsed.success) { res.status(400).json({ error: 'Invalid request', details: parsed.error.issues }); return; }
  try {
    const { limit, status } = parsed.data;
    const rows = await query(`SELECT p.*, u.discord_username FROM position_protections p
      JOIN users u ON p.user_id = u.id ${status ? 'WHERE p.status = $2' : ''}
      ORDER BY p.created_at DESC LIMIT $1`, status ? [limit, status] : [limit]);
    res.json(rows);
  } catch (error) {
    logger.error('Error fetching admin protections:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

const authRateLimitBuckets = new Map<string, number[]>();

export function resetAuthRateLimiter(): void {
  authRateLimitBuckets.clear();
}

function timingSafeEquals(expected: string, provided: string): boolean {
  const expectedBuf = Buffer.from(expected, 'utf8');
  const providedBuf = Buffer.from(provided, 'utf8');
  return expectedBuf.length === providedBuf.length && crypto.timingSafeEqual(expectedBuf, providedBuf);
}

function authRateLimit(req: Request, res: Response, next: NextFunction): void {
  const windowMs = Math.max(1_000, Number(process.env.AUTH_RATE_LIMIT_WINDOW_MS) || 60_000);
  const maxRequests = Math.max(1, Number(process.env.AUTH_RATE_LIMIT_MAX) || 30);
  const ip = req.ip || req.socket?.remoteAddress || 'unknown';
  const now = Date.now();
  const cutoff = now - windowMs;

  if (authRateLimitBuckets.size > 1000) {
    for (const [key, timestamps] of authRateLimitBuckets) {
      const fresh = timestamps.filter(ts => ts > cutoff);
      if (fresh.length === 0) authRateLimitBuckets.delete(key);
      else authRateLimitBuckets.set(key, fresh);
    }
  }

  const timestamps = (authRateLimitBuckets.get(ip) ?? []).filter(ts => ts > cutoff);
  if (timestamps.length >= maxRequests) {
    const retryAfterSec = Math.max(1, Math.ceil((timestamps[0] + windowMs - now) / 1000));
    res.set('Retry-After', String(retryAfterSec));
    res.status(429).json({ error: 'Too many authentication attempts, please try again later' });
    return;
  }
  timestamps.push(now);
  authRateLimitBuckets.set(ip, timestamps);
  next();
}

const tokenRequest = z.object({
  email: z.string().trim().email().max(254).transform(email => email.toLowerCase()).optional(),
  discordUserId: z.string().trim().regex(/^\d+$/).max(32).optional(),
  discordUsername: z.string().trim().min(1).max(100).optional(),
  passcode: z.string().max(256).optional(),
  adminSecret: z.string().max(256).optional(),
}).refine(value => Boolean(value.email) !== Boolean(value.discordUserId), 'Provide email or discordUserId');
// Identity exchange with optional AUTH_PASSCODE / ADMIN_TOKEN_SECRET enforcement and IP rate limiting.
function tokenEndpoint(adminOnly: boolean) {
  return async (req: Request, res: Response): Promise<void> => {
    const parsed = tokenRequest.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: 'Invalid request', details: parsed.error.issues }); return; }
    const { email, discordUserId, discordUsername, passcode, adminSecret } = parsed.data;
    const isAdminEmail = Boolean(email && config.ADMIN_EMAIL && email === config.ADMIN_EMAIL.trim().toLowerCase());
    const isAdminDiscord = Boolean(discordUserId && config.ADMIN_DISCORD_USER_ID && discordUserId === config.ADMIN_DISCORD_USER_ID);
    const isAdminIdentity = isAdminEmail || isAdminDiscord;

    const requiredAdminSecret = (config.ADMIN_TOKEN_SECRET ?? process.env.ADMIN_TOKEN_SECRET)?.trim();
    if (!requiredAdminSecret && config.NODE_ENV === 'production' && (adminOnly || isAdminIdentity)) {
      res.status(503).json({ error: 'ADMIN_TOKEN_SECRET must be configured in production' });
      return;
    }
    if (requiredAdminSecret && (adminOnly || isAdminIdentity)) {
      const providedAdminSecret = (
        adminSecret
        ?? passcode
        ?? req.header('x-admin-token-secret')
        ?? req.header('x-admin-secret')
        ?? ''
      ).trim();
      if (!providedAdminSecret || !timingSafeEquals(requiredAdminSecret, providedAdminSecret)) {
        res.status(401).json({ error: 'Invalid or missing admin token secret' });
        return;
      }
    }

    const requiredPasscode = (config.AUTH_PASSCODE ?? process.env.AUTH_PASSCODE)?.trim();
    if (!requiredPasscode && config.NODE_ENV === 'production' && !adminOnly) {
      res.status(503).json({ error: 'AUTH_PASSCODE must be configured in production' });
      return;
    }
    if (requiredPasscode && !adminOnly) {
      const providedPasscode = (passcode ?? req.header('x-auth-passcode') ?? '').trim();
      if (!providedPasscode || !timingSafeEquals(requiredPasscode, providedPasscode)) {
        res.status(401).json({ error: 'Invalid or missing auth passcode' });
        return;
      }
    }

    if (adminOnly && (email ? !isAdminEmail : !isAdminDiscord)) {
      res.status(403).json({ error: 'Not authorized' });
      return;
    }
    try {
      const user = email
        ? await (isAdminEmail ? upsertUserByEmail(email) : getUserByEmail(email))
        : await resolveTokenUser(discordUserId!, discordUsername);
      if (!user?.isActive) { res.status(403).json({ error: 'Active user required' }); return; }
      res.json(email ? issueTradingToken(user, isAdminEmail ? 'admin' : 'user') : issueTradingToken(user));
    } catch (error) {
      logger.error('Error generating trading token:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  };
}
router.post('/auth/token', authRateLimit, tokenEndpoint(false));
router.post('/admin/token', authRateLimit, tokenEndpoint(true));
router.get('/auth/me', requireTradingAuth, (req: Request, res: Response) => {
  const { userId, role } = res.locals.auth as AuthPayload;
  res.json({ userId, role: role ?? 'user' });
});

export default router;
