import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { requireTradingAuth } from '../auth';
import { backtestRequestSchema, runBacktest } from '../../services/quant/backtest';
import { scanRequestSchema, scanWatchlistStrategy } from '../../services/quant/scanner';
import { logger } from '../../utils/logger';

const router = Router();
router.use(requireTradingAuth, (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
router.post('/backtest', (req, res, next) => {
  void (async () => {
    const request = backtestRequestSchema.parse(req.body);
    res.json(await runBacktest(request));
  })().catch(next);
});
router.post('/scan', (req, res, next) => {
  void (async () => {
    const request = scanRequestSchema.parse(req.body);
    res.json(await scanWatchlistStrategy(res.locals.auth.userId, request));
  })().catch(next);
});
router.use((error: unknown, req: Request, res: Response, _next: NextFunction) => {
  const action = req.path === '/scan' ? 'scan' : 'backtest';
  if (error instanceof z.ZodError) {
    res.status(400).json({ error: `Invalid ${action} request`, details: error.issues });
    return;
  }
  logger.error(`Quant ${action} failed`);
  res.status(500).json({ error: action === 'scan' ? 'Scanner unavailable' : 'Backtest unavailable' });
});
export default router;
