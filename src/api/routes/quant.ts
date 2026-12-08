import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { requireTradingAuth } from '../auth';
import { backtestRequestSchema, runBacktest } from '../../services/quant/backtest';
import { logger } from '../../utils/logger';

const router = Router();
router.use(requireTradingAuth, (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
router.post('/backtest', (req, res, next) => {
  void (async () => {
    const request = backtestRequestSchema.parse(req.body);
    res.json(await runBacktest(request));
  })().catch(next);
});
router.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (error instanceof z.ZodError) {
    res.status(400).json({ error: 'Invalid backtest request', details: error.issues });
    return;
  }
  logger.error('Quant backtest failed');
  res.status(500).json({ error: 'Backtest unavailable' });
});
export default router;
