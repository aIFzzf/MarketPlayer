import crypto from 'crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { query, queryOne } from '../../db/postgres';
import { logger } from '../../utils/logger';
import type {
  AuditDecisionRecord,
  AutomationRunRecord,
  AutomationTaskState,
  IterationFocus,
  LifecycleStage,
  RemoteCommandRecord,
  RequirementJob,
  RequirementStatus,
} from './types';

export const GLOBAL_EMERGENCY_TASK_ID = '__global_emergency_pause__';

const memoryTaskStates = new Map<string, AutomationTaskState>();
const memoryRuns: AutomationRunRecord[] = [];
const memoryFocuses: IterationFocus[] = [];
const memoryRequirements = new Map<string, RequirementJob>();
const memoryRemoteCommands = new Map<string, RemoteCommandRecord>();
const memoryAuditLog: AuditDecisionRecord[] = [];

function isDbUnavailable(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  const code = (err as { code?: string })?.code ?? '';
  return (
    code === '42P01' || // relation does not exist yet
    code === 'ECONNREFUSED' ||
    /not initialized|pool|ECONNREFUSED|does not exist|Cannot read properties of undefined/i.test(msg)
  );
}

export function resetMemoryControlPlaneForTests(): void {
  memoryTaskStates.clear();
  memoryRuns.length = 0;
  memoryFocuses.length = 0;
  memoryRequirements.clear();
  memoryRemoteCommands.clear();
  memoryAuditLog.length = 0;
}

export function getSpoolFilePath(cwd = process.cwd()): string {
  return path.join(cwd, 'reports', 'control-plane', 'runs-spool.jsonl');
}

export function appendRunToOfflineSpool(run: AutomationRunRecord, cwd = process.cwd()): string {
  const filePath = getSpoolFilePath(cwd);
  mkdirSync(path.dirname(filePath), { recursive: true });
  appendFileSync(filePath, JSON.stringify(run) + '\n', 'utf8');
  return filePath;
}

export async function flushOfflineRunSpool(cwd = process.cwd()): Promise<number> {
  const filePath = getSpoolFilePath(cwd);
  if (!existsSync(filePath)) return 0;
  const lines = readFileSync(filePath, 'utf8')
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return 0;

  let flushed = 0;
  const remaining: string[] = [];
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line) as AutomationRunRecord;
      await upsertAutomationRun(parsed, { skipSpoolOnFailure: true });
      flushed++;
    } catch {
      remaining.push(line);
    }
  }
  writeFileSync(filePath, remaining.length > 0 ? remaining.join('\n') + '\n' : '', 'utf8');
  return flushed;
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

// ─── automation_task_states ──────────────────────────────────────────────────

function mapTaskStateRow(r: Record<string, unknown>): AutomationTaskState {
  const pausedReason = pickCol(r, 'pausedReason', 'paused_reason');
  const pausedBy = pickCol(r, 'pausedBy', 'paused_by');
  const lastRunId = pickCol(r, 'lastRunId', 'last_run_id');
  const lastStatus = pickCol(r, 'lastStatus', 'last_status');
  const lastError = pickCol(r, 'lastError', 'last_error');
  const lastSummary = pickCol(r, 'lastSummary', 'last_summary');
  return {
    taskId: String(pickCol(r, 'taskId', 'task_id')),
    desiredState: (pickCol(r, 'desiredState', 'desired_state') as AutomationTaskState['desiredState']) ?? 'active',
    lifecycleStage: (pickCol(r, 'lifecycleStage', 'lifecycle_stage') as LifecycleStage) ?? 'active',
    critical: Boolean(r.critical),
    pausedReason: pausedReason ? String(pausedReason) : null,
    pausedBy: pausedBy ? String(pausedBy) : null,
    pausedAt: toIsoOptional(pickCol(r, 'pausedAt', 'paused_at')),
    consecutiveFailures: Number(pickCol(r, 'consecutiveFailures', 'consecutive_failures') ?? 0),
    circuitOpen: Boolean(pickCol(r, 'circuitOpen', 'circuit_open')),
    circuitOpenedAt: toIsoOptional(pickCol(r, 'circuitOpenedAt', 'circuit_opened_at')),
    lastRunId: lastRunId ? String(lastRunId) : null,
    lastRunAt: toIsoOptional(pickCol(r, 'lastRunAt', 'last_run_at')),
    lastStatus: lastStatus ? String(lastStatus) : null,
    lastError: lastError ? String(lastError) : null,
    lastSummary: lastSummary ? String(lastSummary) : null,
    zeroOutputStreak: Number(pickCol(r, 'zeroOutputStreak', 'zero_output_streak') ?? 0),
    pilotStartedAt: toIsoOptional(pickCol(r, 'pilotStartedAt', 'pilot_started_at')),
    updatedAt: toIsoRequired(pickCol(r, 'updatedAt', 'updated_at')),
  };
}

