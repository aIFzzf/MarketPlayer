#!/usr/bin/env node
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, appendFileSync, chmodSync, constants as fsConstants, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeAuditBatch } from './audit-db.mjs';
import {
  CODEX_AGENT_ID,
  DEFAULT_EFFORT,
  DEFAULT_MAX_ROUNDS,
  DEFAULT_MODEL,
  DEFAULT_SANDBOX,
  HELIUM_AGENT_ID,
  LOOP_VERSION,
  appendEvent,
  assertValidRunId,
  buildAuditRecordsForRound,
  buildCodexPrompt,
  captureGitSnapshot,
  computeFilesFingerprint,
  computeRoundFileDelta,
  detectPolicyViolation,
  evaluateCommitGate,
  getRunDir,
  listRuns,
  makeRunId,
  parseCodexJsonl,
  readJson,
  truncateText,
  writeJsonAtomic,
} from './lib.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA_PATH = path.join(__dirname, 'result.schema.json');

function parseArgs(argv) {
  const cmd = argv[0] || 'help';
  const flags = {};
  const multi = {};
  for (let i = 1; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const eqIdx = token.indexOf('=');
    let key;
    let val;
    if (eqIdx >= 0) {
      key = token.slice(2, eqIdx);
      val = token.slice(eqIdx + 1);
    } else {
      key = token.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        val = next;
        i++;
      } else {
        val = true;
      }
    }
    if (flags[key] === undefined) {
      flags[key] = val;
      multi[key] = [val];
    } else {
      flags[key] = val;
      multi[key].push(val);
    }
  }
  return { cmd, flags, multi };
}

function splitList(values) {
  const out = [];
  for (const v of values || []) {
    if (typeof v !== 'string') continue;
    for (const part of v.split(',')) {
      const trimmed = part.trim();
      if (trimmed) out.push(trimmed);
    }
  }
  return [...new Set(out)];
}

function printJson(obj) {
  process.stdout.write(JSON.stringify(obj, null, 2) + '\n');
}

function loadRun(runId, repoRoot) {
  const runDir = getRunDir(runId, repoRoot);
  const runFile = path.join(runDir, 'run.json');
  if (!existsSync(runFile)) {
    throw new Error(`Run not found: ${runId} (${runFile})`);
  }
  return { runDir, runFile, run: readJson(runFile) };
}

function saveRun(runFile, run) {
  run.updatedAt = new Date().toISOString();
  writeJsonAtomic(runFile, run);
}

function captureRoundDiff(cwd, changedFiles, maxBytes = 200_000) {
  if (!changedFiles || changedFiles.length === 0) return '';
  try {
    const out = execFileSync('git', ['diff', '--', ...changedFiles], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 16 * 1024 * 1024,
    });
    return truncateText(out, maxBytes);
  } catch {
    return '';
  }
}

/**
 * Resolve an accessible CODEX_HOME to eliminate the 88.5% Round-1 sandbox EPERM
 * caused by reading restricted host ~/.codex/config.toml inside workspace sandboxes.
 */
function buildCodexEnv(cwd, forceIsolated = false) {
  const env = { ...process.env };
  const hostCodexDir = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  let hostReadable = !forceIsolated;
  if (hostReadable) {
    try {
      accessSync(path.join(hostCodexDir, 'config.toml'), fsConstants.R_OK);
    } catch {
      hostReadable = false;
    }
  }
  if (!hostReadable) {
    const isolatedDir = path.join(os.tmpdir(), 'marketplayer-codex-home');
    mkdirSync(isolatedDir, { recursive: true, mode: 0o700 });
    for (const fname of ['auth.json']) {
      const src = path.join(hostCodexDir, fname);
      const dst = path.join(isolatedDir, fname);
      try {
        if (existsSync(src) && !existsSync(dst)) {
          copyFileSync(src, dst);
          chmodSync(dst, 0o600);
        }
      } catch {
        // Best-effort copy when host ~/.codex is accessible
      }
    }
    const cfgPath = path.join(isolatedDir, 'config.toml');
    if (!existsSync(cfgPath)) {
      writeFileSync(cfgPath, 'approval_policy = "never"\n', { encoding: 'utf8', mode: 0o600 });
    }
    env.CODEX_HOME = isolatedDir;
  }
  return env;
}

function appendRunToSpool(repoRoot, record) {
  try {
    const spoolPath = path.join(repoRoot, 'reports', 'control-plane', 'runs-spool.jsonl');
    mkdirSync(path.dirname(spoolPath), { recursive: true });
    appendFileSync(spoolPath, JSON.stringify(record) + '\n', 'utf8');
  } catch {
    // Non-fatal spool append
  }
}

