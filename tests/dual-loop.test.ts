import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  getDualLoopEvents,
  getDualLoopRoundDetail,
  getDualLoopRun,
  listDualLoopRuns,
} from '../src/services/ops/dual-loop-registry';

// Execute ESM helper assertions in Node 22 directly so Jest works without --experimental-vm-modules
function runEsmHelper<T>(code: string, payload: unknown = {}): T {
  const libUrl = path.join(process.cwd(), 'scripts', 'dual-loop', 'lib.mjs');
  const dbUrl = path.join(process.cwd(), 'scripts', 'dual-loop', 'audit-db.mjs');
  const script = [
    `import * as lib from ${JSON.stringify(libUrl)};`,
    `import * as db from ${JSON.stringify(dbUrl)};`,
    `const input = ${JSON.stringify(payload)};`,
    code,
  ].join('\n');
  const out = execFileSync('node', ['--input-type=module', '-e', script], { encoding: 'utf8' });
  return JSON.parse(out.trim()) as T;
}

describe('dual-loop orchestrator helpers', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'dual-loop-test-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('parses codex JSONL events including incomplete commands on timeout', () => {
    const raw = [
      JSON.stringify({ type: 'thread.started', thread_id: 'thr-123' }),
      JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'checking tests' } }),
      JSON.stringify({ type: 'item.started', item: { id: 'c1', type: 'command_execution', command: "/bin/zsh -lc 'npm test'", status: 'in_progress' } }),
      JSON.stringify({ type: 'item.completed', item: { id: 'c1', type: 'command_execution', command: "/bin/zsh -lc 'npm test'", exit_code: 0, aggregated_output: 'ok\n', status: 'completed' } }),
      JSON.stringify({ type: 'item.started', item: { id: 'c2', type: 'command_execution', command: "/bin/zsh -lc 'sleep 99'", status: 'in_progress' } }),
      JSON.stringify({ type: 'item.completed', item: { id: 'f1', type: 'file_change', status: 'completed', changes: [{ path: 'src/a.ts', kind: 'update' }] } }),
      JSON.stringify({ type: 'item.completed', item: { id: 't1', type: 'mcp_tool_call', name: 'lookup', server: 'docs', status: 'completed', result: { ok: true } } }),
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 20 } }),
    ].join('\n');

    const parsed = runEsmHelper<Record<string, any>>(
      'console.log(JSON.stringify(lib.parseCodexJsonl(input.raw)));',
      { raw },
    );
    expect(parsed.sessionId).toBe('thr-123');
    expect(parsed.commands).toHaveLength(2);
    expect(parsed.commands[0]).toMatchObject({ exitCode: 0, status: 'completed' });
    expect(parsed.commands[1]).toMatchObject({ status: 'incomplete' });
    expect(parsed.fileChanges).toHaveLength(1);
    expect(parsed.toolCalls).toHaveLength(1);
    expect(parsed.messages[0].text).toBe('checking tests');
    expect(parsed.usage).toEqual({ input_tokens: 100, output_tokens: 20 });
  });

  it('detects git policy violations and ignores benign read-only git commands', () => {
    const res = runEsmHelper<Record<string, any>>(`
      const before = { head: 'aaa11111', branch: 'feat/x', remoteHead: 'rrr11111' };
      console.log(JSON.stringify({
        benign: lib.isForbiddenGitCommand("/bin/zsh -lc 'git status && git diff --stat'"),
        commitCmd: lib.isForbiddenGitCommand("/bin/zsh -lc 'git commit -m \\"oops\\"'"),
        pushCmd: lib.isForbiddenGitCommand("/bin/zsh -lc 'git push origin main'"),
        clean: lib.detectPolicyViolation({ before, after: { ...before }, commands: [{ command: "/bin/zsh -lc 'git status'" }], structuredResult: { did_commit_or_push: false } }),
        headChanged: lib.detectPolicyViolation({ before, after: { head: 'bbb22222', branch: 'feat/x', remoteHead: 'rrr11111' }, commands: [], structuredResult: { did_commit_or_push: false } }),
        pushed: lib.detectPolicyViolation({ before, after: { head: 'aaa11111', branch: 'feat/x', remoteHead: 'sss22222' }, commands: [], structuredResult: { did_commit_or_push: false } }),
      }));
    `);
    expect(res.benign).toBe(false);
    expect(res.commitCmd).toBe(true);
    expect(res.pushCmd).toBe(true);
    expect(res.clean.violated).toBe(false);
    expect(res.headChanged.violated).toBe(true);
    expect(res.headChanged.violations[0]).toContain('HEAD_CHANGED');
    expect(res.pushed.violated).toBe(true);
    expect(res.pushed.violations[0]).toContain('REMOTE_HEAD_CHANGED');
  });

  it('enforces the commit gate on approval status, reviewer, verification, files, and SHA-256 fingerprint', async () => {
    const targetFile = path.join(tmpDir, 'a.ts');
    await writeFile(targetFile, 'export const v = 1;\n', 'utf8');
    const checks = runEsmHelper<Record<string, any>>(`
      const fp = lib.computeFilesFingerprint(input.tmpDir, ['a.ts']);
      const baseRun = {
        status: 'approved',
        latestReview: {
          reviewer: 'gemini-helium',
          verdict: 'approved',
          verificationPassed: true,
          approvedFiles: ['a.ts'],
          reviewedFingerprint: fp,
        },
      };
      console.log(JSON.stringify({
        ok: lib.evaluateCommitGate(baseRun, { cwd: input.tmpDir, files: ['a.ts'] }).ok,
        unapproved: lib.evaluateCommitGate({ ...baseRun, status: 'awaiting_review' }, { cwd: input.tmpDir, files: ['a.ts'] }).ok,
        violated: lib.evaluateCommitGate({ ...baseRun, status: 'policy_violation' }, { cwd: input.tmpDir, files: ['a.ts'] }).ok,
        badReviewer: lib.evaluateCommitGate({ ...baseRun, latestReview: { ...baseRun.latestReview, reviewer: 'codex-gpt-6.3-astra' } }, { cwd: input.tmpDir, files: ['a.ts'] }).ok,
        noVerify: lib.evaluateCommitGate({ ...baseRun, latestReview: { ...baseRun.latestReview, verificationPassed: false } }, { cwd: input.tmpDir, files: ['a.ts'] }).ok,
        extraFile: lib.evaluateCommitGate(baseRun, { cwd: input.tmpDir, files: ['a.ts', 'b.ts'] }).ok,
        baseRun,
      }));
    `, { tmpDir });

    expect(checks.ok).toBe(true);
    expect(checks.unapproved).toBe(false);
    expect(checks.violated).toBe(false);
    expect(checks.badReviewer).toBe(false);
    expect(checks.noVerify).toBe(false);
    expect(checks.extraFile).toBe(false);

    // Tamper file after approval
    await writeFile(targetFile, 'export const v = 2;\n', 'utf8');
    const tampered = runEsmHelper<{ ok: boolean; reasons: string[] }>(
      'console.log(JSON.stringify(lib.evaluateCommitGate(input.baseRun, { cwd: input.tmpDir, files: ["a.ts"] })));',
      { tmpDir, baseRun: checks.baseRun },
    );
    expect(tampered.ok).toBe(false);
    expect(tampered.reasons.join(' ')).toContain('FINGERPRINT_CHANGED_AFTER_APPROVAL');
  });

  it('writes round audit records into MarketPlayer SQLite memory-store schema', () => {
    const sqliteFile = path.join(tmpDir, 'memory-store.db');
    const out = runEsmHelper<{ res: { ok: boolean }; counts: Record<string, number> }>(`
      const batch = lib.buildAuditRecordsForRound({
        run: { runId: 'test-run-1', goal: 'verify audit', model: 'gpt-6.3-astra', sandboxMode: 'read-only', codexSessionId: 'thr-1' },
        round: 1,
        taskSummary: 'run echo',
        parsed: {
          sessionId: 'thr-1',
          commands: [{ command: 'echo ok', exitCode: 0, status: 'completed', outputSnippet: 'ok' }],
          fileChanges: [],
          errors: [],
        },
        policy: { violated: false, violations: [] },
        before: { head: 'abc' },
        after: { head: 'abc' },
        roundStatus: 'awaiting_review',
        exitCode: 0,
        now: '2026-12-28T00:00:00.000Z',
      });
      const res = db.writeAuditBatch({ dbPath: input.sqliteFile, ...batch });
      const counts = db.readAuditCounts(input.sqliteFile);
      console.log(JSON.stringify({ res, counts }));
    `, { sqliteFile });
    expect(out.res.ok).toBe(true);
    expect(out.counts).toEqual({ audit_log: 2, agent_logs: 1, state_transitions: 1 });
  });
});