export async function getTaskState(taskId: string): Promise<AutomationTaskState | null> {
  try {
    const row = await queryOne<Record<string, unknown>>(
      'SELECT * FROM automation_task_states WHERE task_id = $1',
      [taskId],
    );
    if (!row) return memoryTaskStates.get(taskId) ?? null;
    const mapped = mapTaskStateRow(row);
    memoryTaskStates.set(taskId, mapped);
    return mapped;
  } catch (err) {
    if (!isDbUnavailable(err)) logger.warn(`getTaskState(${taskId}) fallback:`, err);
    return memoryTaskStates.get(taskId) ?? null;
  }
}

export async function listTaskStates(): Promise<AutomationTaskState[]> {
  try {
    const rows = await query<Record<string, unknown>>(
      'SELECT * FROM automation_task_states ORDER BY task_id ASC',
    );
    const list = rows.map(mapTaskStateRow);
    for (const s of list) memoryTaskStates.set(s.taskId, s);
    return list;
  } catch (err) {
    if (!isDbUnavailable(err)) logger.warn('listTaskStates fallback:', err);
    return [...memoryTaskStates.values()].sort((a, b) => a.taskId.localeCompare(b.taskId));
  }
}

export async function upsertTaskState(
  taskId: string,
  patch: Partial<Omit<AutomationTaskState, 'taskId' | 'updatedAt'>>,
): Promise<AutomationTaskState> {
  const existing = (await getTaskState(taskId)) ?? {
    taskId,
    desiredState: 'active',
    lifecycleStage: 'active',
    critical: false,
    consecutiveFailures: 0,
    circuitOpen: false,
    zeroOutputStreak: 0,
    updatedAt: new Date().toISOString(),
  };
  const merged: AutomationTaskState = {
    ...existing,
    ...patch,
    taskId,
    updatedAt: new Date().toISOString(),
  };
  memoryTaskStates.set(taskId, merged);

  try {
    await query(
      `INSERT INTO automation_task_states (
        task_id, desired_state, lifecycle_stage, critical,
        paused_reason, paused_by, paused_at,
        consecutive_failures, circuit_open, circuit_opened_at,
        last_run_id, last_run_at, last_status, last_error, last_summary,
        zero_output_streak, pilot_started_at, updated_at
      ) VALUES (
        $1, $2, $3, $4,
        $5, $6, $7,
        $8, $9, $10,
        $11, $12, $13, $14, $15,
        $16, $17, NOW()
      )
      ON CONFLICT (task_id) DO UPDATE SET
        desired_state = EXCLUDED.desired_state,
        lifecycle_stage = EXCLUDED.lifecycle_stage,
        critical = EXCLUDED.critical,
        paused_reason = EXCLUDED.paused_reason,
        paused_by = EXCLUDED.paused_by,
        paused_at = EXCLUDED.paused_at,
        consecutive_failures = EXCLUDED.consecutive_failures,
        circuit_open = EXCLUDED.circuit_open,
        circuit_opened_at = EXCLUDED.circuit_opened_at,
        last_run_id = EXCLUDED.last_run_id,
        last_run_at = EXCLUDED.last_run_at,
        last_status = EXCLUDED.last_status,
        last_error = EXCLUDED.last_error,
        last_summary = EXCLUDED.last_summary,
        zero_output_streak = EXCLUDED.zero_output_streak,
        pilot_started_at = EXCLUDED.pilot_started_at,
        updated_at = NOW()`,
      [
        merged.taskId,
        merged.desiredState,
        merged.lifecycleStage,
        merged.critical,
        merged.pausedReason ?? null,
        merged.pausedBy ?? null,
        merged.pausedAt ?? null,
        merged.consecutiveFailures,
        merged.circuitOpen,
        merged.circuitOpenedAt ?? null,
        merged.lastRunId ?? null,
        merged.lastRunAt ?? null,
        merged.lastStatus ?? null,
        merged.lastError ?? null,
        merged.lastSummary ?? null,
        merged.zeroOutputStreak,
        merged.pilotStartedAt ?? null,
      ],
    );
  } catch (err) {
    if (!isDbUnavailable(err)) logger.warn(`upsertTaskState(${taskId}) DB error:`, err);
  }
  return merged;
}

export async function isGlobalEmergencyPaused(): Promise<boolean> {
  const state = await getTaskState(GLOBAL_EMERGENCY_TASK_ID);
  return state?.desiredState === 'paused';
}

export async function setGlobalEmergencyPause(
  paused: boolean,
  actor: string,
  reason: string,
): Promise<AutomationTaskState> {
  return upsertTaskState(GLOBAL_EMERGENCY_TASK_ID, {
    desiredState: paused ? 'paused' : 'active',
    lifecycleStage: paused ? 'paused' : 'active',
    critical: true,
    pausedReason: paused ? reason : null,
    pausedBy: paused ? actor : null,
    pausedAt: paused ? new Date().toISOString() : null,
  });
}

