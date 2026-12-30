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

// ─── automation_task_states ──────────────────────────────────────────────────

function mapTaskStateRow(r: Record<string, unknown>): AutomationTaskState {
  return {
    taskId: String(r.task_id),
    desiredState: (r.desired_state as AutomationTaskState['desiredState']) ?? 'active',
    lifecycleStage: (r.lifecycle_stage as LifecycleStage) ?? 'active',
    critical: Boolean(r.critical),
    pausedReason: r.paused_reason ? String(r.paused_reason) : null,
    pausedBy: r.paused_by ? String(r.paused_by) : null,
    pausedAt: r.paused_at ? new Date(String(r.paused_at)).toISOString() : null,
    consecutiveFailures: Number(r.consecutive_failures ?? 0),
    circuitOpen: Boolean(r.circuit_open),
    circuitOpenedAt: r.circuit_opened_at ? new Date(String(r.circuit_opened_at)).toISOString() : null,
    lastRunId: r.last_run_id ? String(r.last_run_id) : null,
    lastRunAt: r.last_run_at ? new Date(String(r.last_run_at)).toISOString() : null,
    lastStatus: r.last_status ? String(r.last_status) : null,
    lastError: r.last_error ? String(r.last_error) : null,
    lastSummary: r.last_summary ? String(r.last_summary) : null,
    zeroOutputStreak: Number(r.zero_output_streak ?? 0),
    pilotStartedAt: r.pilot_started_at ? new Date(String(r.pilot_started_at)).toISOString() : null,
    updatedAt: r.updated_at ? new Date(String(r.updated_at)).toISOString() : new Date().toISOString(),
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
  return {
    runId: String(r.run_id),
    taskId: String(r.task_id),
    schedulerType: r.scheduler_type as AutomationRunRecord['schedulerType'],
    triggerSource: r.trigger_source as AutomationRunRecord['triggerSource'],
    status: r.status as AutomationRunRecord['status'],
    startedAt: new Date(String(r.started_at)).toISOString(),
    finishedAt: r.finished_at ? new Date(String(r.finished_at)).toISOString() : null,
    durationMs: r.duration_ms != null ? Number(r.duration_ms) : null,
    tokenInput: Number(r.token_input ?? 0),
    tokenCachedInput: Number(r.token_cached_input ?? 0),
    tokenOutput: Number(r.token_output ?? 0),
    tokenCostUsd: Number(r.token_cost_usd ?? 0),
    filesChanged: Number(r.files_changed ?? 0),
    outputCount: Number(r.output_count ?? 0),
    isZeroOutput: Boolean(r.is_zero_output),
    changeCardId: r.change_card_id ? String(r.change_card_id) : null,
    focusId: r.focus_id ? String(r.focus_id) : null,
    requirementId: r.requirement_id ? String(r.requirement_id) : null,
    summary: r.summary ? String(r.summary) : null,
    errorClass: r.error_class ? String(r.error_class) : null,
    errorMessage: r.error_message ? String(r.error_message) : null,
    artifactUri: r.artifact_uri ? String(r.artifact_uri) : null,
    metrics: (r.metrics_json as Record<string, unknown>) ?? {},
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
  return {
    id: r.id != null ? Number(r.id) : undefined,
    weekOf: String(r.week_of),
    mode: (r.mode as IterationFocus['mode']) ?? 'build',
    focuses: Array.isArray(r.focuses) ? (r.focuses as IterationFocus['focuses']) : [],
    nonGoals: Array.isArray(r.non_goals) ? (r.non_goals as IterationFocus['nonGoals']) : [],
    weeklyBudgetUsd: Number(r.weekly_budget_usd ?? 25),
    dailyBatchLimit: Number(r.daily_batch_limit ?? 1),
    notes: r.notes ? String(r.notes) : undefined,
    updatedBy: String(r.updated_by ?? 'system'),
    sourceChannel: String(r.source_channel ?? 'cli'),
    createdAt: r.created_at ? new Date(String(r.created_at)).toISOString() : new Date().toISOString(),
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
  return {
    id: String(r.id),
    title: String(r.title),
    description: String(r.description),
    source: r.source as RequirementJob['source'],
    requester: String(r.requester),
    feishuChatId: r.feishu_chat_id ? String(r.feishu_chat_id) : null,
    feishuMessageId: r.feishu_message_id ? String(r.feishu_message_id) : null,
    githubIssueNumber: r.github_issue_number != null ? Number(r.github_issue_number) : null,
    githubIssueUrl: r.github_issue_url ? String(r.github_issue_url) : null,
    githubPrNumber: r.github_pr_number != null ? Number(r.github_pr_number) : null,
    githubPrUrl: r.github_pr_url ? String(r.github_pr_url) : null,
    focusId: r.focus_id ? String(r.focus_id) : null,
    subsystem: String(r.subsystem ?? 'general'),
    estimatedTier: Number(r.estimated_tier ?? 1) as RequirementJob['estimatedTier'],
    status: r.status as RequirementStatus,
    branchName: r.branch_name ? String(r.branch_name) : null,
    dualLoopRunId: r.dual_loop_run_id ? String(r.dual_loop_run_id) : null,
    changeCardRef: r.change_card_ref ? String(r.change_card_ref) : null,
    commitSha: r.commit_sha ? String(r.commit_sha) : null,
    rollbackSha: r.rollback_sha ? String(r.rollback_sha) : null,
    allowedPaths: Array.isArray(r.allowed_paths) ? (r.allowed_paths as string[]) : [],
    acceptanceCriteria: Array.isArray(r.acceptance_criteria) ? (r.acceptance_criteria as string[]) : [],
    resultSummary: r.result_summary ? String(r.result_summary) : null,
    errorMessage: r.error_message ? String(r.error_message) : null,
    verification: (r.verification_json as Record<string, unknown>) ?? {},
    createdAt: new Date(String(r.created_at)).toISOString(),
    startedAt: r.started_at ? new Date(String(r.started_at)).toISOString() : null,
    finishedAt: r.finished_at ? new Date(String(r.finished_at)).toISOString() : null,
    updatedAt: new Date(String(r.updated_at)).toISOString(),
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
      return {
        claimed: false,
        existing: {
          idempotencyKey: String(existingRow.idempotency_key),
          actionId: String(existingRow.action_id),
          actionType: String(existingRow.action_type),
          actor: String(existingRow.actor),
          channel: String(existingRow.channel),
          targetId: existingRow.target_id ? String(existingRow.target_id) : null,
          targetHash: existingRow.target_hash ? String(existingRow.target_hash) : null,
          expiresAt: new Date(String(existingRow.expires_at)).toISOString(),
          status: existingRow.status as RemoteCommandRecord['status'],
          result: (existingRow.result_json as Record<string, unknown>) ?? null,
          errorMessage: existingRow.error_message ? String(existingRow.error_message) : null,
          createdAt: new Date(String(existingRow.created_at)).toISOString(),
          finishedAt: existingRow.finished_at ? new Date(String(existingRow.finished_at)).toISOString() : null,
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
      decisionId: String(r.decision_id),
      eventType: String(r.event_type),
      actor: String(r.actor),
      channel: String(r.channel),
      targetType: String(r.target_type),
      targetId: String(r.target_id),
      decision: String(r.decision),
      note: r.note ? String(r.note) : null,
      payload: (r.payload_json as Record<string, unknown>) ?? {},
      createdAt: new Date(String(r.created_at)).toISOString(),
    }));
  } catch {
    return memoryAuditLog.slice(0, limit);
  }
}

export async function verifyDecisionIdExists(decisionId: string): Promise<boolean> {
  if (!decisionId) return false;
  if (memoryAuditLog.some(d => d.decisionId === decisionId)) return true;
  try {
    const row = await queryOne<{ decision_id: string }>(
      'SELECT decision_id FROM governance_audit_log WHERE decision_id = $1 LIMIT 1',
      [decisionId],
    );
    return Boolean(row?.decision_id);
  } catch {
    return false;
  }
}
