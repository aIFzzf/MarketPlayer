import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { requireTradingAuth, AuthPayload } from '../auth';
import * as db from '../../db/queries';
import { parseTradingRule, tradingRuleUpdateSchema } from '../../services/rules/validation';
import { evaluateTradingRule, evaluateAllTradingRules } from '../../services/rules/engine';
import { TradeError } from '../../services/trading';
import { logger } from '../../utils/logger';
import { naturalLanguageRuleSchema, parseNaturalLanguageRule } from '../../services/rules/nl-parser';

const router = Router();
router.use(requireTradingAuth, (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
const userId = (res: Response): string => (res.locals.auth as AuthPayload).userId;
const ruleId = (req: Request): string => z.string().uuid().parse(req.params.id);
const endpoint = (handler: (req: Request, res: Response) => Promise<void>) =>
  (req: Request, res: Response, next: NextFunction): void => { void handler(req, res).catch(next); };

router.post('/parse-nl', endpoint(async (req, res) => {
  const { text, defaults } = naturalLanguageRuleSchema.parse(req.body);
  res.json(parseNaturalLanguageRule(text, defaults));
}));
router.get('/', endpoint(async (_req, res) => { res.json(await db.getTradingRules(userId(res))); }));
router.post('/', endpoint(async (req, res) => {
  res.status(201).json(await db.createTradingRule(userId(res), parseTradingRule(req.body)));
}));
router.get('/:id', endpoint(async (req, res) => {
  const rule = await db.getTradingRule(userId(res), ruleId(req));
  if (!rule) { res.status(404).json({ error: 'Trading rule not found' }); return; }
  res.json(rule);
}));
router.put('/:id', endpoint(async (req, res) => {
  const id = ruleId(req);
  const patch = tradingRuleUpdateSchema.parse(req.body);
  const existing = await db.getTradingRule(userId(res), id);
  if (!existing) { res.status(404).json({ error: 'Trading rule not found' }); return; }
  const parsed = parseTradingRule({ name: existing.name, symbol: existing.symbol, market: existing.market,
    conditionType: existing.conditionType, conditionParams: existing.conditionParams, actionType: existing.actionType,
    direction: existing.direction, positionPct: Number(existing.positionPct),
    stopLossPct: existing.stopLossPct == null ? null : Number(existing.stopLossPct),
    takeProfitPct: existing.takeProfitPct == null ? null : Number(existing.takeProfitPct),
    trailingStopPct: existing.trailingStopPct == null ? null : Number(existing.trailingStopPct),
    dryRun: existing.dryRun, enabled: existing.enabled, ...patch });
  // Save only requested fields; concurrent edits to other fields are preserved.
  const update = Object.fromEntries(Object.keys(patch).map(key => [key, parsed[key as keyof typeof parsed]]));
  if (patch.symbol !== undefined || patch.market !== undefined) update.symbol = parsed.symbol;
  const rule = await db.updateTradingRule(userId(res), id, update);
  if (!rule) { res.status(404).json({ error: 'Trading rule not found' }); return; }
  res.json(rule);
}));
router.delete('/:id', endpoint(async (req, res) => {
  if (!await db.deleteTradingRule(userId(res), ruleId(req))) {
    res.status(404).json({ error: 'Trading rule not found' }); return;
  }
  res.status(204).end();
}));
router.post('/evaluate-all', endpoint(async (_req, res) => {
  res.json({ results: await evaluateAllTradingRules(userId(res)) });
}));
router.post('/:id/evaluate', endpoint(async (req, res) => {
  res.json(await evaluateTradingRule(userId(res), ruleId(req)));
}));
router.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (error instanceof z.ZodError) { res.status(400).json({ error: 'Invalid trading rule request', details: error.issues }); return; }
  if (error instanceof TradeError) { res.status(error.status).json({ error: error.message, details: error.details }); return; }
  logger.error('Trading rule request failed');
  res.status(500).json({ error: 'Trading rules unavailable' });
});
export default router;