describe('dual-loop registry service', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'dl-registry-'));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('lists runs, filters events, loads round details, and rejects path traversal', async () => {
    const runDir = path.join(root, 'demo-run-20261228-000000');
    const roundDir = path.join(runDir, 'rounds', 'round-01');
    await mkdir(roundDir, { recursive: true });
    await writeFile(path.join(runDir, 'run.json'), JSON.stringify({
      schemaVersion: 1,
      runId: 'demo-run-20261228-000000',
      goal: 'check dual loop',
      acceptanceCriteria: ['c1'],
      allowedPaths: ['src/'],
      cwd: '/repo',
      model: 'gpt-6.3-astra',
      reasoningEffort: 'xhigh',
      sandboxMode: 'workspace-write',
      maxRounds: 3,
      currentRound: 1,
      status: 'awaiting_review',
      codexSessionId: 'thr-9',
      initialGitHead: 'abc',
      branch: 'feat/test',
      createdAt: '2026-12-28T00:00:00.000Z',
      updatedAt: '2026-12-28T00:01:00.000Z',
      rounds: [{
        round: 1, roundLabel: 'round-01', status: 'awaiting_review',
        startedAt: '2026-12-28T00:00:00.000Z', finishedAt: '2026-12-28T00:01:00.000Z',
        durationMs: 1200, exitCode: 0, timedOut: false, sandboxMode: 'workspace-write',
        useNewSession: true, sessionId: 'thr-9', gitHeadBefore: 'abc', gitHeadAfter: 'abc',
        changedFiles: ['src/a.ts'], commandCount: 1, failedCommandCount: 0,
        fileChangeCount: 1, toolCallCount: 0, errorCount: 0, usage: null,
        policyViolation: { violated: false, violations: [], suspiciousCommands: [] },
        structuredResult: { status: 'done' }, review: null,
      }],
      latestReview: null,
      gitGate: { state: 'locked', approvedAt: null, committedSha: null, pushed: false, pushTarget: null, lastBlockReasons: [] },
      totals: { commands: 1, failedCommands: 0, fileChanges: 1, toolCalls: 0, errors: 0, durationMs: 1200, inputTokens: 10, outputTokens: 5 },
    }), 'utf8');
    await writeFile(path.join(runDir, 'events.ndjson'), [
      JSON.stringify({ id: 'e1', timestamp: '2026-12-28T00:00:01Z', type: 'codex_command', actor: 'codex-gpt-6.3-astra', round: 1, summary: 'npm test' }),
      JSON.stringify({ id: 'e2', timestamp: '2026-12-28T00:01:01Z', type: 'helium_review', actor: 'gemini-helium', round: 1, summary: 'approved' }),
    ].join('\n') + '\n', 'utf8');
    await writeFile(path.join(roundDir, 'task.md'), '# Task 1\n', 'utf8');
    await writeFile(path.join(roundDir, 'result.json'), JSON.stringify({ status: 'done' }), 'utf8');
    await writeFile(path.join(roundDir, 'diff.patch'), 'diff --git a/src/a.ts b/src/a.ts\n', 'utf8');

    const runs = await listDualLoopRuns(root);
    expect(runs).toHaveLength(1);
    expect(runs[0].runId).toBe('demo-run-20261228-000000');

    const run = await getDualLoopRun('demo-run-20261228-000000', root);
    expect(run?.goal).toBe('check dual loop');

    const filtered = await getDualLoopEvents('demo-run-20261228-000000', { type: 'codex_command', round: 1 }, root);
    expect(filtered.total).toBe(1);
    expect(filtered.events[0].summary).toBe('npm test');

    const detail = await getDualLoopRoundDetail('demo-run-20261228-000000', 1, root);
    expect(detail?.task).toContain('Task 1');
    expect(detail?.result).toEqual({ status: 'done' });
    expect(detail?.diff).toContain('diff --git');

    await expect(getDualLoopRun('../etc', root)).rejects.toThrow(RangeError);
    await expect(getDualLoopEvents('../../x', {}, root)).rejects.toThrow(RangeError);
    await expect(getDualLoopRoundDetail('demo-run-20261228-000000', 0, root)).rejects.toThrow(RangeError);
  });
});