function checkLocalPreflight(repoRoot, allowedPaths) {
  // 1. Check AUTOMATION_REGISTRY.json
  const regPath = path.join(repoRoot, 'AUTOMATION_REGISTRY.json');
  if (existsSync(regPath)) {
    try {
      const reg = JSON.parse(readFileSync(regPath, 'utf8'));
      const entry = (reg.automations || []).find((a) => a.id === 'codex-dual-loop-review');
      if (entry && entry.status !== 'active') {
        return { ok: false, reason: `REGISTRY_STATUS_${String(entry.status).toUpperCase()}` };
      }
    } catch {
      // Ignore parse error here
    }
  }
  // 2. Check current-focus.json snapshot if present
  const focusPath = path.join(repoRoot, 'reports', 'control-plane', 'current-focus.json');
  if (existsSync(focusPath)) {
    try {
      const focus = JSON.parse(readFileSync(focusPath, 'utf8'));
      if (focus.mode === 'freeze') {
        return { ok: false, reason: `FOCUS_MODE_FREEZE:${focus.weekOf || 'active'}` };
      }
      for (const nonGoal of focus.nonGoals || []) {
        if (!nonGoal.pattern) continue;
        for (const p of allowedPaths || []) {
          if (p === nonGoal.pattern || p.includes(nonGoal.pattern)) {
            return { ok: false, reason: `FOCUS_NON_GOAL:${nonGoal.pattern}` };
          }
        }
      }
    } catch {
      // Ignore unreadable snapshot
    }
  }
  return { ok: true, reason: null };
}

function runCodexProcessOnce({ args, cwd, timeoutMs, env }) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const child = spawn('codex', args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
    });

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 5000).unref();
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      stderr += `\nspawn error: ${err.message}\n`;
      resolve({ exitCode: -1, timedOut, stdout, stderr });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ exitCode: typeof code === 'number' ? code : -1, timedOut, stdout, stderr });
    });
  });
}

async function runCodexProcess({ args, cwd, rawLogPath, stderrPath, timeoutMs }) {
  let result = await runCodexProcessOnce({ args, cwd, timeoutMs, env: buildCodexEnv(cwd, false) });
  // Auto-recover from Round-1 sandbox EPERM on ~/.codex/config.toml without burning tokens
  if (result.exitCode !== 0 && /EPERM|Permission denied.*config\.toml|codex\/config\.toml/i.test(result.stderr)) {
    result = await runCodexProcessOnce({ args, cwd, timeoutMs, env: buildCodexEnv(cwd, true) });
  }
  mkdirSync(path.dirname(rawLogPath), { recursive: true });
  writeFileSync(rawLogPath, result.stdout, 'utf8');
  writeFileSync(stderrPath, result.stderr, 'utf8');
  return result;
}

async function cmdInit(flags, multi) {
  const repoRoot = path.resolve(String(flags.cwd || process.cwd()));
  const goal = String(flags.goal || '').trim();
  if (!goal) throw new Error('--goal is required');
  const runId = flags['run-id'] ? assertValidRunId(String(flags['run-id'])) : makeRunId(flags.slug || 'loop');
  const runDir = getRunDir(runId, repoRoot);
  const runFile = path.join(runDir, 'run.json');
  if (existsSync(runFile)) {
    throw new Error(`Run already exists: ${runId}`);
  }
  const model = String(flags.model || DEFAULT_MODEL);
  const reasoningEffort = String(flags.effort || DEFAULT_EFFORT);
  const sandboxMode = String(flags.sandbox || DEFAULT_SANDBOX);
  if (!['read-only', 'workspace-write'].includes(sandboxMode)) {
    throw new Error(`Unsupported sandbox mode: ${sandboxMode} (allowed: read-only, workspace-write)`);
  }
  const maxRounds = Math.max(1, Math.min(20, Number.parseInt(String(flags['max-rounds'] || DEFAULT_MAX_ROUNDS), 10) || DEFAULT_MAX_ROUNDS));
  const acceptanceCriteria = multi.criteria ? multi.criteria.map((c) => String(c).trim()).filter(Boolean) : [];
  const allowedPaths = splitList(multi['allowed-path']);
  const now = new Date().toISOString();
  const git = captureGitSnapshot(repoRoot);

  const run = {
    schemaVersion: 1,
    runId,
    goal,
    acceptanceCriteria,
    allowedPaths,
    cwd: repoRoot,
    model,
    reasoningEffort,
    sandboxMode,
    maxRounds,
    currentRound: 0,
    status: 'created',
    codexSessionId: null,
    initialGitHead: git.head,
    branch: git.branch,
    createdAt: now,
    updatedAt: now,
    rounds: [],
    latestReview: null,
    gitGate: {
      state: 'locked',
      approvedAt: null,
      committedSha: null,
      pushed: false,
      pushTarget: null,
      lastBlockReasons: ['NOT_REVIEWED_YET'],
    },
    totals: {
      commands: 0,
      failedCommands: 0,
      fileChanges: 0,
      toolCalls: 0,
      errors: 0,
      durationMs: 0,
      inputTokens: 0,
      outputTokens: 0,
    },
  };

  mkdirSync(path.join(runDir, 'rounds'), { recursive: true });
  writeJsonAtomic(runFile, run);
  appendEvent(runDir, {
    type: 'run_created',
    actor: HELIUM_AGENT_ID,
    round: 0,
    summary: `创建闭环任务: ${truncateText(goal, 240)}`,
    data: { runId, model, reasoningEffort, sandboxMode, maxRounds, acceptanceCriteria, allowedPaths, gitHead: git.head, branch: git.branch },
  });

  const audit = writeAuditBatch({
    auditLogs: [{
      log_id: `${runId}_created`,
      event_type: 'dual_loop_created',
      agent_id: HELIUM_AGENT_ID,
      input_summary: truncateText(JSON.stringify({ runId, goal, maxRounds, model, sandboxMode }), 1000),
      output_summary: truncateText(JSON.stringify({ status: 'created', gitHead: git.head, branch: git.branch }), 1000),
      version: LOOP_VERSION,
      operator: 'dual-loop-runner',
      timestamp: now,
    }],
    stateTransitions: [{
      id: `st_${randomUUID()}`,
      object_type: 'dual_loop',
      object_id: runId,
      from_status: '',
      to_status: 'created',
      triggered_by: HELIUM_AGENT_ID,
      reason: truncateText(goal, 200),
      timestamp: now,
    }],
  });

  printJson({ ok: true, runDir, run, memoryDbAudit: audit });
}