// ─── automation_runs ─────────────────────────────────────────────────────────

function mapRunRow(r: Record<string, unknown>): AutomationRunRecord {
  const durationMs = pickCol(r, 'durationMs', 'duration_ms');
  const changeCardId = pickCol(r, 'changeCardId', 'change_card_id');
  const focusId = pickCol(r, 'focusId', 'focus_id');
  const requirementId = pickCol(r, 'requirementId', 'requirement_id');
  const errorClass = pickCol(r, 'errorClass', 'error_class');
  const errorMessage = pickCol(r, 'errorMessage', 'error_message');
  const artifactUri = pickCol(r, 'artifactUri', 'artifact_uri');
  const metricsJson = pickCol(r, 'metricsJson', 'metrics_json');
  return {
    runId: String(pickCol(r, 'runId', 'run_id')),
    taskId: String(pickCol(r, 'taskId', 'task_id')),
    schedulerType: pickCol(r, 'schedulerType', 'scheduler_type') as AutomationRunRecord['schedulerType'],
    triggerSource: pickCol(r, 'triggerSource', 'trigger_source') as AutomationRunRecord['triggerSource'],
    status: r.status as AutomationRunRecord['status'],
    startedAt: toIsoRequired(pickCol(r, 'startedAt', 'started_at')),
    finishedAt: toIsoOptional(pickCol(r, 'finishedAt', 'finished_at')),
    durationMs: durationMs != null ? Number(durationMs) : null,
    tokenInput: Number(pickCol(r, 'tokenInput', 'token_input') ?? 0),
    tokenCachedInput: Number(pickCol(r, 'tokenCachedInput', 'token_cached_input') ?? 0),
    tokenOutput: Number(pickCol(r, 'tokenOutput', 'token_output') ?? 0),
    tokenCostUsd: Number(pickCol(r, 'tokenCostUsd', 'token_cost_usd') ?? 0),
    filesChanged: Number(pickCol(r, 'filesChanged', 'files_changed') ?? 0),
    outputCount: Number(pickCol(r, 'outputCount', 'output_count') ?? 0),
    isZeroOutput: Boolean(pickCol(r, 'isZeroOutput', 'is_zero_output')),
    changeCardId: changeCardId ? String(changeCardId) : null,
    focusId: focusId ? String(focusId) : null,
    requirementId: requirementId ? String(requirementId) : null,
    summary: r.summary ? String(r.summary) : null,
    errorClass: errorClass ? String(errorClass) : null,
    errorMessage: errorMessage ? String(errorMessage) : null,
    artifactUri: artifactUri ? String(artifactUri) : null,
    metrics: (metricsJson as Record<string, unknown>) ?? {},
  };
}

export async function upsertAutomationRun(
  run: AutomationRunRecord,
  options: { skipSpoolOnFailure?: boolean; cwd?: string } = {},
): Promise<AutomationRunRecord> {
  const idx = memoryRuns.findIndex(r => r.runId === run.runId);
  if (idx >= 0) memoryRuns[idx] = run;
  else {
    memoryRuns.unshift(run);
    if (memoryRuns.length > 500) memoryRuns.pop();
  }

  try {
    await query(
      `INSERT INTO automation_runs (
        run_id, task_id, scheduler_type, trigger_source, status,
        started_at, finished_at, duration_ms,
        token_input, token_cached_input, token_output, token_cost_usd,
        files_changed, output_count, is_zero_output,
        change_card_id, focus_id, requirement_id,
        summary, error_class, error_message, artifact_uri, metrics_json
      ) VALUES (
        $1, $2, $3, $4, $5,
        $6, $7, $8,
        $9, $10, $11, $12,
        $13, $14, $15,
        $16, $17, $18,
        $19, $20, $21, $22, $23::jsonb
      )
      ON CONFLICT (run_id) DO UPDATE SET
        status = EXCLUDED.status,
        finished_at = EXCLUDED.finished_at,
        duration_ms = EXCLUDED.duration_ms,
        token_input = EXCLUDED.token_input,
        token_cached_input = EXCLUDED.token_cached_input,
        token_output = EXCLUDED.token_output,
        token_cost_usd = EXCLUDED.token_cost_usd,
        files_changed = EXCLUDED.files_changed,
        output_count = EXCLUDED.output_count,
        is_zero_output = EXCLUDED.is_zero_output,
        change_card_id = COALESCE(EXCLUDED.change_card_id, automation_runs.change_card_id),
        focus_id = COALESCE(EXCLUDED.focus_id, automation_runs.focus_id),
        requirement_id = COALESCE(EXCLUDED.requirement_id, automation_runs.requirement_id),
        summary = COALESCE(EXCLUDED.summary, automation_runs.summary),
        error_class = EXCLUDED.error_class,
        error_message = EXCLUDED.error_message,
        artifact_uri = COALESCE(EXCLUDED.artifact_uri, automation_runs.artifact_uri),
        metrics_json = EXCLUDED.metrics_json`,
      [
        run.runId,
        run.taskId,
        run.schedulerType,
        run.triggerSource,
        run.status,
        run.startedAt,
        run.finishedAt ?? null,
        run.durationMs ?? null,
        run.tokenInput ?? 0,
        run.tokenCachedInput ?? 0,
        run.tokenOutput ?? 0,
        run.tokenCostUsd ?? 0,
        run.filesChanged ?? 0,
        run.outputCount ?? 0,
        Boolean(run.isZeroOutput),
        run.changeCardId ?? null,
        run.focusId ?? null,
        run.requirementId ?? null,
        run.summary ?? null,
        run.errorClass ?? null,
        run.errorMessage ?? null,
        run.artifactUri ?? null,
        JSON.stringify(run.metrics ?? {}),
      ],
    );
  } catch (err) {
    if (!options.skipSpoolOnFailure && options.cwd) {
      try {
        appendRunToOfflineSpool(run, options.cwd);
      } catch {
        // Best effort spool
      }
    }
    if (!isDbUnavailable(err)) logger.warn(`upsertAutomationRun(${run.runId}) DB error:`, err);
  }
  return run;
}

