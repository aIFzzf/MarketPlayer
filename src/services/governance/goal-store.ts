import { query, queryOne } from '../../db/postgres';
import { logger } from '../../utils/logger';
import type { RequirementSource } from './types';

export type IterationGoalStatus = 'active' | 'paused' | 'achieved' | 'needs_human' | 'stopped';

export interface GoalRoundRecord {
  round: number;
  requirementId: string;
  status: string;
  achieved: boolean;
  improved: boolean;
  headline: string;
  keyMetric?: string;
  whatChangedSummary?: string;
  branchName?: string | null;
  commitSha?: string | null;
  costUsd: number;
  finishedAt: string;
}

export interface IterationGoal {
  id: string;
  title: string;
  description: string;
  targetCriteria: string;
  source: RequirementSource;
  requester: string;
  feishuChatId?: string | null;
  subsystem: string;
  allowedPaths: string[];
  status: IterationGoalStatus;
  intervalMinutes: number;
  maxRounds: number;
  currentRound: number;
  budgetUsd: number;
  spentUsd: number;
  maxConsecutiveNoProgress: number;
  consecutiveNoProgress: number;
  bestRequirementId?: string | null;
  bestCommitSha?: string | null;
  bestBranchName?: string | null;
  bestMetricSummary?: string | null;
  lastRequirementId?: string | null;
  lastOutcomeSummary?: string | null;
  nextStepPlan?: string | null;
  steeringNote?: string | null;
  roundHistory: GoalRoundRecord[];
  nextRunAt?: string | null;
  lastRunAt?: string | null;
  pausedReason?: string | null;
  createdAt: string;
  updatedAt: string;
}

const memoryGoals = new Map<string, IterationGoal>();

export function resetMemoryGoalsForTests(): void {
  memoryGoals.clear();
}

function isDbUnavailable(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  const code = (err as { code?: string })?.code ?? '';
  return (
    code === '42P01' ||
    code === 'ECONNREFUSED' ||
    /not initialized|pool|ECONNREFUSED|does not exist|Cannot read properties of undefined/i.test(msg)
  );
}

function pickCol(r: Record<string, unknown>, camel: string, snake: string): unknown {
  return r[camel] !== undefined ? r[camel] : r[snake];
}

