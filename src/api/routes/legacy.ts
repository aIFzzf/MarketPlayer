import { Router, Request, Response } from 'express';
import { query, queryOne } from '../../db/postgres';
import { logger } from '../../utils/logger';
import technicalRoutes from './technical';
import portfolioRoutes from './portfolio';

const router = Router();
router.use('/technical', technicalRoutes);
router.use('/portfolio', portfolioRoutes);

import { spawn } from 'child_process';

// 获取富途模拟盘实时持仓
router.get('/futu/positions', async (_req: Request, res: Response) => {
  return new Promise((resolve) => {
    const pythonCode = `
from futu import OpenSecTradeContext, TrdEnv, TrdMarket
import json
with OpenSecTradeContext(host='127.0.0.1', port=11111, filter_trdmarket=TrdMarket.US) as ctx:
    ret, data = ctx.position_list_query(trd_env=TrdEnv.SIMULATE, acc_id=9132532)
    if ret == 0 and len(data) > 0:
        cols = ['code', 'stock_name', 'qty', 'cost_price', 'market_val', 'pl_ratio', 'pl_val']
        existing = [c for c in cols if c in data.columns]
        print(data[existing].to_json(orient='records'))
    else:
        print('[]')
`;

    const child = spawn('python3', ['-c', pythonCode], {
      env: { PATH: process.env.PATH, HOME: process.env.HOME }
    });

    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (data) => { stdout += data.toString(); });
    child.stderr.on('data', (data) => { stderr += data.toString(); });

    child.on('close', (code) => {
      logger.info(`[futu/positions] stdout_len=${stdout.length}, stderr_len=${stderr.length}`);
      if (code === 0) {
        try {
          // 提取 JSON 数组：找到第一个 [ 开头的那行，提取该行及之后的内容
          const lines = stdout.split('\n');
          let jsonLine = '';

          for (const line of lines) {
            const trimmed = line.trim();
            if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
              jsonLine = trimmed;
              break;
            }
          }

          if (jsonLine) {
            const data = JSON.parse(jsonLine);
            res.json({ success: true, data });
          } else {
            res.json({ success: true, data: [] });
          }
        } catch (e: unknown) {
          logger.error(`[futu/positions] parse error: ${(e as Error).message}, stdout=${stdout.substring(0, 300)}`);
          res.json({ success: true, data: [] });
        }
      } else {
        res.status(500).json({ success: false, error: stderr || stdout });
      }
    });

    child.on('error', (err) => {
      logger.error(`[futu/positions] error=${err.message}`);
      res.status(500).json({ success: false, error: err.message });
    });
  });
});

// 获取富途模拟盘最近订单
router.get('/futu/orders', async (_req: Request, res: Response) => {
  return new Promise((resolve) => {
    const pythonCode = `
from futu import OpenSecTradeContext, TrdEnv, TrdMarket
import json
with OpenSecTradeContext(host='127.0.0.1', port=11111, filter_trdmarket=TrdMarket.US) as ctx:
    ret, data = ctx.order_list_query(trd_env=TrdEnv.SIMULATE, acc_id=9132532)
    if ret == 0 and len(data) > 0:
        cols = ['order_id', 'code', 'stock_name', 'trd_side', 'qty', 'dealt_qty', 'price', 'order_status', 'create_time']
        existing = [c for c in cols if c in data.columns]
        print(data[existing].tail(20).to_json(orient='records'))
    else:
        print('[]')
`;

    const child = spawn('python3', ['-c', pythonCode], {
      env: { PATH: process.env.PATH, HOME: process.env.HOME }
    });

    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (data) => { stdout += data.toString(); });
    child.stderr.on('data', (data) => { stderr += data.toString(); });

    child.on('close', (code) => {
      logger.info(`[futu/orders] stdout_len=${stdout.length}, stderr_len=${stderr.length}`);
      if (code === 0) {
        try {
          // 提取 JSON 数组：找到第一个 [ 开头的那行
          const lines = stdout.split('\n');
          let jsonLine = '';

          for (const line of lines) {
            const trimmed = line.trim();
            if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
              jsonLine = trimmed;
              break;
            }
          }

          if (jsonLine) {
            const data = JSON.parse(jsonLine);
            res.json({ success: true, data });
          } else {
            res.json({ success: true, data: [] });
          }
        } catch (e: unknown) {
          logger.error(`[futu/orders] parse error: ${(e as Error).message}, stdout=${stdout.substring(0, 300)}`);
          res.json({ success: true, data: [] });
        }
      } else {
        res.status(500).json({ success: false, error: stderr || stdout });
      }
    });

    child.on('error', (err) => {
      logger.error(`[futu/orders] error=${err.message}`);
      res.status(500).json({ success: false, error: err.message });
    });
  });
});