export async function listAutomationRuns(filters: {
  taskId?: string;
  status?: string;
  sinceHours?: number;
  limit?: number;
} = {}): Promise<AutomationRunRecord[]> {
  const limit = Math.min(Math.max(filters.limit ?? 50, 1), 200);
  try {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filters.taskId) {
      params.push(filters.taskId);
      clauses.push(`task_id = $${params.length}`);
    }
    if (filters.status) {
      params.push(filters.status);
      clauses.push(`status = $${params.length}`);
    }
    if (filters.sinceHours && filters.sinceHours > 0) {
      params.push(filters.sinceHours);
      clauses.push(`started_at >= NOW() - ($${params.length} || ' hours')::interval`);
    }
    params.push(limit);
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = await query<Record<string, unknown>>(
      `SELECT * FROM automation_runs ${where} ORDER BY started_at DESC LIMIT $${params.length}`,
      params,
    );
    return rows.map(mapRunRow);
  } catch (err) {
    if (!isDbUnavailable(err)) logger.warn('listAutomationRuns fallback:', err);
    const cutoff = filters.sinceHours ? Date.now() - filters.sinceHours * 3600_000 : 0;
    return memoryRuns
      .filter(r => (!filters.taskId || r.taskId === filters.taskId))
      .filter(r => (!filters.status || r.status === filters.status))
      .filter(r => (!cutoff || Date.parse(r.startedAt) >= cutoff))
      .slice(0, limit);
  }
}

// ─── iteration_focus ─────────────────────────────────────────────────────────

function mapFocusRow(r: Record<string, unknown>): IterationFocus {
  const nonGoals = pickCol(r, 'nonGoals', 'non_goals');
  return {
    id: r.id != null ? Number(r.id) : undefined,
    weekOf: String(pickCol(r, 'weekOf', 'week_of')),
    mode: (r.mode as IterationFocus['mode']) ?? 'build',
    focuses: Array.isArray(r.focuses) ? (r.focuses as IterationFocus['focuses']) : [],
    nonGoals: Array.isArray(nonGoals) ? (nonGoals as IterationFocus['nonGoals']) : [],
    weeklyBudgetUsd: Number(pickCol(r, 'weeklyBudgetUsd', 'weekly_budget_usd') ?? 25),
    dailyBatchLimit: Number(pickCol(r, 'dailyBatchLimit', 'daily_batch_limit') ?? 1),
    notes: r.notes ? String(r.notes) : undefined,
    updatedBy: String(pickCol(r, 'updatedBy', 'updated_by') ?? 'system'),
    sourceChannel: String(pickCol(r, 'sourceChannel', 'source_channel') ?? 'cli'),
    createdAt: toIsoRequired(pickCol(r, 'createdAt', 'created_at')),
  };
}

export async function getActiveIterationFocus(): Promise<IterationFocus | null> {
  try {
    const row = await queryOne<Record<string, unknown>>(
      'SELECT * FROM iteration_focus WHERE is_active = TRUE ORDER BY created_at DESC, id DESC LIMIT 1',
    );
    if (!row) return memoryFocuses[0] ?? null;
    const mapped = mapFocusRow(row);
    memoryFocuses[0] = mapped;
    return mapped;
  } catch (err) {
    if (!isDbUnavailable(err)) logger.warn('getActiveIterationFocus fallback:', err);
    return memoryFocuses[0] ?? null;
  }
}