function toIsoRequired(val: unknown): string {
  if (val instanceof Date && !Number.isNaN(val.getTime())) return val.toISOString();
  if (typeof val === 'string' || typeof val === 'number') {
    const d = new Date(val);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  return new Date().toISOString();
}

function toIsoOptional(val: unknown): string | null {
  if (val === null || val === undefined || val === '') return null;
  if (val instanceof Date && !Number.isNaN(val.getTime())) return val.toISOString();
  if (typeof val === 'string' || typeof val === 'number') {
    const d = new Date(val);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  return null;
}

function mapGoalRow(r: Record<string, unknown>): IterationGoal {
  const allowedPaths = pickCol(r, 'allowedPaths', 'allowed_paths');
  const roundHistory = pickCol(r, 'roundHistoryJson', 'round_history_json');
  const strOrNull = (camel: string, snake: string): string | null => {
    const v = pickCol(r, camel, snake);
    return v ? String(v) : null;
  };
  return {
    id: String(r.id),
    title: String(r.title),
    description: String(r.description),
    targetCriteria: String(pickCol(r, 'targetCriteria', 'target_criteria') ?? ''),
    source: r.source as RequirementSource,
    requester: String(r.requester),
    feishuChatId: strOrNull('feishuChatId', 'feishu_chat_id'),
    subsystem: String(r.subsystem ?? 'general'),
    allowedPaths: Array.isArray(allowedPaths) ? (allowedPaths as string[]) : [],
    status: (r.status as IterationGoalStatus) ?? 'active',
    intervalMinutes: Number(pickCol(r, 'intervalMinutes', 'interval_minutes') ?? 120),
    maxRounds: Number(pickCol(r, 'maxRounds', 'max_rounds') ?? 6),
    currentRound: Number(pickCol(r, 'currentRound', 'current_round') ?? 0),
    budgetUsd: Number(pickCol(r, 'budgetUsd', 'budget_usd') ?? 8.0),
    spentUsd: Number(pickCol(r, 'spentUsd', 'spent_usd') ?? 0.0),
    maxConsecutiveNoProgress: Number(pickCol(r, 'maxConsecutiveNoProgress', 'max_consecutive_no_progress') ?? 3),
    consecutiveNoProgress: Number(pickCol(r, 'consecutiveNoProgress', 'consecutive_no_progress') ?? 0),
    bestRequirementId: strOrNull('bestRequirementId', 'best_requirement_id'),
    bestCommitSha: strOrNull('bestCommitSha', 'best_commit_sha'),
    bestBranchName: strOrNull('bestBranchName', 'best_branch_name'),
    bestMetricSummary: strOrNull('bestMetricSummary', 'best_metric_summary'),
    lastRequirementId: strOrNull('lastRequirementId', 'last_requirement_id'),
    lastOutcomeSummary: strOrNull('lastOutcomeSummary', 'last_outcome_summary'),
    nextStepPlan: strOrNull('nextStepPlan', 'next_step_plan'),
    steeringNote: strOrNull('steeringNote', 'steering_note'),
    roundHistory: Array.isArray(roundHistory) ? (roundHistory as GoalRoundRecord[]) : [],
    nextRunAt: toIsoOptional(pickCol(r, 'nextRunAt', 'next_run_at')),
    lastRunAt: toIsoOptional(pickCol(r, 'lastRunAt', 'last_run_at')),
    pausedReason: strOrNull('pausedReason', 'paused_reason'),
    createdAt: toIsoRequired(pickCol(r, 'createdAt', 'created_at')),
    updatedAt: toIsoRequired(pickCol(r, 'updatedAt', 'updated_at')),
  };
}

export async function createIterationGoal(goal: IterationGoal): Promise<IterationGoal> {
  memoryGoals.set(goal.id, goal);
  try {
    await query(
      `INSERT INTO iteration_goals (
        id, title, description, target_criteria, source, requester, feishu_chat_id,
        subsystem, allowed_paths, status, interval_minutes, max_rounds, current_round,
        budget_usd, spent_usd, max_consecutive_no_progress, consecutive_no_progress,
        best_requirement_id, best_commit_sha, best_branch_name, best_metric_summary,
        last_requirement_id, last_outcome_summary, next_step_plan, steering_note,
        round_history_json, next_run_at, last_run_at, paused_reason, created_at, updated_at
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7,
        $8, $9::jsonb, $10, $11, $12, $13,
        $14, $15, $16, $17,
        $18, $19, $20, $21,
        $22, $23, $24, $25,
        $26::jsonb, $27, $28, $29, $30, NOW()
      )`,
      [
        goal.id,
        goal.title,
        goal.description,
        goal.targetCriteria,
        goal.source,
        goal.requester,
        goal.feishuChatId ?? null,
        goal.subsystem,
        JSON.stringify(goal.allowedPaths),
        goal.status,
        goal.intervalMinutes,
        goal.maxRounds,
        goal.currentRound,
        goal.budgetUsd,
        goal.spentUsd,
        goal.maxConsecutiveNoProgress,
        goal.consecutiveNoProgress,
        goal.bestRequirementId ?? null,
        goal.bestCommitSha ?? null,
        goal.bestBranchName ?? null,
        goal.bestMetricSummary ?? null,
        goal.lastRequirementId ?? null,
        goal.lastOutcomeSummary ?? null,
        goal.nextStepPlan ?? null,
        goal.steeringNote ?? null,
        JSON.stringify(goal.roundHistory),
        goal.nextRunAt ?? null,
        goal.lastRunAt ?? null,
        goal.pausedReason ?? null,
        goal.createdAt,
      ],
    );
  } catch (err) {
    if (!isDbUnavailable(err)) logger.warn(`createIterationGoal(${goal.id}) DB error:`, err);
  }
  return goal;
}

export async function getIterationGoal(id: string): Promise<IterationGoal | null> {
  try {
    const row = await queryOne<Record<string, unknown>>(
      'SELECT * FROM iteration_goals WHERE id = $1',
      [id],
    );
    if (!row) return memoryGoals.get(id) ?? null;
    const mapped = mapGoalRow(row);
    memoryGoals.set(id, mapped);
    return mapped;
  } catch (err) {
    if (!isDbUnavailable(err)) logger.warn(`getIterationGoal(${id}) fallback:`, err);
    return memoryGoals.get(id) ?? null;
  }
}

export async function listIterationGoals(filters: {
  status?: IterationGoalStatus;
  limit?: number;
} = {}): Promise<IterationGoal[]> {
  const limit = Math.min(Math.max(filters.limit ?? 30, 1), 100);
  try {
    const params: unknown[] = [];
    const where = filters.status ? (params.push(filters.status), 'WHERE status = $1') : '';
    params.push(limit);
    const rows = await query<Record<string, unknown>>(
      `SELECT * FROM iteration_goals ${where} ORDER BY created_at DESC LIMIT $${params.length}`,
      params,
    );
    const list = rows.map(mapGoalRow);
    for (const g of list) memoryGoals.set(g.id, g);
    return list;
  } catch (err) {
    if (!isDbUnavailable(err)) logger.warn('listIterationGoals fallback:', err);
    return [...memoryGoals.values()]
      .filter(g => !filters.status || g.status === filters.status)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit);
  }
}

export async function updateIterationGoal(
  id: string,
  patch: Partial<Omit<IterationGoal, 'id' | 'createdAt'>>,
): Promise<IterationGoal | null> {
  const existing = await getIterationGoal(id);
  if (!existing) return null;
  const updated: IterationGoal = {
    ...existing,
    ...patch,
    id,
    updatedAt: new Date().toISOString(),
  };
  memoryGoals.set(id, updated);
  try {
    await query(
      `UPDATE iteration_goals SET
        title = $2,
        description = $3,
        target_criteria = $4,
        subsystem = $5,
        allowed_paths = $6::jsonb,
        status = $7,
        interval_minutes = $8,
        max_rounds = $9,
        current_round = $10,
        budget_usd = $11,
        spent_usd = $12,
        max_consecutive_no_progress = $13,
        consecutive_no_progress = $14,
        best_requirement_id = $15,
        best_commit_sha = $16,
        best_branch_name = $17,
        best_metric_summary = $18,
        last_requirement_id = $19,
        last_outcome_summary = $20,
        next_step_plan = $21,
        steering_note = $22,
        round_history_json = $23::jsonb,
        next_run_at = $24,
        last_run_at = $25,
        paused_reason = $26,
        updated_at = NOW()
      WHERE id = $1`,
      [
        updated.id,
        updated.title,
        updated.description,
        updated.targetCriteria,
        updated.subsystem,
        JSON.stringify(updated.allowedPaths),
        updated.status,
        updated.intervalMinutes,
        updated.maxRounds,
        updated.currentRound,
        updated.budgetUsd,
        updated.spentUsd,
        updated.maxConsecutiveNoProgress,
        updated.consecutiveNoProgress,
        updated.bestRequirementId ?? null,
        updated.bestCommitSha ?? null,
        updated.bestBranchName ?? null,
        updated.bestMetricSummary ?? null,
        updated.lastRequirementId ?? null,
        updated.lastOutcomeSummary ?? null,
        updated.nextStepPlan ?? null,
        updated.steeringNote ?? null,
        JSON.stringify(updated.roundHistory),
        updated.nextRunAt ?? null,
        updated.lastRunAt ?? null,
        updated.pausedReason ?? null,
      ],
    );
  } catch (err) {
    if (!isDbUnavailable(err)) logger.warn(`updateIterationGoal(${id}) DB error:`, err);
  }
  return updated;
}