// ─── Dashboard 只读路由（无需认证）───────────────────────────────────────────

// 获取信号列表
router.get('/dashboard/signals', async (_req: Request, res: Response) => {
  try {
    const signals = await query(`
      SELECT s.id, s.symbol, s.market, s.direction, s.confidence,
             s.status, s.created_at
      FROM signals s
      ORDER BY s.created_at DESC
      LIMIT 20
    `);
    res.json({ success: true, data: signals });
  } catch (error) {
    logger.error('Error fetching signals:', error);
    res.json({ success: false, error: 'Database error' });
  }
});

// 获取新闻列表
router.get('/dashboard/news', async (_req: Request, res: Response) => {
  try {
    // 直接从 news_items 表读取（新闻监控系统写入此表）
    const news = await query(`
      SELECT
        id,
        title,
        source,
        symbols as related_symbols,
        published_at,
        ai_processed,
        ai_summary,
        to_jsonb(news_items)->>'sentiment' AS sentiment,
        market
      FROM news_items
      ORDER BY published_at DESC
      LIMIT 100
    `);

    res.json({ success: true, data: news });
  } catch (error) {
    logger.error('Error fetching news:', error);
    res.json({ success: false, error: 'Database error' });
  }
});

// 获取情绪信号
router.get('/sentiment/signals', async (req: Request, res: Response) => {
  try {
    const limit = parseInt(req.query.limit as string) || 50;
    const symbol = req.query.symbol as string;

    let queryStr = `
      SELECT
        id,
        symbol,
        action,
        type,
        reason,
        sentiment_score,
        momentum,
        confidence,
        priority,
        created_at
      FROM sentiment_signals
    `;

    const params: any[] = [];

    if (symbol) {
      queryStr += ` WHERE symbol = $1`;
      params.push(symbol);
      queryStr += ` ORDER BY created_at DESC LIMIT $2`;
      params.push(limit);
    } else {
      queryStr += ` ORDER BY created_at DESC LIMIT $1`;
      params.push(limit);
    }

    const signals = await query(queryStr, params);

    res.json({ success: true, data: signals });
  } catch (error) {
    logger.error('Error fetching sentiment signals:', error);
    res.json({ success: false, error: 'Database error' });
  }
});

// ─── 情绪建议审批API ────────────────────────────────────────────────────────

// 获取待审批建议
router.get('/sentiment/suggestions', async (req: Request, res: Response) => {
  try {
    const status = (req.query.status as string) || 'pending';
    const limit = parseInt(req.query.limit as string) || 50;

    const suggestions = await query(`
      SELECT
        id,
        symbol,
        event_type,
        sentiment_score,
        sentiment_change,
        momentum,
        agent_analysis,
        suggested_action,
        confidence,
        reason,
        risk_level,
        entry_price,
        stop_loss,
        take_profit,
        status,
        created_at,
        reviewed_at,
        reviewed_by,
        review_note
      FROM sentiment_suggestions
      WHERE status = $1
      ORDER BY created_at DESC
      LIMIT $2
    `, [status, limit]);

    res.json({ success: true, data: suggestions });
  } catch (error) {
    logger.error('Error fetching suggestions:', error);
    res.json({ success: false, error: 'Database error' });
  }
});

