import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { requireAdmin, requireTradingAuth } from '../auth';
import {
  getDualLoopEvents,
  getDualLoopRoundDetail,
  getDualLoopRun,
  listDualLoopRuns,
} from '../../services/ops/dual-loop-registry';

const router = Router();
router.use(requireTradingAuth, requireAdmin);

const runIdParam = z.object({ runId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,79}$/) });
const roundParam = z.object({
  runId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,79}$/),
  round: z.coerce.number().int().min(1).max(999),
});
const eventsQuery = z.object({
  round: z.coerce.number().int().min(0).max(999).optional(),
  type: z.string().trim().max(64).optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
});

const wrap = (fn: (req: Request, res: Response) => Promise<void>) =>
  (req: Request, res: Response, next: NextFunction) => {
    res.set('Cache-Control', 'no-store');
    void fn(req, res).catch((err: unknown) => {
      if (err instanceof z.ZodError) {
        res.status(400).json({ error: 'Invalid request', details: err.issues });
        return;
      }
      if (err instanceof RangeError) {
        res.status(400).json({ error: err.message });
        return;
      }
      next(err);
    });
  };

router.get('/runs', wrap(async (_req, res) => {
  res.json({ runs: await listDualLoopRuns() });
}));

router.get('/runs/:runId', wrap(async (req, res) => {
  const { runId } = runIdParam.parse(req.params);
  const run = await getDualLoopRun(runId);
  if (!run) { res.status(404).json({ error: 'Dual-loop run not found' }); return; }
  res.json(run);
}));

router.get('/runs/:runId/events', wrap(async (req, res) => {
  const { runId } = runIdParam.parse(req.params);
  const q = eventsQuery.parse(req.query);
  const run = await getDualLoopRun(runId);
  if (!run) { res.status(404).json({ error: 'Dual-loop run not found' }); return; }
  res.json(await getDualLoopEvents(runId, { round: q.round, type: q.type || undefined, limit: q.limit }));
}));

router.get('/runs/:runId/rounds/:round', wrap(async (req, res) => {
  const { runId, round } = roundParam.parse(req.params);
  const detail = await getDualLoopRoundDetail(runId, round);
  if (!detail) { res.status(404).json({ error: 'Round not found' }); return; }
  res.json(detail);
}));

export default router;
