import { existsSync, readFileSync } from 'fs';
import path from 'path';
import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { requireAdmin, requireTradingAuth, type AuthPayload } from '../auth';
import {
  getRequirementJob,
  isGlobalEmergencyPaused,
  listAuditDecisions,
  listAutomationRuns,
  listRequirementJobs,
  recordAuditDecision,
  upsertAutomationRun,
} from '../../services/governance/control-plane-store';
import { runCommandAsync } from '../../services/governance/github-cli';
import { buildDailyDigest, buildWeeklyRoiReview } from '../../services/governance/digest';
import {
  evaluateDirectionAlignment,
  getCurrentFocus,
  updateCurrentFocus,
} from '../../services/governance/focus-service';
import {
  buildCleanupPlan,
  collectRepoHealth,
  listChangeCards,
  updateCardDecision,
} from '../../services/governance/ledger';
import { loadAutomationRegistry, parseDocumentIds } from '../../services/governance/policy';
import type { RequirementStatus } from '../../services/governance/types';
import { goalAutopilot } from '../../services/governance/goal-autopilot';
import { listIterationGoals, type IterationGoalStatus } from '../../services/governance/goal-store';
import { requirementPipeline } from '../../services/governance/requirement-pipeline';
import { taskRunner } from '../../services/governance/task-runner';

const router = Router();

const dateQuery = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  sinceRef: z.string().regex(/^[a-zA-Z0-9._/-]{1,80}$/).optional(),
  includeExternalProbe: z.enum(['true', 'false']).optional(),
});

const cardDecisionParams = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{2,79}$/),
});

const cardDecisionBody = z.object({
  status: z.enum(['approved', 'rejected', 'reverted']),
  note: z.string().trim().max(500).optional(),
}).strict();

const taskIdParam = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{1,79}$/),
});

const taskPauseBody = z.object({
  reason: z.string().trim().max(300).optional(),
});

const emergencyPauseBody = z.object({
  paused: z.boolean(),
  reason: z.string().trim().max(300).optional(),
});

const focusUpdateBody = z.object({
  weekOf: z.string().trim().max(32).optional(),
  mode: z.enum(['build', 'stabilize', 'freeze']),
  focuses: z.array(z.object({
    id: z.string().trim().min(1).max(40),
    title: z.string().trim().min(2).max(160),
    weight: z.coerce.number().min(1).max(100),
    subsystems: z.array(z.string().trim().min(1).max(40)).default([]),
    goalIds: z.array(z.string().trim().min(1).max(20)).default([]),
  })).min(1).max(3),
  nonGoals: z.array(z.object({
    pattern: z.string().trim().max(200).optional(),
    description: z.string().trim().min(2).max(240),
  })).default([]),
  weeklyBudgetUsd: z.coerce.number().min(1).max(1000).optional(),
  dailyBatchLimit: z.coerce.number().int().min(1).max(10).optional(),
  notes: z.string().trim().max(500).optional(),
});

const requirementCreateBody = z.object({
  title: z.string().trim().min(3).max(160),
  description: z.string().trim().min(3).max(4000).optional(),
  subsystem: z.string().trim().max(40).optional(),
  allowedPaths: z.array(z.string().trim().min(1).max(200)).max(20).optional(),
  acceptanceCriteria: z.array(z.string().trim().min(1).max(300)).max(10).optional(),
  autoExecute: z.boolean().optional(),
});

const requirementIdParam = z.object({
  id: z.string().regex(/^req-[a-z0-9-]{4,60}$/),
});

const requirementNoteBody = z.object({
  note: z.string().trim().max(500).optional(),
});

const goalIdParam = z.object({
  id: z.string().regex(/^goal-[a-z0-9-]{4,60}$/),
});

const goalCreateBody = z.object({
  title: z.string().trim().min(3).max(160),
  description: z.string().trim().max(4000).optional(),
  targetCriteria: z.string().trim().max(1000).optional(),
  subsystem: z.string().trim().max(40).optional(),
  intervalMinutes: z.number().int().min(15).max(1440).optional(),
  maxRounds: z.number().int().min(1).max(20).optional(),
  budgetUsd: z.number().min(1).max(50).optional(),
  runImmediately: z.boolean().optional(),
}).strict();

const goalSteerBody = z.object({
  note: z.string().trim().min(2).max(1000),
  runNow: z.boolean().optional(),
}).strict();

