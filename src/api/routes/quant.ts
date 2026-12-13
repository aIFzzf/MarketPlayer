import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { requireTradingAuth } from '../auth';
import { backtestRequestSchema, runBacktest } from '../../services/quant/backtest';
import { scanRequestSchema, scanWatchlistStrategy } from '../../services/quant/scanner';
import { paperTrader, paperOrderSchema, paperResetSchema } from '../../services/quant/paper-trader';
import { regressionRequestSchema, runQuantAutoRegression } from '../../services/quant/regression';
import { loopRequestSchema, runQuantBacktestLoop } from '../../services/quant/loop-optimizer';
import {
  getLoopJobStatus,
  LoopJobConflictError,
  loopJobStartSchema,
  startLoopJob,
  stopLoopJob,
} from '../../services/quant/loop-job-manager';
import {
  continuousTrainingRequestSchema,
  getTrainingHistory,
  getTrainingStatus,
  runContinuousQuantTraining,
} from '../../services/quant/continuous-trainer';
import {
  getMacroQuantAdvice,
  runMacroGuidedBacktest,
} from '../../services/quant/macro-advisor';
import { logger } from '../../utils/logger';

const router = Router();
const authenticate = [requireTradingAuth, (_req: Request, res: Response, next: NextFunction) => {
  res.set('Cache-Control', 'no-store'); next();
}];
router.use(...authenticate);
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
router.post('/regression', (req, res, next) => {
  void (async () => {
    const request = regressionRequestSchema.parse(req.body);
    res.json(await runQuantAutoRegression(request));
  })().catch(next);
});
router.post('/loop', (req, res, next) => {
  void (async () => {
    const request = loopRequestSchema.parse(req.body ?? {});
    res.json(await runQuantBacktestLoop(request));
  })().catch(next);
});
router.post('/loop/start', (req, res, next) => {
  try {
    const request = loopJobStartSchema.parse(req.body ?? {});
    const result = startLoopJob(res.locals.auth.userId, request);
    res.status(202).json(result);
  } catch (error) {
    next(error);
  }
});
router.get('/loop/status', (_req, res, next) => {
  try {
    res.json(getLoopJobStatus(res.locals.auth.userId));
  } catch (error) {
    next(error);
  }
});
router.post('/loop/stop', (_req, res, next) => {
  try {
    res.json(stopLoopJob(res.locals.auth.userId));
  } catch (error) {
    next(error);
  }
});
const historyQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
router.get('/training/status', (_req, res, next) => {
  void (async () => {
    res.json(await getTrainingStatus());
  })().catch(next);
});
router.get('/training/history', (req, res, next) => {
  void (async () => {
    const { limit } = historyQuerySchema.parse(req.query);
    const runs = await getTrainingHistory(limit);
    res.json({ runs });
  })().catch(next);
});
router.post('/train', (req, res, next) => {
  void (async () => {
    const request = continuousTrainingRequestSchema.parse(req.body ?? {});
    res.json(await runContinuousQuantTraining(request));
  })().catch(next);
});
const macroBacktestRequestSchema = z.object({
  rounds: z.number().int().min(1).max(10).default(5),
  forceRefresh: z.boolean().optional(),
}).strict();
router.get('/macro-advice', (req, res, next) => {
  void (async () => {
    const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
    res.json(await getMacroQuantAdvice({ forceRefresh }));
  })().catch(next);
});
router.post('/macro-backtest', (req, res, next) => {
  void (async () => {
    const request = macroBacktestRequestSchema.parse(req.body ?? {});
    res.json(await runMacroGuidedBacktest(request));
  })().catch(next);
});
// Mounted at /api/trade/paper, alongside the existing /api/trade/quant router.
export const paperRoutes = Router();
paperRoutes.use(...authenticate);
paperRoutes.get('/summary', (_req, res, next) => {
  void paperTrader.summary(res.locals.auth.userId).then(account => res.json(account)).catch(next);
});
paperRoutes.post('/reset', (req, res, next) => {
  void (async () => {
    const request = paperResetSchema.parse(req.body);
    res.json(await paperTrader.reset(res.locals.auth.userId, request));
  })().catch(next);
});
paperRoutes.post('/order', (req, res, next) => {
  void (async () => {
    const request = paperOrderSchema.parse(req.body);
    const trade = await paperTrader.placeOrder(res.locals.auth.userId, request);
    res.status(201).json({ trade });
  })().catch(next);
});
function quantError(error: unknown, req: Request, res: Response, _next: NextFunction): void {
  const action = req.path.slice(1) || 'quant';
  if (error instanceof z.ZodError) {
    res.status(400).json({ error: `Invalid ${action} request`, details: error.issues });
    return;
  }
  if (error instanceof LoopJobConflictError) {
    res.status(409).json({ error: error.message });
    return;
  }
  if (error instanceof RangeError) {
    res.status(400).json({ error: error.message });
    return;
  }
  logger.error(`Quant ${action} failed`);
  res.status(500).json({ error: `${action === 'scan' ? 'Scanner' : action === 'backtest' ? 'Backtest' : 'Paper/quant service'} unavailable` });
}
router.use(quantError);
paperRoutes.use(quantError);
export default router;