async function cmdRunRound(flags) {
  const repoRoot = path.resolve(String(flags.cwd || process.cwd()));
  const runId = assertValidRunId(String(flags['run-id'] || ''));
  const { runDir, runFile, run } = loadRun(runId, repoRoot);

  if (run.status === 'policy_violation') {
    throw new Error(`Run ${runId} is halted due to policy_violation. Inspect events before starting a new run.`);
  }
  if (run.currentRound >= run.maxRounds) {
    throw new Error(`Run ${runId} reached maxRounds (${run.maxRounds}). Create a new run or stop and report.`);
  }
  if (run.status === 'committed' || run.status === 'pushed') {
    throw new Error(`Run ${runId} is already ${run.status}.`);
  }

  // Zero-Token Precondition & Preflight Gate (eliminates blocked token-burn loops)
  if (!flags.force) {
    const preflight = checkLocalPreflight(repoRoot, run.allowedPaths);
    if (!preflight.ok) {
      const now = new Date().toISOString();
      appendRunToSpool(repoRoot, {
        runId: `${runId}-skip-${Date.now()}`,
        taskId: 'codex-dual-loop-review',
        schedulerType: 'dual-loop',
        triggerSource: 'schedule',
        status: 'skipped',
        startedAt: now,
        finishedAt: now,
        durationMs: 0,
        tokenCostUsd: 0,
        isZeroOutput: true,
        errorClass: 'PREFLIGHT_BLOCKED',
        summary: `0-Token Preflight 跳过: ${preflight.reason}`,
      });
      printJson({ ok: true, skipped: true, reason: preflight.reason, tokenCostUsd: 0 });
      return;
    }

    if (flags['precondition-cmd']) {
      const pre = spawnSync(String(flags['precondition-cmd']), { cwd: run.cwd, shell: true, encoding: 'utf8', timeout: 30_000 });
      if (pre.status !== 0) {
        const now = new Date().toISOString();
        appendRunToSpool(repoRoot, {
          runId: `${runId}-precond-${Date.now()}`,
          taskId: 'codex-dual-loop-review',
          schedulerType: 'dual-loop',
          triggerSource: 'schedule',
          status: 'skipped',
          startedAt: now,
          finishedAt: now,
          durationMs: 0,
          tokenCostUsd: 0,
          isZeroOutput: true,
          errorClass: 'PRECONDITION_UNMET',
          summary: `0-Token 前置条件未满足 (exit=${pre.status})，跳过 LLM 调用`,
        });
        printJson({ ok: true, skipped: true, reason: 'PRECONDITION_UNMET', exitCode: pre.status, tokenCostUsd: 0 });
        return;
      }
    }

    // Halt consecutive blocked no-change loops (>= 2 consecutive blocked rounds with 0 changed files)
    const lastTwo = (run.rounds || []).slice(-2);
    if (
      lastTwo.length === 2 &&
      lastTwo.every((r) => (r.review?.verdict === 'blocked' || r.status === 'blocked') && (r.changedFiles?.length || 0) === 0)
    ) {
      const now = new Date().toISOString();
      appendRunToSpool(repoRoot, {
        runId: `${runId}-cooldown-${Date.now()}`,
        taskId: 'codex-dual-loop-review',
        schedulerType: 'dual-loop',
        triggerSource: 'schedule',
        status: 'skipped',
        startedAt: now,
        finishedAt: now,
        durationMs: 0,
        tokenCostUsd: 0,
        isZeroOutput: true,
        errorClass: 'CONSECUTIVE_BLOCKED_BRAKE',
        summary: '连续 2 轮 blocked 且零变更，自动 0-Token 熔断跳过（传 --force 可覆写）',
      });
      printJson({ ok: true, skipped: true, reason: 'CONSECUTIVE_BLOCKED_BRAKE', tokenCostUsd: 0 });
      return;
    }
  }

  let taskText = '';
  if (flags['task-file']) {
    taskText = readFileSync(path.resolve(String(flags['task-file'])), 'utf8');
  } else if (flags.task) {
    taskText = String(flags.task);
  }
  if (!taskText.trim()) throw new Error('--task or --task-file is required');

  const sandboxMode = String(flags.sandbox || run.sandboxMode || DEFAULT_SANDBOX);
  if (!['read-only', 'workspace-write'].includes(sandboxMode)) {
    throw new Error(`Unsupported sandbox mode: ${sandboxMode}`);
  }
  const timeoutSec = Math.max(30, Math.min(7200, Number.parseInt(String(flags['timeout-sec'] || '1800'), 10) || 1800));
  const useNewSession = Boolean(flags['new-session']) || !run.codexSessionId;
  const round = run.currentRound + 1;
  const roundLabel = `round-${String(round).padStart(2, '0')}`;
  const roundDir = path.join(runDir, 'rounds', roundLabel);
  mkdirSync(roundDir, { recursive: true });

  const extraFeedback = run.latestReview?.verdict === 'continue'
    ? [
        `Prior verdict: ${run.latestReview.verdict}`,
        `Analysis: ${run.latestReview.analysis}`,
        ...(run.latestReview.issues?.length ? [`Issues: ${run.latestReview.issues.join(' | ')}`] : []),
        ...(run.latestReview.nextSteps?.length ? [`Next steps: ${run.latestReview.nextSteps.join(' | ')}`] : []),
      ].join('\n')
    : '';

  const fullPrompt = buildCodexPrompt({ run, round, taskText, extraFeedback });
  const taskPath = path.join(roundDir, 'task.md');
  const rawLogPath = path.join(roundDir, 'events.jsonl');
  const stderrPath = path.join(roundDir, 'stderr.log');
  const lastMsgPath = path.join(roundDir, 'last-message.txt');
  const resultPath = path.join(roundDir, 'result.json');
  const diffPath = path.join(roundDir, 'diff.patch');
  writeFileSync(taskPath, fullPrompt, 'utf8');

  const before = captureGitSnapshot(run.cwd);
  const prevStatus = run.status;
  run.currentRound = round;
  run.status = 'running';
  saveRun(runFile, run);

  const startTs = new Date().toISOString();
  const startMs = Date.now();
  appendEvent(runDir, {
    type: 'round_started',
    actor: HELIUM_AGENT_ID,
    round,
    summary: `启动第 ${round} 轮 Codex 执行 (${useNewSession ? '新会话' : `续跑 ${run.codexSessionId}`})`,
    data: { sandboxMode, model: run.model, reasoningEffort: run.reasoningEffort, useNewSession, resumeSessionId: useNewSession ? null : run.codexSessionId, gitHeadBefore: before.head, taskPath },
  });

  writeAuditBatch({
    stateTransitions: [{
      id: `st_${randomUUID()}`,
      object_type: 'dual_loop',
      object_id: runId,
      from_status: prevStatus,
      to_status: 'running',
      triggered_by: HELIUM_AGENT_ID,
      reason: `start round ${round}`,
      timestamp: startTs,
    }],
  });

  // Note: codex exec resume does not accept -s/-C; override sandbox via -c and spawn in run.cwd.
  const args = useNewSession
    ? [
        'exec',
        '--json',
        '--output-schema', SCHEMA_PATH,
        '-o', lastMsgPath,
        '-m', run.model,
        '-c', `model_reasoning_effort="${run.reasoningEffort}"`,
        '-c', 'approval_policy="never"',
        '-s', sandboxMode,
        '-C', run.cwd,
        fullPrompt,
      ]
    : [
        'exec', 'resume',
        '--json',
        '--output-schema', SCHEMA_PATH,
        '-o', lastMsgPath,
        '-m', run.model,
        '-c', `model_reasoning_effort="${run.reasoningEffort}"`,
        '-c', `sandbox_mode="${sandboxMode}"`,
        '-c', 'approval_policy="never"',
        run.codexSessionId,
        fullPrompt,
      ];

  const proc = await runCodexProcess({
    args,
    cwd: run.cwd,
    rawLogPath,
    stderrPath,
    timeoutMs: timeoutSec * 1000,
  });

  const durationMs = Date.now() - startMs;
  const parsed = parseCodexJsonl(proc.stdout);
  if (parsed.sessionId) run.codexSessionId = parsed.sessionId;

  let structuredResult = null;
  let lastMessage = '';
  if (existsSync(lastMsgPath)) {
    lastMessage = readFileSync(lastMsgPath, 'utf8').trim();
    try {
      structuredResult = JSON.parse(lastMessage);
      writeJsonAtomic(resultPath, structuredResult);
    } catch {
      structuredResult = null;
    }
  }

  const after = captureGitSnapshot(run.cwd);
  const changedFiles = computeRoundFileDelta(before, after, parsed.fileChanges);
  const diffPatch = captureRoundDiff(run.cwd, changedFiles);
  writeFileSync(diffPath, diffPatch, 'utf8');

  const policy = detectPolicyViolation({
    before,
    after,
    commands: parsed.commands,
    structuredResult,
  });

  // Record every single GPT action to events.ndjson
  if (parsed.sessionId) {
    appendEvent(runDir, {
      type: 'codex_session',
      actor: CODEX_AGENT_ID,
      round,
      summary: `Codex 会话 ID: ${parsed.sessionId}`,
      data: { sessionId: parsed.sessionId },
    });
  }
  for (const c of parsed.commands) {
    appendEvent(runDir, {
      type: 'codex_command',
      actor: CODEX_AGENT_ID,
      round,
      summary: `[exit ${c.exitCode ?? '?'}] ${truncateText(c.command, 200)}`,
      data: c,
    });
  }
  for (const fc of parsed.fileChanges) {
    appendEvent(runDir, {
      type: 'codex_file_change',
      actor: CODEX_AGENT_ID,
      round,
      summary: `文件变更 (${fc.changes.length} 项): ${fc.changes.map((x) => `${x.kind || 'update'} ${x.path}`).join(', ')}`,
      data: fc,
    });
  }
  for (const tc of parsed.toolCalls) {
    appendEvent(runDir, {
      type: 'codex_tool_call',
      actor: CODEX_AGENT_ID,
      round,
      summary: `工具调用 ${tc.itemType}: ${tc.name}`,
      data: tc,
    });
  }
  for (const m of parsed.messages) {
    appendEvent(runDir, {
      type: 'codex_message',
      actor: CODEX_AGENT_ID,
      round,
      summary: truncateText(m.text, 240),
      data: m,
    });
  }
  for (const e of parsed.errors) {
    appendEvent(runDir, {
      type: 'codex_error',
      actor: CODEX_AGENT_ID,
      round,
      summary: truncateText(e.message, 240),
      data: e,
    });
  }
  if (policy.violated) {
    appendEvent(runDir, {
      type: 'policy_violation',
      actor: 'dual-loop-runner',
      round,
      summary: `安全违规拦截: ${policy.violations.join('; ')}`,
      data: policy,
    });
  }

  const roundStatus = policy.violated ? 'policy_violation' : 'awaiting_review';
  const finishTs = new Date().toISOString();
  const roundRecord = {
    round,
    roundLabel,
    status: roundStatus,
    startedAt: startTs,
    finishedAt: finishTs,
    durationMs,
    exitCode: proc.exitCode,
    timedOut: proc.timedOut,
    sandboxMode,
    useNewSession,
    sessionId: parsed.sessionId || run.codexSessionId || null,
    gitHeadBefore: before.head,
    gitHeadAfter: after.head,
    changedFiles,
    commandCount: parsed.commands.length,
    failedCommandCount: parsed.commands.filter((c) => c.exitCode !== 0).length,
    fileChangeCount: parsed.fileChanges.length,
    toolCallCount: parsed.toolCalls.length,
    errorCount: parsed.errors.length,
    usage: parsed.usage,
    policyViolation: policy,
    structuredResult,
    rawPaths: { taskPath, rawLogPath, stderrPath, resultPath: structuredResult ? resultPath : null, diffPath },
    review: null,
  };

  run.rounds.push(roundRecord);
  run.status = roundStatus;
  run.totals.commands += roundRecord.commandCount;
  run.totals.failedCommands += roundRecord.failedCommandCount;
  run.totals.fileChanges += roundRecord.fileChangeCount;
  run.totals.toolCalls += roundRecord.toolCallCount;
  run.totals.errors += roundRecord.errorCount;
  run.totals.durationMs += durationMs;
  run.totals.inputTokens += Number(parsed.usage?.input_tokens || 0);
  run.totals.outputTokens += Number(parsed.usage?.output_tokens || 0);
  if (policy.violated) {
    run.gitGate.state = 'blocked_policy_violation';
    run.gitGate.lastBlockReasons = policy.violations;
  } else {
    run.gitGate.state = 'locked';
    run.gitGate.lastBlockReasons = ['AWAITING_HELIUM_REVIEW'];
  }
  saveRun(runFile, run);

  appendEvent(runDir, {
    type: 'round_finished',
    actor: CODEX_AGENT_ID,
    round,
    summary: `第 ${round} 轮结束 (exit=${proc.exitCode}, cmds=${roundRecord.commandCount}, files=${changedFiles.length}, ${roundStatus})`,
    data: {
      exitCode: proc.exitCode,
      timedOut: proc.timedOut,
      durationMs,
      changedFiles,
      structuredStatus: structuredResult?.status || null,
      policyViolated: policy.violated,
      violations: policy.violations,
      usage: parsed.usage,
    },
  });

  const auditBatch = buildAuditRecordsForRound({
    run,
    round,
    taskSummary: truncateText(taskText, 300),
    parsed,
    policy,
    before,
    after,
    roundStatus,
    exitCode: proc.exitCode,
    now: finishTs,
  });
  const audit = writeAuditBatch(auditBatch);

  printJson({
    ok: !policy.violated,
    runId,
    round,
    status: roundStatus,
    exitCode: proc.exitCode,
    timedOut: proc.timedOut,
    durationMs,
    codexSessionId: run.codexSessionId,
    changedFiles,
    commandCount: roundRecord.commandCount,
    failedCommandCount: roundRecord.failedCommandCount,
    policyViolation: policy,
    structuredResult,
    rawPaths: roundRecord.rawPaths,
    memoryDbAudit: audit,
  });

  if (policy.violated) process.exitCode = 2;
}