const goalExtendBody = z.object({
  extraRounds: z.number().int().min(1).max(10).optional(),
  extraBudgetUsd: z.number().min(1).max(30).optional(),
}).strict();

const runIngestBody = z.object({
  runId: z.string().trim().min(3).max(120),
  taskId: z.string().trim().min(2).max(80),
  schedulerType: z.enum(['in-app-cron', 'dual-loop', 'cli', 'github-sync', 'manual']),
  triggerSource: z.enum(['schedule', 'manual', 'feishu', 'web', 'github_issue', 'requirement']),
  status: z.enum(['running', 'success', 'skipped', 'failed', 'timeout', 'blocked']),
  startedAt: z.string().trim().min(10),
  finishedAt: z.string().trim().optional(),
  durationMs: z.coerce.number().int().min(0).optional(),
  tokenInput: z.coerce.number().int().min(0).optional(),
  tokenCachedInput: z.coerce.number().int().min(0).optional(),
  tokenOutput: z.coerce.number().int().min(0).optional(),
  tokenCostUsd: z.coerce.number().min(0).optional(),
  filesChanged: z.coerce.number().int().min(0).optional(),
  outputCount: z.coerce.number().int().min(0).optional(),
  isZeroOutput: z.boolean().optional(),
  changeCardId: z.string().max(120).optional(),
  focusId: z.string().max(80).optional(),
  requirementId: z.string().max(80).optional(),
  summary: z.string().max(500).optional(),
  errorClass: z.string().max(80).optional(),
  errorMessage: z.string().max(1000).optional(),
});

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

function actorOf(res: Response): string {
  const auth = res.locals.auth as AuthPayload | undefined;
  return auth?.userId || 'admin';
}

