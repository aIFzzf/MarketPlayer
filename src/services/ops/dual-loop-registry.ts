/**
 * 双模型闭环审计只读登记表：读取 reports/dual-loop/runs/ 供 MarketPlayer API 与看板展示。
 */
import { readdir, readFile } from 'fs/promises';
import { existsSync } from 'fs';
import path from 'path';

export const DUAL_LOOP_RUNS_DIR = path.join(process.cwd(), 'reports', 'dual-loop', 'runs');
const RUN_ID_RE = /^[a-z0-9][a-z0-9-]{0,79}$/;

export interface DualLoopReview {
  reviewer: string;
  round: number;
  verdict: 'continue' | 'approved' | 'blocked' | 'rejected';
  analysis: string;
  issues: string[];
  nextSteps: string[];
  evidenceChecked: string[];
  approvedFiles: string[];
  verificationPassed: boolean;
  reviewedFingerprint: string | null;
  reviewedAt: string;
}

export interface DualLoopGitGate {
  state: string;
  approvedAt: string | null;
  committedSha: string | null;
  committedAt?: string | null;
  pushed: boolean;
  pushTarget: string | null;
  lastBlockReasons: string[];
}

export interface DualLoopRoundSummary {
  round: number;
  roundLabel: string;
  status: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  exitCode: number;
  timedOut: boolean;
  sandboxMode: string;
  useNewSession: boolean;
  sessionId: string | null;
  gitHeadBefore: string;
  gitHeadAfter: string;
  changedFiles: string[];
  commandCount: number;
  failedCommandCount: number;
  fileChangeCount: number;
  toolCallCount: number;
  errorCount: number;
  usage: { input_tokens?: number; output_tokens?: number; cached_input_tokens?: number } | null;
  policyViolation: { violated: boolean; violations: string[]; suspiciousCommands: string[] };
  structuredResult: Record<string, unknown> | null;
  review: DualLoopReview | null;
}

export interface DualLoopRunRecord {
  schemaVersion: number;
  runId: string;
  goal: string;
  acceptanceCriteria: string[];
  allowedPaths: string[];
  cwd: string;
  model: string;
  reasoningEffort: string;
  sandboxMode: string;
  maxRounds: number;
  currentRound: number;
  status: string;
  codexSessionId: string | null;
  initialGitHead: string;
  branch: string;
  createdAt: string;
  updatedAt: string;
  rounds: DualLoopRoundSummary[];
  latestReview: DualLoopReview | null;
  gitGate: DualLoopGitGate;
  totals: {
    commands: number;
    failedCommands: number;
    fileChanges: number;
    toolCalls: number;
    errors: number;
    durationMs: number;
    inputTokens: number;
    outputTokens: number;
  };
}

export interface DualLoopRunSummary {
  runId: string;
  goal: string;
  status: string;
  model: string;
  reasoningEffort: string;
  sandboxMode: string;
  currentRound: number;
  maxRounds: number;
  branch: string;
  createdAt: string;
  updatedAt: string;
  gitGateState: string;
  committedSha: string | null;
  pushed: boolean;
  latestVerdict: string | null;
  totals: DualLoopRunRecord['totals'];
}

export interface DualLoopEvent {
  id: string;
  timestamp: string;
  type: string;
  actor: string;
  round: number;
  summary: string;
  data?: unknown;
}

export interface DualLoopRoundDetail {
  round: number;
  roundLabel: string;
  summary: DualLoopRoundSummary | null;
  task: string;
  result: Record<string, unknown> | null;
  review: DualLoopReview | null;
  diff: string;
  stderr: string;
}

function resolveRunsRoot(rootDir?: string): string {
  return rootDir ?? (process.env.DUAL_LOOP_DIR ? path.join(process.env.DUAL_LOOP_DIR, 'runs') : DUAL_LOOP_RUNS_DIR);
}

function resolveRunDir(runId: string, rootDir?: string): string {
  if (!RUN_ID_RE.test(runId)) throw new RangeError('Invalid runId');
  const root = resolveRunsRoot(rootDir);
  const dir = path.join(root, runId);
  const rel = path.relative(root, dir);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new RangeError('Invalid run path');
  }
  return dir;
}