export async function saveIterationFocus(focus: Omit<IterationFocus, 'id' | 'createdAt'>): Promise<IterationFocus> {
  const created: IterationFocus = {
    ...focus,
    createdAt: new Date().toISOString(),
  };
  memoryFocuses.unshift(created);
  if (memoryFocuses.length > 50) memoryFocuses.pop();

  try {
    await query('UPDATE iteration_focus SET is_active = FALSE WHERE is_active = TRUE');
    const inserted = await queryOne<Record<string, unknown>>(
      `INSERT INTO iteration_focus (
        week_of, mode, focuses, non_goals, weekly_budget_usd, daily_batch_limit,
        notes, updated_by, source_channel, is_active
      ) VALUES ($1, $2, $3::jsonb, $4::jsonb, $5, $6, $7, $8, $9, TRUE)
      RETURNING *`,
      [
        focus.weekOf,
        focus.mode,
        JSON.stringify(focus.focuses),
        JSON.stringify(focus.nonGoals),
        focus.weeklyBudgetUsd,
        focus.dailyBatchLimit,
        focus.notes ?? null,
        focus.updatedBy,
        focus.sourceChannel,
      ],
    );
    if (inserted) {
      const mapped = mapFocusRow(inserted);
      memoryFocuses[0] = mapped;
      return mapped;
    }
  } catch (err) {
    if (!isDbUnavailable(err)) logger.warn('saveIterationFocus DB error:', err);
  }
  return created;
}

// ─── requirement_jobs ────────────────────────────────────────────────────────

function mapRequirementRow(r: Record<string, unknown>): RequirementJob {
  const feishuChatId = pickCol(r, 'feishuChatId', 'feishu_chat_id');
  const feishuMessageId = pickCol(r, 'feishuMessageId', 'feishu_message_id');
  const githubIssueNumber = pickCol(r, 'githubIssueNumber', 'github_issue_number');
  const githubIssueUrl = pickCol(r, 'githubIssueUrl', 'github_issue_url');
  const githubPrNumber = pickCol(r, 'githubPrNumber', 'github_pr_number');
  const githubPrUrl = pickCol(r, 'githubPrUrl', 'github_pr_url');
  const focusId = pickCol(r, 'focusId', 'focus_id');
  const branchName = pickCol(r, 'branchName', 'branch_name');
  const dualLoopRunId = pickCol(r, 'dualLoopRunId', 'dual_loop_run_id');
  const changeCardRef = pickCol(r, 'changeCardRef', 'change_card_ref');
  const commitSha = pickCol(r, 'commitSha', 'commit_sha');
  const rollbackSha = pickCol(r, 'rollbackSha', 'rollback_sha');
  const allowedPaths = pickCol(r, 'allowedPaths', 'allowed_paths');
  const acceptanceCriteria = pickCol(r, 'acceptanceCriteria', 'acceptance_criteria');
  const resultSummary = pickCol(r, 'resultSummary', 'result_summary');
  const errorMessage = pickCol(r, 'errorMessage', 'error_message');
  const verificationJson = pickCol(r, 'verificationJson', 'verification_json');
  return {
    id: String(r.id),
    title: String(r.title),
    description: String(r.description),
    source: r.source as RequirementJob['source'],
    requester: String(r.requester),
    feishuChatId: feishuChatId ? String(feishuChatId) : null,
    feishuMessageId: feishuMessageId ? String(feishuMessageId) : null,
    githubIssueNumber: githubIssueNumber != null ? Number(githubIssueNumber) : null,
    githubIssueUrl: githubIssueUrl ? String(githubIssueUrl) : null,
    githubPrNumber: githubPrNumber != null ? Number(githubPrNumber) : null,
    githubPrUrl: githubPrUrl ? String(githubPrUrl) : null,
    focusId: focusId ? String(focusId) : null,
    subsystem: String(r.subsystem ?? 'general'),
    estimatedTier: Number(pickCol(r, 'estimatedTier', 'estimated_tier') ?? 1) as RequirementJob['estimatedTier'],
    status: r.status as RequirementStatus,
    branchName: branchName ? String(branchName) : null,
    dualLoopRunId: dualLoopRunId ? String(dualLoopRunId) : null,
    changeCardRef: changeCardRef ? String(changeCardRef) : null,
    commitSha: commitSha ? String(commitSha) : null,
    rollbackSha: rollbackSha ? String(rollbackSha) : null,
    allowedPaths: Array.isArray(allowedPaths) ? (allowedPaths as string[]) : [],
    acceptanceCriteria: Array.isArray(acceptanceCriteria) ? (acceptanceCriteria as string[]) : [],
    resultSummary: resultSummary ? String(resultSummary) : null,
    errorMessage: errorMessage ? String(errorMessage) : null,
    verification: (verificationJson as Record<string, unknown>) ?? {},
    createdAt: toIsoRequired(pickCol(r, 'createdAt', 'created_at')),
    startedAt: toIsoOptional(pickCol(r, 'startedAt', 'started_at')),
    finishedAt: toIsoOptional(pickCol(r, 'finishedAt', 'finished_at')),
    updatedAt: toIsoRequired(pickCol(r, 'updatedAt', 'updated_at')),
  };
}