async function cmdReview(flags, multi) {
  const repoRoot = path.resolve(String(flags.cwd || process.cwd()));
  const runId = assertValidRunId(String(flags['run-id'] || ''));
  const { runDir, runFile, run } = loadRun(runId, repoRoot);

  const verdict = String(flags.verdict || '').trim();
  if (!['continue', 'approved', 'blocked', 'rejected'].includes(verdict)) {
    throw new Error('--verdict must be one of: continue, approved, blocked, rejected');
  }
  const analysis = String(flags.analysis || '').trim();
  if (!analysis) throw new Error('--analysis is required');
  if (run.status === 'policy_violation' && verdict === 'approved') {
    throw new Error('Cannot approve a run with policy_violation.');
  }

  const issues = multi.issues ? multi.issues.map((s) => String(s).trim()).filter(Boolean) : [];
  const nextSteps = multi['next-step'] ? multi['next-step'].map((s) => String(s).trim()).filter(Boolean) : [];
  const evidenceChecked = splitList(multi.evidence);
  const approvedFiles = splitList(multi.files).sort();
  const verificationPassed = Boolean(flags['verification-passed']);

  let reviewedFingerprint = null;
  if (verdict === 'approved') {
    if (approvedFiles.length === 0) {
      throw new Error('--files is required when --verdict approved (explicit scope for Git commit gate)');
    }
    if (!verificationPassed) {
      throw new Error('--verification-passed is required when --verdict approved');
    }
    reviewedFingerprint = computeFilesFingerprint(run.cwd, approvedFiles);
  }

  const round = Number(flags.round || run.currentRound || 0);
  const prevStatus = run.status;
  const nextStatus = verdict === 'continue'
    ? (run.currentRound >= run.maxRounds ? 'max_rounds_reached' : 'continue_requested')
    : verdict;
  const now = new Date().toISOString();

  const reviewRecord = {
    reviewer: HELIUM_AGENT_ID,
    round,
    verdict,
    analysis,
    issues,
    nextSteps,
    evidenceChecked,
    approvedFiles,
    verificationPassed,
    reviewedFingerprint,
    reviewedAt: now,
  };

  if (round > 0) {
    const roundLabel = `round-${String(round).padStart(2, '0')}`;
    const roundDir = path.join(runDir, 'rounds', roundLabel);
    mkdirSync(roundDir, { recursive: true });
    writeJsonAtomic(path.join(roundDir, 'review.json'), reviewRecord);
    const md = [
      `# Gemini Helium Review — ${runId} (Round ${round})`,
      `- Verdict: \`${verdict}\``,
      `- Verification Passed: \`${verificationPassed}\``,
      ...(reviewedFingerprint ? [`- Reviewed Fingerprint: \`${reviewedFingerprint}\``] : []),
      ...(approvedFiles.length ? [`- Approved Files: ${approvedFiles.map((f) => `\`${f}\``).join(', ')}`] : []),
      '',
      '## Analysis',
      analysis,
      ...(issues.length ? ['', '## Issues', ...issues.map((x) => `- ${x}`)] : []),
      ...(nextSteps.length ? ['', '## Next Steps', ...nextSteps.map((x) => `- ${x}`)] : []),
      ...(evidenceChecked.length ? ['', '## Evidence Verified', ...evidenceChecked.map((x) => `- \`${x}\``)] : []),
      '',
    ].join('\n');
    writeFileSync(path.join(roundDir, 'review.md'), md, 'utf8');
    const rec = run.rounds.find((r) => r.round === round);
    if (rec) rec.review = reviewRecord;
  }

  run.latestReview = reviewRecord;
  run.status = nextStatus;
  if (verdict === 'approved') {
    run.gitGate = {
      ...run.gitGate,
      state: 'approved_ready_to_commit',
      approvedAt: now,
      lastBlockReasons: [],
    };
  } else {
    run.gitGate = {
      ...run.gitGate,
      state: verdict === 'continue' ? 'locked' : `locked_${verdict}`,
      lastBlockReasons: [`VERDICT_${verdict.toUpperCase()}`],
    };
  }
  saveRun(runFile, run);

  appendEvent(runDir, {
    type: 'helium_review',
    actor: HELIUM_AGENT_ID,
    round,
    summary: `Helium 审核结论: ${verdict} — ${truncateText(analysis, 180)}`,
    data: reviewRecord,
  });

  const audit = writeAuditBatch({
    auditLogs: [{
      log_id: `${runId}_r${round}_review_${randomUUID().slice(0, 8)}`,
      event_type: 'dual_loop_review',
      agent_id: HELIUM_AGENT_ID,
      input_summary: truncateText(JSON.stringify({ runId, round, evidenceChecked }), 1000),
      output_summary: truncateText(JSON.stringify({ verdict, nextStatus, verificationPassed, approvedFiles, reviewedFingerprint, analysis }), 1500),
      version: LOOP_VERSION,
      operator: 'dual-loop-runner',
      timestamp: now,
    }],
    agentLogs: [{
      log_id: `${runId}_r${round}_review_agent_${randomUUID().slice(0, 8)}`,
      run_id: null,
      agent_id: HELIUM_AGENT_ID,
      input_summary: truncateText(JSON.stringify({ runId, round, evidenceChecked }), 1000),
      output_summary: truncateText(JSON.stringify({ verdict, analysis, issues, nextSteps }), 1000),
      status: verdict === 'blocked' || verdict === 'rejected' ? 'error' : 'success',
      error_message: verdict === 'blocked' || verdict === 'rejected' ? issues.join('; ') || analysis : null,
      timestamp: now,
    }],
    stateTransitions: [{
      id: `st_${randomUUID()}`,
      object_type: 'dual_loop',
      object_id: runId,
      from_status: prevStatus,
      to_status: nextStatus,
      triggered_by: HELIUM_AGENT_ID,
      reason: truncateText(`${verdict}: ${analysis}`, 240),
      timestamp: now,
    }],
  });

  printJson({ ok: true, runId, status: nextStatus, review: reviewRecord, memoryDbAudit: audit });
}

