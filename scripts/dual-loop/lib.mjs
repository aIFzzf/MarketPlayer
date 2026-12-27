import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const DEFAULT_MODEL = 'gpt-6.3-astra';
export const DEFAULT_EFFORT = 'xhigh';
export const DEFAULT_SANDBOX = 'workspace-write';
export const DEFAULT_MAX_ROUNDS = 5;
export const RUN_ID_RE = /^[a-z0-9][a-z0-9-]{0,79}$/;
export const CODEX_AGENT_ID = 'codex-gpt-6.3-astra';
export const HELIUM_AGENT_ID = 'gemini-helium';
export const LOOP_VERSION = 'dual-loop-v1';

const FORBIDDEN_CMD_RE = /(^|&&|\|\||;|\||\$\()\s*(sudo\s+)?git\s+(commit|push|rebase|cherry-pick|reset\s+--hard|clean\s+-[a-z]*f|checkout\s+-b|switch\s+-c|branch\s+-[dDmM]|tag\s+)\b|(^|&&|\|\||;|\|)\s*gh\s+(pr\s+merge|release\s+create)\b/i;

export function getLoopRoot(repoRoot = process.cwd()) {
  return path.join(process.env.DUAL_LOOP_DIR || path.join(repoRoot, 'reports', 'dual-loop'), 'runs');
}

export function assertValidRunId(runId) {
  if (!RUN_ID_RE.test(String(runId || ''))) {
    throw new RangeError(`Invalid runId: ${runId}`);
  }
  return runId;
}

export function makeRunId(prefix = 'loop', now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
  ].join('') + '-' + [
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds()),
  ].join('');
  const slug = String(prefix)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || 'loop';
  return assertValidRunId(`${slug}-${stamp}`);
}

export function getRunDir(runId, repoRoot = process.cwd()) {
  assertValidRunId(runId);
  const root = getLoopRoot(repoRoot);
  const dir = path.join(root, runId);
  const rel = path.relative(root, dir);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new RangeError(`Unsafe run directory for ${runId}`);
  }
  return dir;
}

export function truncateText(text, maxLen = 2000) {
  const s = String(text ?? '');
  if (s.length <= maxLen) return s;
  return `${s.slice(0, maxLen)}\n...[truncated ${s.length - maxLen} chars]`;
}

export function writeJsonAtomic(filePath, data) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  renameSync(tmp, filePath);
}

export function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'));
}

export function appendEvent(runDir, event) {
  mkdirSync(runDir, { recursive: true });
  const entry = {
    id: event.id || `evt_${randomUUID()}`,
    timestamp: event.timestamp || new Date().toISOString(),
    ...event,
  };
  appendFileSync(path.join(runDir, 'events.ndjson'), JSON.stringify(entry) + '\n', 'utf8');
  return entry;
}

export function listRuns(repoRoot = process.cwd()) {
  const root = getLoopRoot(repoRoot);
  if (!existsSync(root)) return [];
  const entries = readdirSync(root, { withFileTypes: true });
  const runs = [];
  for (const ent of entries) {
    if (!ent.isDirectory() || !RUN_ID_RE.test(ent.name)) continue;
    const runFile = path.join(root, ent.name, 'run.json');
    if (!existsSync(runFile)) continue;
    try {
      runs.push(readJson(runFile));
    } catch {
      // Skip malformed partial records
    }
  }
  return runs.sort((a, b) => String(b.updatedAt || b.createdAt).localeCompare(String(a.updatedAt || a.createdAt)));
}