export async function createRequirementJob(job: RequirementJob): Promise<RequirementJob> {
  memoryRequirements.set(job.id, job);
  try {
    await query(
      `INSERT INTO requirement_jobs (
        id, title, description, source, requester,
        feishu_chat_id, feishu_message_id,
        github_issue_number, github_issue_url, github_pr_number, github_pr_url,
        focus_id, subsystem, estimated_tier, status,
        branch_name, dual_loop_run_id, change_card_ref, commit_sha, rollback_sha,
        allowed_paths, acceptance_criteria, result_summary, error_message, verification_json,
        created_at, started_at, finished_at, updated_at
      ) VALUES (
        $1, $2, $3, $4, $5,
        $6, $7,
        $8, $9, $10, $11,
        $12, $13, $14, $15,
        $16, $17, $18, $19, $20,
        $21::jsonb, $22::jsonb, $23, $24, $25::jsonb,
        $26, $27, $28, NOW()
      )`,
      [
        job.id,
        job.title,
        job.description,
        job.source,
        job.requester,
        job.feishuChatId ?? null,
        job.feishuMessageId ?? null,
        job.githubIssueNumber ?? null,
        job.githubIssueUrl ?? null,
        job.githubPrNumber ?? null,
        job.githubPrUrl ?? null,
        job.focusId ?? null,
        job.subsystem,
        job.estimatedTier,
        job.status,
        job.branchName ?? null,
        job.dualLoopRunId ?? null,
        job.changeCardRef ?? null,
        job.commitSha ?? null,
        job.rollbackSha ?? null,
        JSON.stringify(job.allowedPaths),
        JSON.stringify(job.acceptanceCriteria),
        job.resultSummary ?? null,
        job.errorMessage ?? null,
        JSON.stringify(job.verification ?? {}),
        job.createdAt,
        job.startedAt ?? null,
        job.finishedAt ?? null,
      ],
    );
  } catch (err) {
    if (!isDbUnavailable(err)) logger.warn(`createRequirementJob(${job.id}) DB error:`, err);
  }
  return job;
}

export async function getRequirementJob(id: string): Promise<RequirementJob | null> {
  try {
    const row = await queryOne<Record<string, unknown>>(
      'SELECT * FROM requirement_jobs WHERE id = $1',
      [id],
    );
    if (!row) return memoryRequirements.get(id) ?? null;
    const mapped = mapRequirementRow(row);
    memoryRequirements.set(id, mapped);
    return mapped;
  } catch (err) {
    if (!isDbUnavailable(err)) logger.warn(`getRequirementJob(${id}) fallback:`, err);
    return memoryRequirements.get(id) ?? null;
  }
}

export async function findRequirementByGithubIssue(issueNumber: number): Promise<RequirementJob | null> {
  try {
    const row = await queryOne<Record<string, unknown>>(
      'SELECT * FROM requirement_jobs WHERE github_issue_number = $1 LIMIT 1',
      [issueNumber],
    );
    if (row) return mapRequirementRow(row);
  } catch (err) {
    if (!isDbUnavailable(err)) logger.warn(`findRequirementByGithubIssue(${issueNumber}) fallback:`, err);
  }
  for (const job of memoryRequirements.values()) {
    if (job.githubIssueNumber === issueNumber) return job;
  }
  return null;
}

export async function listRequirementJobs(filters: {
  status?: RequirementStatus;
  limit?: number;
} = {}): Promise<RequirementJob[]> {
  const limit = Math.min(Math.max(filters.limit ?? 30, 1), 100);
  try {
    const params: unknown[] = [];
    const where = filters.status ? (params.push(filters.status), 'WHERE status = $1') : '';
    params.push(limit);
    const rows = await query<Record<string, unknown>>(
      `SELECT * FROM requirement_jobs ${where} ORDER BY created_at DESC LIMIT $${params.length}`,
      params,
    );
    return rows.map(mapRequirementRow);
  } catch (err) {
    if (!isDbUnavailable(err)) logger.warn('listRequirementJobs fallback:', err);
    return [...memoryRequirements.values()]
      .filter(j => (!filters.status || j.status === filters.status))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit);
  }
}