// 批准建议
router.post('/sentiment/suggestions/:id/approve', async (req: Request, res: Response) => {
  try {
    const suggestionId = parseInt(req.params.id);
    const { review_note } = req.body;
    const reviewed_by = res.locals.auth.userId || 'system';

    // 获取建议详情
    const suggestion = await queryOne(`
      SELECT * FROM sentiment_suggestions WHERE id = $1
    `, [suggestionId]);

    if (!suggestion) {
      res.status(404).json({ success: false, error: 'Suggestion not found' });
      return;
    }

    if (suggestion.status !== 'pending') {
      res.status(400).json({ success: false, error: 'Suggestion already reviewed' });
      return;
    }

    // 更新建议状态
    await query(`
      UPDATE sentiment_suggestions
      SET status = 'approved',
          reviewed_at = NOW(),
          reviewed_by = $1,
          review_note = $2
      WHERE id = $3
    `, [reviewed_by, review_note || null, suggestionId]);

    // 生成交易信号
    const signalResult = await query(`
      INSERT INTO sentiment_signals (
        symbol, action, type, reason,
        sentiment_score, momentum, confidence, priority,
        created_at
      ) VALUES ($1, $2, 'sentiment', $3, $4, $5, $6, $7, NOW())
      RETURNING id
    `, [
      suggestion.symbol,
      suggestion.suggestedAction,
      suggestion.reason,
      suggestion.sentimentScore,
      suggestion.momentum,
      suggestion.confidence,
      suggestion.riskLevel === 'HIGH' ? 'HIGH' : 'MEDIUM'
    ]);

    const signalId = signalResult[0].id;

    // === P0-2: 联动 strategy_positions ===
    // 检查是否已有持仓
    const existingPosition = await queryOne(`
      SELECT id, quantity FROM strategy_positions
      WHERE symbol = $1 AND status = 'open'
    `, [suggestion.symbol]);

    let positionAction = '';
    if (existingPosition) {
      // 已有持仓，根据信号调整
      if (suggestion.suggestedAction === 'BUY') {
        // 增持
        positionAction = `增持 ${suggestion.symbol}，当前持仓 ${existingPosition.quantity}股`;
        await query(`
          UPDATE strategy_positions SET
            quantity = quantity * 1.2,
            updated_at = NOW()
          WHERE id = $1
        `, [existingPosition.id]);
      } else if (suggestion.suggestedAction === 'SELL') {
        // 减持
        positionAction = `减持 ${suggestion.symbol}，当前持仓 ${existingPosition.quantity}股`;
        await query(`
          UPDATE strategy_positions SET
            quantity = quantity * 0.5,
            updated_at = NOW()
          WHERE id = $1
        `, [existingPosition.id]);
      }
    } else {
      // 新建模拟持仓记录（供策略消费）
      positionAction = `新建信号 ${suggestion.symbol} ${suggestion.suggestedAction}`;
      await query(`
        INSERT INTO strategy_positions (symbol, market, quantity, open_price, status, created_at)
        VALUES ($1, 'us', 100, 0, 'signal_pending', NOW())
      `, [suggestion.symbol]);
    }

    // === 更新状态 ===
    await query(`UPDATE sentiment_suggestions SET status = 'executed', executed_at = NOW() WHERE id = $1`, [suggestionId]);
    await query(`UPDATE sentiment_signals SET status = 'executed' WHERE id = $1`, [signalId]);

    // 发送飞书通知
    try {
      const { sendFeishuText } = await import('../../services/market/watcher/feishu-notify');
      const priorityEmoji = suggestion.riskLevel === 'HIGH' ? '🚨' : '✅';
      await sendFeishuText(`
${priorityEmoji} 模拟策略记录已更新（未向券商下单）

📊 股票：${suggestion.symbol}
🎯 操作：${suggestion.suggestedAction}
💯 置信度：${(suggestion.confidence * 100).toFixed(0)}%
📝 理由：${suggestion.reason}
📋 持仓联动：${positionAction}
👤 审批人：${reviewed_by}
      `);
    } catch (error) {
      logger.error('Failed to send Feishu notification:', error);
    }

    res.json({ success: true, signal_id: signalId, position_action: positionAction });
  } catch (error) {
    logger.error('Error approving suggestion:', error);
    res.status(500).json({ success: false, error: 'Server error' });
  }
});

// 拒绝建议
router.post('/sentiment/suggestions/:id/reject', async (req: Request, res: Response) => {
  try {
    const suggestionId = parseInt(req.params.id);
    const { review_note } = req.body;
    const reviewed_by = res.locals.auth.userId || 'system';

    if (!review_note) {
      res.status(400).json({ success: false, error: 'Review note is required for rejection' });
      return;
    }

    // 获取建议详情
    const suggestion = await queryOne(`
      SELECT * FROM sentiment_suggestions WHERE id = $1
    `, [suggestionId]);

    if (!suggestion) {
      res.status(404).json({ success: false, error: 'Suggestion not found' });
      return;
    }

    if (suggestion.status !== 'pending') {
      res.status(400).json({ success: false, error: 'Suggestion already reviewed' });
      return;
    }

    // 更新建议状态
    await query(`
      UPDATE sentiment_suggestions
      SET status = 'rejected',
          reviewed_at = NOW(),
          reviewed_by = $1,
          review_note = $2
      WHERE id = $3
    `, [reviewed_by, review_note, suggestionId]);

    res.json({ success: true });
  } catch (error) {
    logger.error('Error rejecting suggestion:', error);
    res.status(500).json({ success: false, error: 'Server error' });
  }
});

// 获取聚合统计
router.get('/dashboard/stats', async (_req: Request, res: Response) => {
  try {
    const [signalsTotal, signalsToday, signalsGenerated, signalsSent, newsToday] = await Promise.all([
      queryOne(`SELECT COUNT(*)::int as count FROM signals`),
      queryOne(`SELECT COUNT(*)::int as count FROM signals WHERE created_at >= CURRENT_DATE`),
      queryOne(`SELECT COUNT(*)::int as count FROM signals WHERE status = 'generated'`),
      queryOne(`SELECT COUNT(*)::int as count FROM signals WHERE status = 'sent'`),
      queryOne(`SELECT COUNT(*)::int as count FROM news_items WHERE created_at >= CURRENT_DATE`),
    ]);

    res.json({
      success: true,
      data: {
        totalSignals: signalsTotal?.count || 0,
        todaySignals: signalsToday?.count || 0,
        generatedSignals: signalsGenerated?.count || 0,
        sentSignals: signalsSent?.count || 0,
        todayNews: newsToday?.count || 0,
      }
    });
  } catch (error) {
    logger.error('Error fetching stats:', error);
    res.json({ success: false, error: 'Database error' });
  }
});