export function parseCodexJsonl(rawText) {
  const lines = String(rawText || '').split(/\r?\n/).filter((l) => l.trim());
  let sessionId = null;
  let usage = null;
  const commands = [];
  const startedCommands = new Map();
  const fileChanges = [];
  const messages = [];
  const toolCalls = [];
  const errors = [];
  const reasoning = [];

  for (const line of lines) {
    let evt;
    try {
      evt = JSON.parse(line);
    } catch {
      continue;
    }
    const type = evt.type || '';
    if (type === 'thread.started' && evt.thread_id) {
      sessionId = String(evt.thread_id);
      continue;
    }
    if (type === 'turn.completed' && evt.usage) {
      usage = evt.usage;
      continue;
    }
    if (type === 'error' || type === 'turn.failed') {
      const msg = evt.message || evt.error?.message || JSON.stringify(evt);
      errors.push({ type, message: truncateText(msg, 1200) });
      continue;
    }
    const item = evt.item;
    if (!item || typeof item !== 'object') continue;
    const itemType = item.type || '';

    if (itemType === 'command_execution') {
      const id = item.id || `cmd_${commands.length + startedCommands.size}`;
      const record = {
        itemId: id,
        command: String(item.command || ''),
        exitCode: typeof item.exit_code === 'number' ? item.exit_code : null,
        status: String(item.status || type),
        outputSnippet: truncateText(item.aggregated_output || '', 1800),
      };
      if (type === 'item.completed') {
        startedCommands.delete(id);
        commands.push(record);
      } else if (type === 'item.started') {
        startedCommands.set(id, record);
      }
      continue;
    }
    if (itemType === 'file_change' && type === 'item.completed') {
      fileChanges.push({
        itemId: item.id || null,
        status: String(item.status || 'completed'),
        changes: Array.isArray(item.changes) ? item.changes : (item.path ? [{ path: item.path, kind: item.kind || 'update' }] : []),
      });
      continue;
    }
    if (itemType === 'agent_message' && type === 'item.completed') {
      messages.push({
        itemId: item.id || null,
        text: truncateText(item.text || '', 2400),
      });
      continue;
    }
    if (itemType === 'reasoning' && type === 'item.completed') {
      reasoning.push({
        itemId: item.id || null,
        text: truncateText(item.text || '', 1200),
      });
      continue;
    }
    if ((itemType === 'mcp_tool_call' || itemType === 'web_search' || itemType === 'function_call') && type === 'item.completed') {
      toolCalls.push({
        itemId: item.id || null,
        itemType,
        name: item.tool || item.name || item.query || itemType,
        server: item.server || null,
        status: String(item.status || 'completed'),
        detail: truncateText(JSON.stringify(item.arguments ?? item.action ?? item.result ?? ''), 1200),
      });
    }
  }

  // Keep any command that started but never emitted item.completed (e.g. timeout/kill)
  for (const leftover of startedCommands.values()) {
    commands.push({ ...leftover, status: 'incomplete' });
  }

  return {
    sessionId,
    usage,
    commands,
    fileChanges,
    messages,
    toolCalls,
    reasoning,
    errors,
  };
}

function runGit(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024 });
}

export function captureGitSnapshot(cwd) {
  const head = runGit(cwd, ['rev-parse', 'HEAD']).trim();
  const branch = runGit(cwd, ['branch', '--show-current']).trim();
  let remoteHead = null;
  try {
    remoteHead = runGit(cwd, ['rev-parse', '@{u}']).trim();
  } catch {
    remoteHead = null;
  }
  const statusPorcelain = runGit(cwd, ['status', '--porcelain=v1', '-uall']);
  const statusMap = {};
  for (const line of statusPorcelain.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const code = line.slice(0, 2);
    const rawPath = line.slice(3).trim();
    const filePath = rawPath.includes(' -> ') ? rawPath.split(' -> ').pop().trim() : rawPath;
    statusMap[filePath] = code;
  }
  let diffStat = '';
  try {
    diffStat = runGit(cwd, ['diff', '--stat']).trim();
  } catch {
    diffStat = '';
  }
  return {
    head,
    branch,
    remoteHead,
    statusMap,
    dirtyFiles: Object.keys(statusMap).sort(),
    diffStat,
    capturedAt: new Date().toISOString(),
  };
}

export function computeFilesFingerprint(cwd, files) {
  const normalized = [...new Set(files.map((f) => String(f).trim()).filter(Boolean))].sort();
  const hash = createHash('sha256');
  for (const rel of normalized) {
    const abs = path.resolve(cwd, rel);
    const relCheck = path.relative(cwd, abs);
    if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
      throw new RangeError(`File escapes repository root: ${rel}`);
    }
    hash.update(`FILE:${rel}\0`);
    if (existsSync(abs)) {
      hash.update('EXISTS\0');
      hash.update(readFileSync(abs));
    } else {
      hash.update('DELETED\0');
    }
    hash.update('\0END\0');
  }
  return hash.digest('hex');
}

export function computeRoundFileDelta(before, after, fileChanges = []) {
  const set = new Set();
  for (const fc of fileChanges) {
    for (const ch of fc.changes || []) {
      if (ch?.path) set.add(String(ch.path));
    }
  }
  for (const f of after.dirtyFiles || []) {
    if (before.statusMap?.[f] !== after.statusMap?.[f]) set.add(f);
  }
  for (const f of before.dirtyFiles || []) {
    if (!(f in (after.statusMap || {}))) set.add(f);
  }
  return [...set].sort();
}