async function cmdCommit(flags, multi) {
  const repoRoot = path.resolve(String(flags.cwd || process.cwd()));
  const runId = assertValidRunId(String(flags['run-id'] || ''));
  const { runDir, runFile, run } = loadRun(runId, repoRoot);

  const message = String(flags.message || '').trim();
  if (!message) throw new Error('--message is required');
  const files = splitList(multi.files);
  const doPush = Boolean(flags.push);
  const remote = String(flags.remote || 'origin');
  const branch = String(flags.branch || run.branch || '');
  const verifyCmd = flags.verify ? String(flags.verify) : '';

  const gate = evaluateCommitGate(run, { cwd: run.cwd, files });
  const now = new Date().toISOString();

  if (!gate.ok) {
    run.gitGate = { ...run.gitGate, state: 'blocked', lastBlockReasons: gate.reasons };
    saveRun(runFile, run);
    appendEvent(runDir, {
      type: 'git_gate_blocked',
      actor: 'dual-loop-runner',
      round: run.currentRound,
      summary: `Git 提交门禁拦截: ${gate.reasons.join('; ')}`,
      data: { reasons: gate.reasons, files },
    });
    writeAuditBatch({
      auditLogs: [{
        log_id: `${runId}_git_block_${randomUUID().slice(0, 8)}`,
        event_type: 'dual_loop_git_gate_blocked',
        agent_id: HELIUM_AGENT_ID,
        input_summary: truncateText(JSON.stringify({ runId, files, doPush }), 1000),
        output_summary: truncateText(JSON.stringify({ reasons: gate.reasons }), 1000),
        version: LOOP_VERSION,
        operator: 'dual-loop-runner',
        timestamp: now,
      }],
    });
    printJson({ ok: false, blocked: true, reasons: gate.reasons });
    process.exitCode = 1;
    return;
  }

  let verifyResult = null;
  if (verifyCmd) {
    const res = spawnSync(verifyCmd, { cwd: run.cwd, shell: true, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    verifyResult = {
      command: verifyCmd,
      exitCode: res.status ?? -1,
      stdout: truncateText(res.stdout || '', 1500),
      stderr: truncateText(res.stderr || '', 1500),
    };
    if (verifyResult.exitCode !== 0) {
      run.gitGate = { ...run.gitGate, state: 'blocked', lastBlockReasons: [`VERIFY_COMMAND_FAILED:${verifyResult.exitCode}`] };
      saveRun(runFile, run);
      appendEvent(runDir, {
        type: 'git_gate_blocked',
        actor: 'dual-loop-runner',
        round: run.currentRound,
        summary: `提交前校验命令失败 (exit=${verifyResult.exitCode})`,
        data: verifyResult,
      });
      printJson({ ok: false, blocked: true, reasons: [`VERIFY_COMMAND_FAILED:${verifyResult.exitCode}`], verifyResult });
      process.exitCode = 1;
      return;
    }
  }

  // Enforce Governance Gate (gov:check) before git commit unless explicitly human-overridden
  const cardPath = flags.card ? String(flags.card) : '';
  const govCheckArgs = ['ts-node', '--transpile-only', path.join(repoRoot, 'src/scripts/governance-cli.ts'), 'check', '--automation', 'codex-dual-loop-review', '--files', gate.targetFiles.join(','), '--json'];
  if (cardPath) {
    govCheckArgs.push('--card', cardPath);
  } else {
    govCheckArgs.push('--allow-no-card');
  }
  const govRes = spawnSync('npx', govCheckArgs, { cwd: run.cwd, encoding: 'utf8', timeout: 60_000 });
  if (govRes.status !== 0 && !flags['skip-gov-check']) {
    let govReason = `GOVERNANCE_GATE_BLOCKED:${govRes.status}`;
    try {
      const parsedGov = JSON.parse(govRes.stdout || '{}');
      if (parsedGov.verdict) govReason = `GOVERNANCE_GATE_${String(parsedGov.verdict).toUpperCase()}: ${(parsedGov.reasons || []).join('; ')}`;
    } catch {
      // Keep exit code reason
    }
    run.gitGate = { ...run.gitGate, state: 'blocked', lastBlockReasons: [govReason] };
    saveRun(runFile, run);
    appendEvent(runDir, {
      type: 'git_gate_blocked',
      actor: 'dual-loop-runner',
      round: run.currentRound,
      summary: `治理门禁拦截提交: ${govReason}`,
      data: { govReason, files: gate.targetFiles },
    });
    printJson({ ok: false, blocked: true, reasons: [govReason] });
    process.exitCode = 1;
    return;
  }

  execFileSync('git', ['add', '--', ...gate.targetFiles], { cwd: run.cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  execFileSync('git', ['commit', '-m', message], { cwd: run.cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  const commitSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: run.cwd, encoding: 'utf8' }).trim();

  const prevStatus = run.status;
  run.status = 'committed';
  run.gitGate = {
    ...run.gitGate,
    state: 'committed',
    committedSha: commitSha,
    committedAt: now,
    lastBlockReasons: [],
  };
  saveRun(runFile, run);

  appendEvent(runDir, {
    type: 'git_committed',
    actor: HELIUM_AGENT_ID,
    round: run.currentRound,
    summary: `已通过 Helium 审核并提交: ${commitSha.slice(0, 8)} (${gate.targetFiles.length} 个文件)`,
    data: { commitSha, files: gate.targetFiles, message, verifyResult },
  });

  const auditLogs = [{
    log_id: `${runId}_git_commit_${commitSha.slice(0, 8)}`,
    event_type: 'dual_loop_git_commit',
    agent_id: HELIUM_AGENT_ID,
    input_summary: truncateText(JSON.stringify({ runId, files: gate.targetFiles, message, reviewedFingerprint: run.latestReview.reviewedFingerprint }), 1200),
    output_summary: truncateText(JSON.stringify({ commitSha, verifyExit: verifyResult?.exitCode ?? null }), 1000),
    version: LOOP_VERSION,
    operator: 'dual-loop-runner',
    timestamp: now,
  }];
  const stateTransitions = [{
    id: `st_${randomUUID()}`,
    object_type: 'dual_loop',
    object_id: runId,
    from_status: prevStatus,
    to_status: 'committed',
    triggered_by: HELIUM_AGENT_ID,
    reason: `committed ${commitSha.slice(0, 8)}`,
    timestamp: now,
  }];

  let pushInfo = null;
  if (doPush) {
    const pushBranch = branch || execFileSync('git', ['branch', '--show-current'], { cwd: run.cwd, encoding: 'utf8' }).trim();
    execFileSync('git', ['push', remote, pushBranch], { cwd: run.cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    const pushTs = new Date().toISOString();
    pushInfo = { remote, branch: pushBranch, commitSha, pushedAt: pushTs };
    run.status = 'pushed';
    run.gitGate = { ...run.gitGate, state: 'pushed', pushed: true, pushTarget: `${remote}/${pushBranch}` };
    saveRun(runFile, run);
    appendEvent(runDir, {
      type: 'git_pushed',
      actor: HELIUM_AGENT_ID,
      round: run.currentRound,
      summary: `已推送至 GitHub: ${remote}/${pushBranch} (${commitSha.slice(0, 8)})`,
      data: pushInfo,
    });
    auditLogs.push({
      log_id: `${runId}_git_push_${commitSha.slice(0, 8)}`,
      event_type: 'dual_loop_git_push',
      agent_id: HELIUM_AGENT_ID,
      input_summary: truncateText(JSON.stringify({ runId, commitSha, remote, branch: pushBranch }), 1000),
      output_summary: truncateText(JSON.stringify({ ok: true, pushTarget: `${remote}/${pushBranch}` }), 1000),
      version: LOOP_VERSION,
      operator: 'dual-loop-runner',
      timestamp: pushTs,
    });
    stateTransitions.push({
      id: `st_${randomUUID()}`,
      object_type: 'dual_loop',
      object_id: runId,
      from_status: 'committed',
      to_status: 'pushed',
      triggered_by: HELIUM_AGENT_ID,
      reason: `pushed to ${remote}/${pushBranch}`,
      timestamp: pushTs,
    });
  }

  const audit = writeAuditBatch({ auditLogs, stateTransitions });
  printJson({ ok: true, runId, commitSha, files: gate.targetFiles, pushed: Boolean(pushInfo), pushInfo, verifyResult, memoryDbAudit: audit });
}

function cmdResetSession(flags) {
  const repoRoot = path.resolve(String(flags.cwd || process.cwd()));
  const runId = assertValidRunId(String(flags['run-id'] || ''));
  const { runDir, runFile, run } = loadRun(runId, repoRoot);
  const oldSession = run.codexSessionId;
  const reason = String(flags.reason || 'reset context to avoid assumption contamination');
  run.codexSessionId = null;
  saveRun(runFile, run);
  appendEvent(runDir, {
    type: 'session_reset',
    actor: HELIUM_AGENT_ID,
    round: run.currentRound,
    summary: `重置 Codex 会话 (${oldSession || 'none'} -> null): ${reason}`,
    data: { oldSession, reason },
  });
  printJson({ ok: true, runId, oldSession, codexSessionId: null, reason });
}

function cmdStatus(flags) {
  const repoRoot = path.resolve(String(flags.cwd || process.cwd()));
  if (flags['run-id']) {
    const { run } = loadRun(String(flags['run-id']), repoRoot);
    printJson(run);
    return;
  }
  printJson({ runs: listRuns(repoRoot) });
}

function showHelp() {
  process.stdout.write(`Usage: node scripts/dual-loop/cli.mjs <command> [options]

Commands:
  init            Create a new dual-loop run (--goal, [--criteria], [--allowed-path], [--max-rounds], [--sandbox], [--model], [--effort])
  run-round       Execute one Codex GPT round (--run-id, --task|--task-file, [--sandbox], [--new-session], [--timeout-sec])
  review          Record Gemini Helium review verdict (--run-id, --verdict continue|approved|blocked|rejected, --analysis, [--issues], [--next-step], [--evidence], [--files], [--verification-passed])
  commit          Gate-checked git commit & optional push (--run-id, --message, --files, [--verify], [--push], [--remote], [--branch])
  reset-session   Clear codexSessionId so the next round starts a clean Codex context (--run-id, [--reason])
  status          Show all runs or a single run ([--run-id])
`);
}

async function main() {
  const { cmd, flags, multi } = parseArgs(process.argv.slice(2));
  switch (cmd) {
    case 'init': return cmdInit(flags, multi);
    case 'run-round': return cmdRunRound(flags);
    case 'review': return cmdReview(flags, multi);
    case 'commit': return cmdCommit(flags, multi);
    case 'reset-session': return cmdResetSession(flags);
    case 'status': return cmdStatus(flags);
    case 'help':
    case '--help':
    case '-h':
      showHelp();
      return;
    default:
      throw new Error(`Unknown command: ${cmd}`);
  }
}

main().catch((err) => {
  process.stderr.write(`Error: ${err?.message || err}\n`);
  process.exit(1);
});