// 获取系统日志（从日志文件读取）
router.get('/dashboard/system', async (_req: Request, res: Response) => {
  try {
    // 从日志目录读取最近的日志
    const fs = await import('fs');
    const path = await import('path');
    const logPath = path.join(process.cwd(), 'logs/combined.log');

    if (fs.existsSync(logPath)) {
      const content = fs.readFileSync(logPath, 'utf-8');
      const lines = content.split('\n').filter(l => l.includes('info')).slice(-10);
      const logs = lines.map((line, i) => {
        try {
          const obj = JSON.parse(line);
          return {
            id: `log_${i}`,
            agent_id: 'system',
            input_summary: obj.message || '-',
            output_summary: obj.level || '-',
            status: 'success',
            timestamp: obj.timestamp || new Date().toISOString()
          };
        } catch {
          return null;
        }
      }).filter(Boolean);
      res.json({ success: true, data: logs });
    } else {
      res.json({ success: true, data: [] });
    }
  } catch (error) {
    logger.error('Error fetching system logs:', error);
    res.json({ success: false, error: 'System error' });
  }
});

// ==================== Watchlist API ====================
router.get('/watchlist', async (req: Request, res: Response): Promise<void> => {
  try {
    const market = req.query.market as string;
    const sql = market
      ? 'SELECT symbol, name, market, sector, sector_rank, is_active, is_tradeable, created_at FROM watchlist WHERE market = $1 AND is_active = true ORDER BY sector_rank'
      : 'SELECT symbol, name, market, sector, sector_rank, is_active, is_tradeable, created_at FROM watchlist ORDER BY market, sector, sector_rank';
    const params = market ? [market] : [];
    const result = await query(sql, params);
    res.json({ success: true, data: result });
  } catch (error) {
    logger.error('watchlist error:', error);
    res.json({ success: false, error: String(error) });
  }
});

router.post('/watchlist', async (req: Request, res: Response): Promise<void> => {
  try {
    const { symbol, name, market, sector, sector_rank, is_tradeable } = req.body;
    await query(
      `INSERT INTO watchlist (symbol, name, market, sector, sector_rank, is_tradeable, added_by, added_reason)
       VALUES ($1, $2, $3, $4, $5, $6, 'manual', 'API添加')
       ON CONFLICT DO NOTHING`,
      [symbol, name || symbol, market, sector || '未分类', sector_rank || 99, is_tradeable ?? true]
    );
    await query(
      `INSERT INTO watchlist_history (symbol, market, action, reason, operator) VALUES ($1, $2, 'added', $3, 'manual')`,
      [symbol, market, 'API添加']
    );
    res.json({ success: true, message: `${symbol} 已添加` });
  } catch (error) {
    logger.error('watchlist add error:', error);
    res.json({ success: false, error: String(error) });
  }
});

router.put('/watchlist/:symbol', async (req: Request, res: Response): Promise<void> => {
  try {
    const { symbol } = req.params;
    const { is_active, market } = req.body;
    await query(
      `UPDATE watchlist SET is_active = $1, updated_at = NOW() WHERE symbol = $2 AND market = $3`,
      [is_active ?? true, symbol, market]
    );
    await query(
      `INSERT INTO watchlist_history (symbol, market, action, reason, operator) VALUES ($1, $2, $3, $4, 'manual')`,
      [symbol, market, is_active ? 'resumed' : 'paused', 'API操作']
    );
    res.json({ success: true });
  } catch (error) {
    logger.error('watchlist update error:', error);
    res.json({ success: false, error: String(error) });
  }
});

router.delete('/watchlist/:symbol', async (req: Request, res: Response): Promise<void> => {
  try {
    const { symbol } = req.params;
    const { market } = req.body;
    await query(
      `UPDATE watchlist SET is_active = false, removed_at = NOW(), removed_reason = 'API删除' WHERE symbol = $1 AND market = $2`,
      [symbol, market]
    );
    await query(
      `INSERT INTO watchlist_history (symbol, market, action, reason, operator) VALUES ($1, $2, 'removed', $3, 'manual')`,
      [symbol, market, 'API删除']
    );
    res.json({ success: true });
  } catch (error) {
    logger.error('watchlist delete error:', error);
    res.json({ success: false, error: String(error) });
  }
});

export default router;