export function createGovernanceRouter(getCwd: () => string = () => process.cwd()): Router {
  const govRouter = Router();
  govRouter.use(requireTradingAuth, requireAdmin);

  // ─── Overview, Change Cards & Digest ──────────────────────────────────────

  govRouter.get('/overview', wrap(async (req, res) => {
    const cwd = getCwd();
    const q = dateQuery.parse(req.query);
    const includeExternalProbe = q.includeExternalProbe === 'true';
    const registry = loadAutomationRegistry(cwd);
    const docs = parseDocumentIds(cwd);
    const digest = buildDailyDigest(cwd, {
      date: q.date,
      sinceRef: q.sinceRef,
      includeExternalProbe,
    });
    const recentCards = listChangeCards(cwd).slice(0, 50);
    const [focus, runtimeTasks, requirements, goals, recentRuns] = await Promise.all([
      getCurrentFocus(),
      taskRunner.getSnapshot(),
      listRequirementJobs({ limit: 20 }),
      listIterationGoals({ limit: 20 }),
      listAutomationRuns({ sinceHours: 24, limit: 30 }),
    ]);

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
      focus,
      runtime: runtimeTasks,
      requirements,
      goals,
      recentRuns,
    });
  }));

  govRouter.get('/cards', wrap((req, res) => {
    const cwd = getCwd();
    const q = dateQuery.parse(req.query);
    res.json({ cards: listChangeCards(cwd, q.date) });
  }));

  govRouter.post('/cards/:date/:id/decision', wrap(async (req, res) => {
    const cwd = getCwd();
    const { date, id } = cardDecisionParams.parse(req.params);
    const body = cardDecisionBody.parse(req.body);
    const actor = actorOf(res);
    const audit = await recordAuditDecision({
      eventType: 'change_card_decision',
      actor,
      channel: 'web_api',
      targetType: 'change_card',
      targetId: `${date}/${id}`,
      decision: body.status,
      note: body.note,
    });
    const updated = updateCardDecision(cwd, date, id, body.status, body.note, {
      decidedBy: actor,
      decisionId: audit.decisionId,
    });
    if (!updated) {
      res.status(404).json({ error: 'Change Card not found' });
      return;
    }
    res.json({ card: updated, decisionId: audit.decisionId });
  }));

  govRouter.get('/digest', wrap((req, res) => {
    const cwd = getCwd();
    const q = dateQuery.parse(req.query);
    const report = buildDailyDigest(cwd, {
      date: q.date,
      sinceRef: q.sinceRef,
      includeExternalProbe: q.includeExternalProbe === 'true',
    });
    res.json(report);
  }));

  govRouter.get('/weekly-review', wrap(async (_req, res) => {
    const cwd = getCwd();
    const [focus, runs7d] = await Promise.all([
      getCurrentFocus(),
      listAutomationRuns({ sinceHours: 168, limit: 200 }),
    ]);
    res.json(buildWeeklyRoiReview(cwd, runs7d, focus));
  }));

  govRouter.get('/health', wrap((req, res) => {
    const cwd = getCwd();
    const includeExternalProbe = req.query.includeExternalProbe === 'true';
    res.json(collectRepoHealth(cwd, { includeExternalProbe }));
  }));

  govRouter.get('/cleanup-plan', wrap((req, res) => {
    const cwd = getCwd();
    const includeExternalProbe = req.query.includeExternalProbe === 'true';
    res.json(buildCleanupPlan(cwd, { includeExternalProbe }));
  }));

  // ─── Control Plane: Managed Tasks, Emergency Pause & Run Ledger ───────────

  govRouter.get('/tasks', wrap(async (_req, res) => {
    const snap = await taskRunner.getSnapshot();
    res.json(snap);
  }));

  govRouter.post('/tasks/:id/pause', wrap(async (req, res) => {
    const { id } = taskIdParam.parse(req.params);
    const body = taskPauseBody.parse(req.body ?? {});
    const state = await taskRunner.pauseTask(id, actorOf(res), body.reason || '控制台手动暂停', 'web_api');
    res.json({ state });
  }));

  govRouter.post('/tasks/:id/resume', wrap(async (req, res) => {
    const { id } = taskIdParam.parse(req.params);
    const state = await taskRunner.resumeTask(id, actorOf(res), 'web_api');
    res.json({ state });
  }));

  govRouter.post('/tasks/:id/trigger', wrap(async (req, res) => {
    const { id } = taskIdParam.parse(req.params);
    const run = await taskRunner.triggerTask(id, actorOf(res), 'web', 'web_api');
    res.json({ run });
  }));

  govRouter.post('/emergency-pause', wrap(async (req, res) => {
    const body = emergencyPauseBody.parse(req.body);
    const result = await taskRunner.setEmergencyPause(
      body.paused,
      actorOf(res),
      body.reason || (body.paused ? '管理员触发全局急停' : '管理员解除全局急停'),
      'web_api',
    );
    res.json(result);
  }));

  govRouter.get('/runs', wrap(async (req, res) => {
    const taskId = typeof req.query.taskId === 'string' ? req.query.taskId : undefined;
    const status = typeof req.query.status === 'string' ? req.query.status : undefined;
    const sinceHours = req.query.sinceHours ? Number(req.query.sinceHours) : 24;
    const limit = req.query.limit ? Number(req.query.limit) : 50;
    const runs = await listAutomationRuns({ taskId, status, sinceHours, limit });
    res.json({ runs });
  }));

  govRouter.post('/runs/ingest', wrap(async (req, res) => {
    const body = runIngestBody.parse(req.body);
    const saved = await upsertAutomationRun(body, { cwd: getCwd() });
    res.status(201).json({ run: saved });
  }));

  // ─── Direction Lock (Iteration Focus) & Runtime Preflight ─────────────────

  govRouter.get('/focus', wrap(async (_req, res) => {
    const focus = await getCurrentFocus();
    res.json({ focus });
  }));

  govRouter.put('/focus', wrap(async (req, res) => {
    const body = focusUpdateBody.parse(req.body);
    const focus = await updateCurrentFocus(
      {
        ...body,
        updatedBy: actorOf(res),
        sourceChannel: 'web_api',
      },
      getCwd(),
    );
    res.json({ focus });
  }));

  govRouter.get('/preflight', wrap(async (req, res) => {
    const cwd = getCwd();
    const automationId = typeof req.query.automationId === 'string' ? req.query.automationId.trim() : '';
    const subsystem = typeof req.query.subsystem === 'string' ? req.query.subsystem.trim() : undefined;
    const filesRaw = typeof req.query.files === 'string' ? req.query.files : '';
    const files = filesRaw.split(',').map(s => s.trim()).filter(Boolean);

    const [emergencyPaused, focus, snap] = await Promise.all([
      isGlobalEmergencyPaused(),
      getCurrentFocus(),
      taskRunner.getSnapshot(),
    ]);
    const registry = loadAutomationRegistry(cwd);
    const regEntry = automationId ? registry.automations.find(a => a.id === automationId) : undefined;
    const rtTask = automationId ? snap.tasks.find(t => t.id === automationId) : undefined;

    const reasons: string[] = [];
    if (emergencyPaused && !regEntry?.critical) {
      reasons.push('GLOBAL_EMERGENCY_PAUSED');
    }
    if (automationId && !regEntry) {
      reasons.push(`UNREGISTERED_AUTOMATION:${automationId}`);
    } else if (regEntry && regEntry.status !== 'active') {
      reasons.push(`REGISTRY_STATUS:${regEntry.status}`);
    }
    if (rtTask?.state?.desiredState === 'paused' || rtTask?.state?.circuitOpen) {
      reasons.push(`RUNTIME_PAUSED_OR_CIRCUIT_OPEN:${automationId}`);
    }
    const alignment = evaluateDirectionAlignment(focus, { files, subsystem });
    if (!alignment.aligned) {
      reasons.push(`DIRECTION_DRIFT:${alignment.reason}`);
    }

    res.json({
      allowed: reasons.length === 0,
      reasons,
      emergencyPaused,
      focus,
      alignment,
    });
  }));

  // ─── Requirement-to-PR Loop (Feishu / Web / GitHub Issue) ────────────────

  govRouter.get('/requirements', wrap(async (req, res) => {
    const status = typeof req.query.status === 'string' ? (req.query.status as RequirementStatus) : undefined;
    const limit = req.query.limit ? Number(req.query.limit) : 30;
    const requirements = await listRequirementJobs({ status, limit });
    res.json({ requirements });
  }));

  govRouter.post('/requirements', wrap(async (req, res) => {
    const body = requirementCreateBody.parse(req.body);
    const job = await requirementPipeline.submitRequirement({
      title: body.title,
      description: body.description ?? body.title,
      source: 'web',
      requester: actorOf(res),
      subsystem: body.subsystem,
      allowedPaths: body.allowedPaths,
      acceptanceCriteria: body.acceptanceCriteria,
      autoExecute: body.autoExecute,
    });
    res.status(201).json({ requirement: job });
  }));

  govRouter.get('/requirements/:id/artifacts', wrap(async (req, res) => {
    const cwd = getCwd();
    const { id } = requirementIdParam.parse(req.params);
    const job = await getRequirementJob(id);
    if (!job) {
      res.status(404).json({ error: `Requirement not found: ${id}` });
      return;
    }
    const v = (job.verification ?? {}) as {
      reportFilePath?: string | null;
      reportExcerpt?: string | null;
      codeDiffPath?: string | null;
      codeDiffExcerpt?: string | null;
      files?: string[];
      whatChanged?: unknown[];
      nextSteps?: unknown[];
    };

    let reportMarkdown = v.reportExcerpt || job.resultSummary || '';
    const repPath = v.reportFilePath || path.join(cwd, 'reports', 'control-plane', 'requirement-reports', `${job.id}.md`);
    if (existsSync(repPath)) {
      try {
        reportMarkdown = readFileSync(repPath, 'utf8');
      } catch {
        // fallback to excerpt
      }
    }

    let codeDiff = v.codeDiffExcerpt || '';
    const diffPath = v.codeDiffPath || path.join(cwd, 'reports', 'control-plane', 'requirement-reports', `${job.id}.diff`);
    if (existsSync(diffPath)) {
      try {
        codeDiff = readFileSync(diffPath, 'utf8');
      } catch {
        // fallback
      }
    } else if (!codeDiff && job.commitSha && /^[0-9a-f]{7,40}$/i.test(job.commitSha)) {
      const codeFiles = (v.files ?? []).filter(f => /\.(ts|tsx|js|jsx|mjs|cjs|py|html|css|sql|sh)$/i.test(f));
      const args = codeFiles.length > 0
        ? ['show', '--stat', '--patch', job.commitSha, '--', ...codeFiles.slice(0, 8)]
        : ['show', '--stat', job.commitSha];
      const gitRes = await runCommandAsync('git', args, { cwd, timeoutMs: 15_000 });
      if (gitRes.ok) codeDiff = gitRes.stdout;
    }

    res.json({
      job,
      reportMarkdown,
      codeDiff,
      whatChanged: v.whatChanged ?? [],
      nextSteps: v.nextSteps ?? [],
    });
  }));

  govRouter.post('/requirements/:id/approve-merge', wrap(async (req, res) => {
    const { id } = requirementIdParam.parse(req.params);
    const body = requirementNoteBody.parse(req.body ?? {});
    const result = await requirementPipeline.approveAndMergeRequirement(id, actorOf(res), 'web_api', body.note);
    res.json(result);
  }));

  govRouter.post('/requirements/:id/reject', wrap(async (req, res) => {
    const { id } = requirementIdParam.parse(req.params);
    const body = requirementNoteBody.parse(req.body ?? {});
    const result = await requirementPipeline.rejectRequirement(id, actorOf(res), 'web_api', body.note);
    res.json(result);
  }));

  govRouter.post('/requirements/:id/rollback', wrap(async (req, res) => {
    const { id } = requirementIdParam.parse(req.params);
    const body = requirementNoteBody.parse(req.body ?? {});
    const result = await requirementPipeline.rollbackRequirement(id, actorOf(res), 'web_api', body.note);
    res.json(result);
  }));

  govRouter.post('/requirements/sync-github', wrap(async (_req, res) => {
    const synced = await requirementPipeline.syncGithubIssuesAndPrs();
    res.json(synced);
  }));

  // ─── Long-Running Scheduled Goal Autopilot ───────────────────────────────

  govRouter.get('/goals', wrap(async (req, res) => {
    const status = typeof req.query.status === 'string' ? (req.query.status as IterationGoalStatus) : undefined;
    const limit = req.query.limit ? Number(req.query.limit) : 20;
    const goals = await listIterationGoals({ status, limit });
    res.json({ goals });
  }));

  govRouter.post('/goals', wrap(async (req, res) => {
    const body = goalCreateBody.parse(req.body);
    const goal = await goalAutopilot.createGoal({
      title: body.title,
      description: body.description ?? body.title,
      targetCriteria: body.targetCriteria,
      source: 'web',
      requester: actorOf(res),
      subsystem: body.subsystem,
      intervalMinutes: body.intervalMinutes,
      maxRounds: body.maxRounds,
      budgetUsd: body.budgetUsd,
      runImmediately: body.runImmediately,
    });
    res.status(201).json({ goal });
  }));

  govRouter.post('/goals/:id/run-now', wrap(async (req, res) => {
    const { id } = goalIdParam.parse(req.params);
    void goalAutopilot.advanceGoalOnce(id, 'manual').catch(() => {});
    res.json({ queued: true, goalId: id });
  }));

  govRouter.post('/goals/:id/pause', wrap(async (req, res) => {
    const { id } = goalIdParam.parse(req.params);
    const body = requirementNoteBody.parse(req.body ?? {});
    const goal = await goalAutopilot.pauseGoal(id, actorOf(res), body.note || '控制台暂停', 'web_api');
    res.json({ goal });
  }));

  govRouter.post('/goals/:id/resume', wrap(async (req, res) => {
    const { id } = goalIdParam.parse(req.params);
    const goal = await goalAutopilot.resumeGoal(id, actorOf(res), 'web_api', false);
    res.json({ goal });
  }));

  govRouter.post('/goals/:id/stop', wrap(async (req, res) => {
    const { id } = goalIdParam.parse(req.params);
    const body = requirementNoteBody.parse(req.body ?? {});
    const goal = await goalAutopilot.stopGoal(id, actorOf(res), body.note || '控制台终止', 'web_api');
    res.json({ goal });
  }));

  govRouter.post('/goals/:id/steer', wrap(async (req, res) => {
    const { id } = goalIdParam.parse(req.params);
    const body = goalSteerBody.parse(req.body);
    const goal = await goalAutopilot.steerGoal(id, body.note, actorOf(res), 'web_api', Boolean(body.runNow));
    res.json({ goal });
  }));

  govRouter.post('/goals/:id/extend', wrap(async (req, res) => {
    const { id } = goalIdParam.parse(req.params);
    const body = goalExtendBody.parse(req.body ?? {});
    const goal = await goalAutopilot.extendGoalQuota(id, actorOf(res), body.extraRounds ?? 3, body.extraBudgetUsd ?? 5, 'web_api');
    res.json({ goal });
  }));

  govRouter.get('/audit', wrap(async (req, res) => {
    const limit = req.query.limit ? Number(req.query.limit) : 50;
    res.json({ decisions: await listAuditDecisions(limit) });
  }));

  return govRouter;
}

router.use(createGovernanceRouter());

export default router;