async function readTextIfExists(filePath: string, maxChars = 120_000): Promise<string> {
  if (!existsSync(filePath)) return '';
  const text = await readFile(filePath, 'utf8');
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n...[truncated ${text.length - maxChars} chars]`;
}

export async function listDualLoopRuns(rootDir?: string): Promise<DualLoopRunSummary[]> {
  const root = resolveRunsRoot(rootDir);
  if (!existsSync(root)) return [];
  const entries = await readdir(root, { withFileTypes: true });
  const runs: DualLoopRunSummary[] = [];
  for (const ent of entries) {
    if (!ent.isDirectory() || !RUN_ID_RE.test(ent.name)) continue;
    const runFile = path.join(root, ent.name, 'run.json');
    if (!existsSync(runFile)) continue;
    try {
      const rec = JSON.parse(await readFile(runFile, 'utf8')) as DualLoopRunRecord;
      runs.push({
        runId: rec.runId,
        goal: rec.goal,
        status: rec.status,
        model: rec.model,
        reasoningEffort: rec.reasoningEffort,
        sandboxMode: rec.sandboxMode,
        currentRound: rec.currentRound,
        maxRounds: rec.maxRounds,
        branch: rec.branch,
        createdAt: rec.createdAt,
        updatedAt: rec.updatedAt,
        gitGateState: rec.gitGate?.state ?? 'locked',
        committedSha: rec.gitGate?.committedSha ?? null,
        pushed: Boolean(rec.gitGate?.pushed),
        latestVerdict: rec.latestReview?.verdict ?? null,
        totals: rec.totals,
      });
    } catch {
      // Ignore malformed run records
    }
  }
  return runs.sort((a, b) => String(b.updatedAt || b.createdAt).localeCompare(String(a.updatedAt || a.createdAt)));
}

export async function getDualLoopRun(runId: string, rootDir?: string): Promise<DualLoopRunRecord | null> {
  const runFile = path.join(resolveRunDir(runId, rootDir), 'run.json');
  if (!existsSync(runFile)) return null;
  return JSON.parse(await readFile(runFile, 'utf8')) as DualLoopRunRecord;
}

export async function getDualLoopEvents(
  runId: string,
  options: { round?: number; type?: string; limit?: number } = {},
  rootDir?: string,
): Promise<{ events: DualLoopEvent[]; total: number }> {
  const eventsFile = path.join(resolveRunDir(runId, rootDir), 'events.ndjson');
  if (!existsSync(eventsFile)) return { events: [], total: 0 };
  const raw = await readFile(eventsFile, 'utf8');
  const parsed: DualLoopEvent[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const evt = JSON.parse(line) as DualLoopEvent;
      if (options.round !== undefined && evt.round !== options.round) continue;
      if (options.type && evt.type !== options.type) continue;
      parsed.push(evt);
    } catch {
      // Ignore incomplete trailing line while writer flushes
    }
  }
  const total = parsed.length;
  const limit = Math.max(1, Math.min(1000, options.limit ?? 300));
  const events = parsed.length > limit ? parsed.slice(parsed.length - limit) : parsed;
  return { events, total };
}

export async function getDualLoopRoundDetail(
  runId: string,
  round: number,
  rootDir?: string,
): Promise<DualLoopRoundDetail | null> {
  if (!Number.isInteger(round) || round < 1 || round > 999) throw new RangeError('Invalid round');
  const run = await getDualLoopRun(runId, rootDir);
  if (!run) return null;
  const roundLabel = `round-${String(round).padStart(2, '0')}`;
  const roundDir = path.join(resolveRunDir(runId, rootDir), 'rounds', roundLabel);
  if (!existsSync(roundDir)) return null;
  const [task, resultText, reviewText, diff, stderr] = await Promise.all([
    readTextIfExists(path.join(roundDir, 'task.md')),
    readTextIfExists(path.join(roundDir, 'result.json')),
    readTextIfExists(path.join(roundDir, 'review.json')),
    readTextIfExists(path.join(roundDir, 'diff.patch'), 160_000),
    readTextIfExists(path.join(roundDir, 'stderr.log'), 40_000),
  ]);
  const summary = run.rounds.find((r) => r.round === round) ?? null;
  let result: Record<string, unknown> | null = null;
  let review: DualLoopReview | null = null;
  try { result = resultText ? (JSON.parse(resultText) as Record<string, unknown>) : null; } catch { result = null; }
  try { review = reviewText ? (JSON.parse(reviewText) as DualLoopReview) : null; } catch { review = null; }
  return { round, roundLabel, summary, task, result, review, diff, stderr };
}
