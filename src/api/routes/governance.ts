import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { requireTradingAuth } from '../auth';
import { buildDailyDigest } from '../../services/governance/digest';
import {
  buildCleanupPlan,
  collectRepoHealth,
  listChangeCards,
  updateCardDecision,
} from '../../services/governance/ledger';
import { loadAutomationRegistry, parseDocumentIds } from '../../services/governance/policy';

const router = Router();
router.use(requireTradingAuth);

const dateQuery = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  sinceRef: z.string().regex(/^[a-zA-Z0-9._/-]{1,80}$/).optional(),
});

const cardDecisionParams = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{2,79}$/),
});

const cardDecisionBody = z.object({
  status: z.enum(['approved', 'rejected', 'reverted']),
  note: z.string().trim().max(500).optional(),
}).strict();

const wrap = (fn: (req: Request, res: Response) => Promise<void> | void) =>
  (req: Request, res: Response, next: NextFunction) => {
    res.set('Cache-Control', 'no-store');
    Promise.resolve(fn(req, res)).catch((err: unknown) => {
      if (err instanceof z.ZodError) {
        res.status(400).json({ error: 'Invalid governance request', details: err.issues });
        return;
      }
      if (err instanceof RangeError) {
        res.status(400).json({ error: err.message });
        return;
      }
      next(err);
    });
  };

export function createGovernanceRouter(getCwd: () => string = () => process.cwd()): Router {
  const govRouter = Router();
  govRouter.use(requireTradingAuth);

  govRouter.get('/overview', wrap((req, res) => {
    const cwd = getCwd();
    const q = dateQuery.parse(req.query);
    const registry = loadAutomationRegistry(cwd);
    const docs = parseDocumentIds(cwd);
    const digest = buildDailyDigest(cwd, {
      date: q.date,
      sinceRef: q.sinceRef,
      includeExternalProbe: false,
    });
    const recentCards = listChangeCards(cwd).slice(0, 50);

    res.json({
      date: digest.date,
      constitution: {
        hasPrinciplesFile: docs.hasPrinciplesFile,
        hasGoalsFile: docs.hasGoalsFile,
        principleIds: [...docs.principleIds],
        goalIds: [...docs.goalIds],
      },
      defaults: registry.defaults,
      automations: registry.automations,
      health: digest.health,
      needsDecision: digest.needsDecision,
      subsystemGroups: digest.subsystemGroups,
      uncardedCommits: digest.uncardedCommits,
      recentCards,
    });
  }));

  govRouter.get('/cards', wrap((req, res) => {
    const cwd = getCwd();
    const q = dateQuery.parse(req.query);
    res.json({ cards: listChangeCards(cwd, q.date) });
  }));

  govRouter.post('/cards/:date/:id/decision', wrap((req, res) => {
    const cwd = getCwd();
    const { date, id } = cardDecisionParams.parse(req.params);
    const body = cardDecisionBody.parse(req.body);
    const updated = updateCardDecision(cwd, date, id, body.status, body.note);
    if (!updated) {
      res.status(404).json({ error: 'Change Card not found' });
      return;
    }
    res.json({ card: updated });
  }));

  govRouter.get('/digest', wrap((req, res) => {
    const cwd = getCwd();
    const q = dateQuery.parse(req.query);
    const report = buildDailyDigest(cwd, {
      date: q.date,
      sinceRef: q.sinceRef,
      includeExternalProbe: false,
    });
    res.json(report);
  }));

  govRouter.get('/health', wrap((_req, res) => {
    const cwd = getCwd();
    res.json(collectRepoHealth(cwd, { includeExternalProbe: false }));
  }));

  govRouter.get('/cleanup-plan', wrap((_req, res) => {
    const cwd = getCwd();
    res.json(buildCleanupPlan(cwd, { includeExternalProbe: false }));
  }));

  return govRouter;
}

router.use(createGovernanceRouter());

export default router;