export async function updateRequirementJob(
  id: string,
  patch: Partial<Omit<RequirementJob, 'id' | 'createdAt'>>,
): Promise<RequirementJob | null> {
  const existing = await getRequirementJob(id);
  if (!existing) return null;
  const updated: RequirementJob = {
    ...existing,
    ...patch,
    id,
    updatedAt: new Date().toISOString(),
  };
  memoryRequirements.set(id, updated);
  try {
    await query(
      `UPDATE requirement_jobs SET
        title = $2,
        description = $3,
        feishu_chat_id = $4,
        feishu_message_id = $5,
        github_issue_number = $6,
        github_issue_url = $7,
        github_pr_number = $8,
        github_pr_url = $9,
        focus_id = $10,
        subsystem = $11,
        estimated_tier = $12,
        status = $13,
        branch_name = $14,
        dual_loop_run_id = $15,
        change_card_ref = $16,
        commit_sha = $17,
        rollback_sha = $18,
        allowed_paths = $19::jsonb,
        acceptance_criteria = $20::jsonb,
        result_summary = $21,
        error_message = $22,
        verification_json = $23::jsonb,
        started_at = $24,
        finished_at = $25,
        updated_at = NOW()
      WHERE id = $1`,
      [
        updated.id,
        updated.title,
        updated.description,
        updated.feishuChatId ?? null,
        updated.feishuMessageId ?? null,
        updated.githubIssueNumber ?? null,
        updated.githubIssueUrl ?? null,
        updated.githubPrNumber ?? null,
        updated.githubPrUrl ?? null,
        updated.focusId ?? null,
        updated.subsystem,
        updated.estimatedTier,
        updated.status,
        updated.branchName ?? null,
        updated.dualLoopRunId ?? null,
        updated.changeCardRef ?? null,
        updated.commitSha ?? null,
        updated.rollbackSha ?? null,
        JSON.stringify(updated.allowedPaths),
        JSON.stringify(updated.acceptanceCriteria),
        updated.resultSummary ?? null,
        updated.errorMessage ?? null,
        JSON.stringify(updated.verification ?? {}),
        updated.startedAt ?? null,
        updated.finishedAt ?? null,
      ],
    );
  } catch (err) {
    if (!isDbUnavailable(err)) logger.warn(`updateRequirementJob(${id}) DB error:`, err);
  }
  return updated;
}

// ─── remote_commands (Idempotency + TTL) ─────────────────────────────────────

export async function claimRemoteCommand(input: {
  idempotencyKey: string;
  actionId: string;
  actionType: string;
  actor: string;
  channel: string;
  targetId?: string;
  targetHash?: string;
  expiresAt: string;
}): Promise<{ claimed: boolean; existing?: RemoteCommandRecord }> {
  const now = new Date().toISOString();
  const record: RemoteCommandRecord = {
    idempotencyKey: input.idempotencyKey,
    actionId: input.actionId,
    actionType: input.actionType,
    actor: input.actor,
    channel: input.channel,
    targetId: input.targetId ?? null,
    targetHash: input.targetHash ?? null,
    expiresAt: input.expiresAt,
    status: 'processing',
    createdAt: now,
  };

  try {
    const inserted = await queryOne<Record<string, unknown>>(
      `INSERT INTO remote_commands (
        idempotency_key, action_id, action_type, actor, channel,
        target_id, target_hash, expires_at, status
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'processing')
      ON CONFLICT (idempotency_key) DO NOTHING
      RETURNING *`,
      [
        input.idempotencyKey,
        input.actionId,
        input.actionType,
        input.actor,
        input.channel,
        input.targetId ?? null,
        input.targetHash ?? null,
        input.expiresAt,
      ],
    );
    if (inserted) {
      memoryRemoteCommands.set(input.idempotencyKey, record);
      return { claimed: true };
    }
    const existingRow = await queryOne<Record<string, unknown>>(
      'SELECT * FROM remote_commands WHERE idempotency_key = $1',
      [input.idempotencyKey],
    );
    if (existingRow) {
      const targetId = pickCol(existingRow, 'targetId', 'target_id');
      const targetHash = pickCol(existingRow, 'targetHash', 'target_hash');
      const resultJson = pickCol(existingRow, 'resultJson', 'result_json');
      const errorMessage = pickCol(existingRow, 'errorMessage', 'error_message');
      return {
        claimed: false,
        existing: {
          idempotencyKey: String(pickCol(existingRow, 'idempotencyKey', 'idempotency_key')),
          actionId: String(pickCol(existingRow, 'actionId', 'action_id')),
          actionType: String(pickCol(existingRow, 'actionType', 'action_type')),
          actor: String(existingRow.actor),
          channel: String(existingRow.channel),
          targetId: targetId ? String(targetId) : null,
          targetHash: targetHash ? String(targetHash) : null,
          expiresAt: toIsoRequired(pickCol(existingRow, 'expiresAt', 'expires_at')),
          status: existingRow.status as RemoteCommandRecord['status'],
          result: (resultJson as Record<string, unknown>) ?? null,
          errorMessage: errorMessage ? String(errorMessage) : null,
          createdAt: toIsoRequired(pickCol(existingRow, 'createdAt', 'created_at')),
          finishedAt: toIsoOptional(pickCol(existingRow, 'finishedAt', 'finished_at')),
        },
      };
    }
  } catch (err) {
    if (!isDbUnavailable(err)) logger.warn(`claimRemoteCommand(${input.idempotencyKey}) fallback:`, err);
    const prev = memoryRemoteCommands.get(input.idempotencyKey);
    if (prev) return { claimed: false, existing: prev };
    memoryRemoteCommands.set(input.idempotencyKey, record);
    return { claimed: true };
  }
  return { claimed: true };
}