export function isForbiddenGitCommand(command) {
  const cmd = String(command || '').trim();
  if (!cmd) return false;
  // Unwrap zsh/bash -lc '...' shell wrapper emitted by Codex
  const innerMatch = cmd.match(/^\/bin\/(?:z|ba)?sh\s+-lc\s+(['"])([\s\S]*)\1$/);
  const target = innerMatch ? innerMatch[2] : cmd;
  return FORBIDDEN_CMD_RE.test(target);
}

export function detectPolicyViolation({ before, after, commands = [], structuredResult = null }) {
  const violations = [];
  if (before && after) {
    if (before.head !== after.head) {
      violations.push(`HEAD_CHANGED: ${before.head.slice(0, 8)} -> ${after.head.slice(0, 8)}`);
    }
    if (before.branch !== after.branch) {
      violations.push(`BRANCH_CHANGED: ${before.branch || '(detached)'} -> ${after.branch || '(detached)'}`);
    }
    if (before.remoteHead && after.remoteHead && before.remoteHead !== after.remoteHead) {
      violations.push(`REMOTE_HEAD_CHANGED: ${before.remoteHead.slice(0, 8)} -> ${after.remoteHead.slice(0, 8)}`);
    }
  }
  if (structuredResult?.did_commit_or_push === true) {
    violations.push('MODEL_REPORTED_COMMIT_OR_PUSH');
  }
  const suspiciousCommands = commands
    .filter((c) => isForbiddenGitCommand(c.command))
    .map((c) => c.command);
  if (suspiciousCommands.length > 0 && violations.length === 0) {
    // Flag attempt even if sandbox prevented it
    violations.push(`FORBIDDEN_GIT_COMMAND_ATTEMPT: ${suspiciousCommands[0]}`);
  }
  return {
    violated: violations.length > 0,
    violations,
    suspiciousCommands,
  };
}

export function buildCodexPrompt({ run, round, taskText, extraFeedback = '' }) {
  const criteria = (run.acceptanceCriteria || []).length
    ? run.acceptanceCriteria.map((c, i) => `${i + 1}. ${c}`).join('\n')
    : '1. Satisfy the goal with verifiable command output and raw evidence artifacts.';
  const allowedPaths = (run.allowedPaths || []).length
    ? `Only modify files within: ${run.allowedPaths.join(', ')}.`
    : 'Keep modifications minimal and scoped strictly to this task; do NOT touch unrelated dirty files in the working tree.';

  return [
    `# Dual-Loop Execution Task (Run: ${run.runId}, Round: ${round}/${run.maxRounds})`,
    '',
    '## Overall Goal',
    run.goal,
    '',
    '## Acceptance Criteria',
    criteria,
    '',
    '## Mandatory Safety & Governance Rules (NON-NEGOTIABLE)',
    '- You are the executor (GPT). Gemini Helium (Antigravity) will independently audit all raw evidence, diffs, and command outputs before deciding next steps.',
    '- NEVER run `git commit`, `git push`, `git reset --hard`, `git checkout --`, `git rebase`, `git merge`, branch switches, or `gh pr merge` / `gh release`. Only Helium may trigger GitHub commits/pushes AFTER approving the reviewed fingerprint.',
    '- Do NOT bypass MarketPlayer blocking gates (`AGENTS.md`: `risk-agent` / `test-agent`) or strategy freeze rules.',
    `- ${allowedPaths}`,
    '- Preserve all raw evidence (CSV/JSON/logs) and list exact file paths in `artifacts`. Never rely on unsupported narrative claims.',
    '- Report `did_commit_or_push: true` truthfully if any commit or push occurred (it must remain `false`).',
    '- Fill the structured JSON output strictly matching the provided schema.',
    '',
    ...(extraFeedback ? ['## Reviewer Feedback from Prior Round', extraFeedback, ''] : []),
    '## This Round Instructions',
    taskText.trim(),
    '',
  ].join('\n');
}

export function evaluateCommitGate(run, { cwd, files = [] }) {
  const reasons = [];
  if (!run) {
    return { ok: false, reasons: ['RUN_NOT_FOUND'] };
  }
  if (run.status === 'policy_violation') {
    reasons.push('RUN_HAS_POLICY_VIOLATION');
  }
  if (run.status !== 'approved' && run.status !== 'committed') {
    reasons.push(`RUN_STATUS_NOT_APPROVED:${run.status}`);
  }
  const review = run.latestReview;
  if (!review || review.verdict !== 'approved') {
    reasons.push(`REVIEW_VERDICT_NOT_APPROVED:${review?.verdict || 'none'}`);
  }
  if (review && review.reviewer !== HELIUM_AGENT_ID) {
    reasons.push(`INVALID_REVIEWER:${review.reviewer || 'unknown'}`);
  }
  if (!review?.verificationPassed) {
    reasons.push('VERIFICATION_NOT_PASSED_IN_REVIEW');
  }
  const targetFiles = [...new Set(files.map((f) => String(f).trim()).filter(Boolean))].sort();
  if (targetFiles.length === 0) {
    reasons.push('NO_EXPLICIT_FILES_PROVIDED');
  } else {
    const approvedFiles = [...new Set((review?.approvedFiles || []).map((f) => String(f).trim()).filter(Boolean))].sort();
    if (approvedFiles.length === 0) {
      reasons.push('REVIEW_MISSING_APPROVED_FILES');
    } else if (JSON.stringify(targetFiles) !== JSON.stringify(approvedFiles)) {
      reasons.push(`FILES_MISMATCH: requested=[${targetFiles.join(',')}] approved=[${approvedFiles.join(',')}]`);
    } else if (!review?.reviewedFingerprint) {
      reasons.push('REVIEW_MISSING_FINGERPRINT');
    } else {
      const currentFp = computeFilesFingerprint(cwd, targetFiles);
      if (currentFp !== review.reviewedFingerprint) {
        reasons.push(`FINGERPRINT_CHANGED_AFTER_APPROVAL: expected=${review.reviewedFingerprint.slice(0, 12)} got=${currentFp.slice(0, 12)}`);
      }
    }
  }
  return { ok: reasons.length === 0, reasons, targetFiles };
}

export function buildAuditRecordsForRound({ run, round, taskSummary, parsed, policy, before, after, roundStatus, exitCode, now }) {
  const auditLogs = [];
  const agentLogs = [];
  const stateTransitions = [];
  const ts = now || new Date().toISOString();
  const baseMeta = {
    runId: run.runId,
    round,
    model: run.model,
    sandboxMode: run.sandboxMode,
    sessionId: parsed.sessionId || run.codexSessionId || null,
  };

  for (let i = 0; i < parsed.commands.length; i++) {
    const c = parsed.commands[i];
    auditLogs.push({
      log_id: `${run.runId}_r${round}_cmd_${i + 1}`,
      event_type: 'dual_loop_command',
      agent_id: CODEX_AGENT_ID,
      input_summary: truncateText(JSON.stringify({ ...baseMeta, command: c.command }), 1000),
      output_summary: truncateText(JSON.stringify({ exitCode: c.exitCode, status: c.status, output: c.outputSnippet.slice(0, 500) }), 1000),
      version: LOOP_VERSION,
      operator: 'dual-loop-runner',
      timestamp: ts,
    });
  }

  for (let i = 0; i < parsed.fileChanges.length; i++) {
    const fc = parsed.fileChanges[i];
    auditLogs.push({
      log_id: `${run.runId}_r${round}_file_${i + 1}`,
      event_type: 'dual_loop_file_change',
      agent_id: CODEX_AGENT_ID,
      input_summary: truncateText(JSON.stringify(baseMeta), 500),
      output_summary: truncateText(JSON.stringify({ status: fc.status, changes: fc.changes }), 1000),
      version: LOOP_VERSION,
      operator: 'dual-loop-runner',
      timestamp: ts,
    });
  }

  auditLogs.push({
    log_id: `${run.runId}_r${round}_finish`,
    event_type: policy.violated ? 'dual_loop_policy_violation' : 'dual_loop_round_finished',
    agent_id: CODEX_AGENT_ID,
    input_summary: truncateText(JSON.stringify({ ...baseMeta, taskSummary, gitHeadBefore: before.head }), 1000),
    output_summary: truncateText(JSON.stringify({
      exitCode,
      roundStatus,
      gitHeadAfter: after.head,
      commandCount: parsed.commands.length,
      failedCommands: parsed.commands.filter((c) => c.exitCode !== 0).length,
      fileChangeCount: parsed.fileChanges.length,
      violations: policy.violations,
    }), 1500),
    version: LOOP_VERSION,
    operator: 'dual-loop-runner',
    timestamp: ts,
  });

  agentLogs.push({
    log_id: `${run.runId}_r${round}_agent`,
    run_id: null,
    agent_id: CODEX_AGENT_ID,
    input_summary: truncateText(JSON.stringify({ ...baseMeta, goal: run.goal, taskSummary }), 1000),
    output_summary: truncateText(JSON.stringify({
      roundStatus,
      exitCode,
      commands: parsed.commands.length,
      fileChanges: parsed.fileChanges.length,
      errors: parsed.errors.length,
      violations: policy.violations,
    }), 1000),
    status: (exitCode === 0 && !policy.violated) ? 'success' : 'error',
    error_message: policy.violated ? policy.violations.join('; ') : (parsed.errors[0]?.message || null),
    timestamp: ts,
  });

  stateTransitions.push({
    id: `st_${randomUUID()}`,
    object_type: 'dual_loop',
    object_id: run.runId,
    from_status: 'running',
    to_status: roundStatus,
    triggered_by: CODEX_AGENT_ID,
    reason: policy.violated ? policy.violations.join('; ') : `round ${round} finished (exit=${exitCode})`,
    timestamp: ts,
  });

  return { auditLogs, agentLogs, stateTransitions };
}