export async function finalizeRemoteCommand(
  idempotencyKey: string,
  status: Exclude<RemoteCommandRecord['status'], 'processing'>,
  result?: Record<string, unknown>,
  errorMessage?: string,
): Promise<void> {
  const existing = memoryRemoteCommands.get(idempotencyKey);
  if (existing) {
    existing.status = status;
    existing.result = result ?? null;
    existing.errorMessage = errorMessage ?? null;
    existing.finishedAt = new Date().toISOString();
  }
  try {
    await query(
      `UPDATE remote_commands
       SET status = $2, result_json = $3::jsonb, error_message = $4, finished_at = NOW()
       WHERE idempotency_key = $1`,
      [idempotencyKey, status, result ? JSON.stringify(result) : null, errorMessage ?? null],
    );
  } catch (err) {
    if (!isDbUnavailable(err)) logger.warn(`finalizeRemoteCommand(${idempotencyKey}) DB error:`, err);
  }
}

// ─── governance_audit_log ────────────────────────────────────────────────────

export async function recordAuditDecision(input: {
  eventType: string;
  actor: string;
  channel: string;
  targetType: string;
  targetId: string;
  decision: string;
  note?: string;
  payload?: Record<string, unknown>;
}): Promise<AuditDecisionRecord> {
  const decisionId = `dec-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const record: AuditDecisionRecord = {
    decisionId,
    eventType: input.eventType,
    actor: input.actor,
    channel: input.channel,
    targetType: input.targetType,
    targetId: input.targetId,
    decision: input.decision,
    note: input.note ?? null,
    payload: input.payload ?? {},
    createdAt: new Date().toISOString(),
  };
  memoryAuditLog.unshift(record);
  if (memoryAuditLog.length > 500) memoryAuditLog.pop();

  try {
    await query(
      `INSERT INTO governance_audit_log (
        decision_id, event_type, actor, channel, target_type, target_id, decision, note, payload_json
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)`,
      [
        record.decisionId,
        record.eventType,
        record.actor,
        record.channel,
        record.targetType,
        record.targetId,
        record.decision,
        record.note ?? null,
        JSON.stringify(record.payload ?? {}),
      ],
    );
  } catch (err) {
    if (!isDbUnavailable(err)) logger.warn(`recordAuditDecision(${decisionId}) DB error:`, err);
  }
  return record;
}

export async function listAuditDecisions(limit = 50): Promise<AuditDecisionRecord[]> {
  try {
    const rows = await query<Record<string, unknown>>(
      'SELECT * FROM governance_audit_log ORDER BY created_at DESC LIMIT $1',
      [Math.min(Math.max(limit, 1), 200)],
    );
    return rows.map(r => ({
      decisionId: String(pickCol(r, 'decisionId', 'decision_id')),
      eventType: String(pickCol(r, 'eventType', 'event_type')),
      actor: String(r.actor),
      channel: String(r.channel),
      targetType: String(pickCol(r, 'targetType', 'target_type')),
      targetId: String(pickCol(r, 'targetId', 'target_id')),
      decision: String(r.decision),
      note: r.note ? String(r.note) : null,
      payload: (pickCol(r, 'payloadJson', 'payload_json') as Record<string, unknown>) ?? {},
      createdAt: toIsoRequired(pickCol(r, 'createdAt', 'created_at')),
    }));
  } catch {
    return memoryAuditLog.slice(0, limit);
  }
}

export async function verifyDecisionIdExists(decisionId: string): Promise<boolean> {
  if (!decisionId) return false;
  if (memoryAuditLog.some(d => d.decisionId === decisionId)) return true;
  try {
    const row = await queryOne<Record<string, unknown>>(
      'SELECT decision_id FROM governance_audit_log WHERE decision_id = $1 LIMIT 1',
      [decisionId],
    );
    return Boolean(row && pickCol(row, 'decisionId', 'decision_id'));
  } catch {
    return false;
  }
}
