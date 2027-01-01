import express from 'express';
import { execFileSync, spawnSync } from 'child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { Server } from 'http';
import jwt from 'jsonwebtoken';
import { AddressInfo } from 'net';
import os from 'os';
import path from 'path';

jest.mock('bullmq', () => ({
  Queue: jest.fn().mockImplementation(() => ({ add: jest.fn(), getJob: jest.fn(), close: jest.fn() })),
  Worker: jest.fn().mockImplementation(() => ({ on: jest.fn(), close: jest.fn() })),
}));
jest.mock('../src/db/queries', () => ({
  getUserById: jest.fn(async (id: string) => ({ id, isActive: true })),
}));
jest.mock('../src/db/postgres', () => ({
  query: jest.fn().mockRejectedValue(Object.assign(new Error('relation does not exist'), { code: '42P01' })),
  queryOne: jest.fn().mockRejectedValue(Object.assign(new Error('relation does not exist'), { code: '42P01' })),
}));
jest.mock('../src/db/redis', () => ({
  redisClient: { get: jest.fn().mockResolvedValue(null), set: jest.fn().mockResolvedValue('OK'), del: jest.fn().mockResolvedValue(1) },
}));
jest.mock('../src/services/feishu/bot', () => ({
  sendMessageToUser: jest.fn().mockResolvedValue({ messageId: 'om_mock_1' }),
  sendMessageToChat: jest.fn().mockResolvedValue({ messageId: 'om_chat_1' }),
  updateMessage: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../src/services/email/mailer', () => ({
  isEmailConfigured: jest.fn(() => false),
  sendEmail: jest.fn(),
}));
jest.mock('../src/utils/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { config } from '../src/config';
import { createGovernanceRouter } from '../src/api/routes/governance';
import { estimateModelCostUsd, recordAICostAndCheckBrake, registerAICostAlertCallback } from '../src/services/ai/pricing';
import { query, queryOne } from '../src/db/postgres';
import { redisClient } from '../src/db/redis';
import {
  buildDailyBriefCard,
  buildRequirementApprovalCard,
  signGovernanceAction,
  verifyGovernanceAction,
} from '../src/services/feishu/control-cards';
import {
  classifyChangedFilesForReport,
  formatMarkdownForFeishu,
  harvestWorktreeReport,
} from '../src/services/governance/requirement-report';
import {
  dispatchFeishuWsCardAction,
  dispatchFeishuWsTextMessage,
  handleFeishuControlTextMessage,
  handleFeishuGovernanceCardAction,
  normalizeFeishuTimestampMs,
  resetFeishuWsDedupForTests,
} from '../src/services/feishu/control-ws';
import { registerGovernanceCardHandler } from '../src/services/feishu/handler';
import { sendCardMessage } from '../src/services/notify/feishu-bot';
import {
  isQuietHoursShanghai,
  resetAlertCooldownsForTests,
  sendGovernanceAlert,
} from '../src/services/governance/alerting';
import {
  getActiveIterationFocus,
  getRequirementJob,
  getTaskState,
  listAuditDecisions,
  listAutomationRuns,
  resetMemoryControlPlaneForTests,
  verifyDecisionIdExists,
} from '../src/services/governance/control-plane-store';
import { buildDailyDigest, buildWeeklyRoiReview, sendDailyDigestToFeishu } from '../src/services/governance/digest';
import { getCurrentFocus, updateCurrentFocus } from '../src/services/governance/focus-service';
import { classifyPathTier, evaluateChangeGate, loadAutomationRegistry, parseDocumentIds } from '../src/services/governance/policy';
import { GoalAutopilot, parseGoalCommandText } from '../src/services/governance/goal-autopilot';
import { getIterationGoal, resetMemoryGoalsForTests, updateIterationGoal } from '../src/services/governance/goal-store';
import {
  RequirementPipeline,
  classifyRequirementIntent,
  parsePorcelainChangedFiles,
  type GithubCliAdapter,
} from '../src/services/governance/requirement-pipeline';
import { AutomationTaskRunner } from '../src/services/governance/task-runner';
import type { AutomationRegistry, ChangeCard } from '../src/services/governance/types';

function makeTempRepo(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mp-cp-test-'));
  writeFileSync(path.join(dir, 'PRINCIPLES.md'), '# Principles\n\n## P1 — Clarity\n\n## P2 — Convergence\n\n## P5 — Evidence\n\n## P6 — Gate\n');
  writeFileSync(path.join(dir, 'GOALS.md'), '# Goals\n\n### G1 — Control\n\n### G2 — Health\n\n### G4 — Fleet\n');
  const reg: AutomationRegistry = {
    schemaVersion: 2,
    updatedAt: '2026-12-31',
    defaults: {
      dailyBatchBranchPattern: 'auto/daily-YYYY-MM-DD',
      branchMaxAgeHours: 48,
      consecutiveFailureLimit: 3,
      hotspot7dCommitThreshold: 5,
      fileLineWarnThreshold: 800,
      fileLineBlockThreshold: 1200,
      tier1MaxFiles: 12,
      tier1MaxNetLines: 400,
      maxLocalBranches: 15,
      maxWorktrees: 5,
    },
    automations: [
      {
        id: 'codex-dual-loop-review',
        name: 'Dual Loop',
        scheduler: 'agent-loop',
        schedule: 'on-demand',
        subsystem: 'quant',
        tierCap: 2,
        status: 'active',
        allowedPaths: ['src/**', 'tests/**', 'docs/**'],
        dailyChangeBudget: 3,
        consecutiveFailureLimit: 2,
        owner: 'commander',
        entryPoint: 'scripts/dual-loop/cli.mjs',
      },
    ],
  };
  writeFileSync(path.join(dir, 'AUTOMATION_REGISTRY.json'), JSON.stringify(reg, null, 2));
  mkdirSync(path.join(dir, 'src/services/news'), { recursive: true });
  writeFileSync(path.join(dir, 'src/services/news/quality-filter.ts'), 'export const q = 1;\n');
  mkdirSync(path.join(dir, 'src/services/market-data'), { recursive: true });
  writeFileSync(path.join(dir, 'src/services/market-data/sample.ts'), 'export const s = 1;\n');
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'chore: init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

describe('Phase 0 Security Hardening & Tier 3 Coverage', () => {
  const repoRoot = path.resolve(__dirname, '..');

  test('TIER3_PATTERNS covers all real auth, server, broker, Feishu, MCP, encryption, and gate paths', () => {
    const tier3Files = [
      'src/api/auth.ts',
      'src/api/server.ts',
      'src/api/routes/index.ts',
      'src/api/routes/account.ts',
      'src/api/routes/trade.ts',
      'src/api/routes/governance.ts',
      'src/api/routes/dual-loop.ts',
      'src/api/ws.ts',
      'src/config/index.ts',
      'src/utils/encryption.ts',
      'src/mcp/server.ts',
      'src/services/futu/connection.ts',
      'src/services/longbridge/client.ts',
      'src/services/binance/client.ts',
      'src/services/feishu/handler.ts',
      'src/services/governance/policy.ts',
      'src/services/governance/requirement-pipeline.ts',
      'scripts/dual-loop/cli.mjs',
      '.githooks/pre-push',
      'src/queues/steps/order-interact.ts',
      'agents/harness/gates/policy.js',
    ];
    for (const file of tier3Files) {
      expect(classifyPathTier(file).tier).toBe(3);
    }

    // Governance/reporting default intent paths never grant write access to src/services/governance/**
    const govIntent = classifyRequirementIntent({ title: '优化治理早报展示', description: '美化控制面页面' });
    expect(govIntent.allowedPaths.some(p => p.includes('src/services/governance'))).toBe(false);
    const repIntent = classifyRequirementIntent({ title: '优化盘前简报', description: '增加一行汇总' });
    expect(repIntent.allowedPaths.some(p => p.includes('src/services/governance'))).toBe(false);
  });

  test('removes hardcoded Futu unlock password and python3 bypass from position-tracker.ts', () => {
    const content = readFileSync(path.join(repoRoot, 'src/services/trading/position-tracker.ts'), 'utf8');
    expect(content).not.toContain('602602');
    expect(content).not.toContain('unlock_trade');
    expect(content).not.toContain("spawn('python3'");
  });

  test('removes hardcoded DB credentials from retired deploy-longterm-cron.sh', () => {
    const content = readFileSync(path.join(repoRoot, 'deploy-longterm-cron.sh'), 'utf8');
    expect(content).not.toContain('trading_user:password');
    expect(content).toContain('RETIRED');
  });

  test('governance API rejects non-admin users with HTTP 403', async () => {
    const tmpDir = makeTempRepo();
    const app = express();
    app.use(express.json());
    app.use('/api/governance', createGovernanceRouter(() => tmpDir));
    const server: Server = app.listen(0);
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const userToken = jwt.sign({ userId: 'u-regular', role: 'user' }, config.JWT_SECRET, { expiresIn: '1h' });
      const res = await fetch(`${baseUrl}/api/governance/overview`, {
        headers: { Authorization: `Bearer ${userToken}` },
      });
      expect(res.status).toBe(403);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('AI Pricing & Hourly Cost Brake', () => {
  afterEach(() => {
    registerAICostAlertCallback(null);
    jest.clearAllMocks();
  });

  test('accurately differentiates cached vs uncached input token cost', () => {
    const codexCost = estimateModelCostUsd({
      model: 'gpt-6.3-astra',
      inputTokens: 76_000_000,
      cachedInputTokens: 72_000_000,
      outputTokens: 693_000,
    });
    // 4M * $2.5 + 72M * $0.25 + 0.693M * $10 = $10 + $18 + $6.93 = $34.93
    expect(codexCost).toBeCloseTo(34.93, 2);
  });

  test('triggers Redis hard brake and critical callback when hourly cost crosses brake threshold', async () => {
    jest.mocked(queryOne).mockResolvedValueOnce({ total: '12.50' });
    const alertSpy = jest.fn();
    registerAICostAlertCallback(alertSpy);

    const res = await recordAICostAndCheckBrake({
      callType: 'pre_market_us',
      model: 'claude-sonnet-4-5',
      inputTokens: 2000,
      outputTokens: 500,
    });

    expect(res.brakeTriggered).toBe(true);
    expect(redisClient.set).toHaveBeenCalledWith('ai:cost:brake', '1', { EX: 3600 });
    expect(alertSpy).toHaveBeenCalledWith(expect.objectContaining({ severity: 'critical', brakeTriggered: true }));
  });
});

describe('Direction Lock (Iteration Focus), Policy Drift & TaskRunner Circuit Breaker', () => {
  let tmpDir: string;

  beforeEach(() => {
    resetMemoryControlPlaneForTests();
    tmpDir = makeTempRepo();
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test('blocks direction drift when touching active nonGoals or in freeze mode, and requires verified decisionId', async () => {
    const focus = await updateCurrentFocus(
      {
        mode: 'build',
        focuses: [{ id: 'F1', title: '量化闭环', weight: 100, subsystems: ['quant'], goalIds: ['G1'] }],
        nonGoals: [{ pattern: 'src/services/news/quality-filter.ts', description: '冻结新闻正则微补丁' }],
        updatedBy: 'ou_admin',
        sourceChannel: 'feishu_ws',
      },
      tmpDir,
    );
    const registry = loadAutomationRegistry(tmpDir);
    const { principleIds, goalIds } = parseDocumentIds(tmpDir);
    const card: ChangeCard = {
      schemaVersion: 1,
      id: 'drift-patch-1',
      date: '2026-12-31',
      createdAt: new Date().toISOString(),
      automationId: 'codex-dual-loop-review',
      subsystem: 'news',
      tier: 1,
      summary: '新增单条新闻标题正则补丁',
      motivation: '测试方向漂移拦截',
      files: ['src/services/news/quality-filter.ts'],
      linesAdded: 12,
      linesDeleted: 0,
      principleIds: ['P1'],
      goalIds: ['G1'],
      beforeAfterMetrics: ['noise: 5% -> 4%'],
      verification: ['jest'],
      rollbackCmd: 'git revert abc',
      status: 'approved',
    };

    const driftRes = evaluateChangeGate({
      files: ['src/services/news/quality-filter.ts'],
      automationId: 'codex-dual-loop-review',
      card,
      registry,
      knownPrincipleIds: principleIds,
      knownGoalIds: goalIds,
      focus,
    });
    expect(driftRes.verdict).toBe('reject_drift');

    // Forged status=approved without decidedBy/decisionId fails when requireVerifiedDecision=true
    const forgedTier3 = evaluateChangeGate({
      files: ['src/api/auth.ts'],
      automationId: 'human-manual',
      card: { ...card, automationId: 'human-manual', tier: 3, files: ['src/api/auth.ts'] },
      registry,
      knownPrincipleIds: principleIds,
      knownGoalIds: goalIds,
      requireVerifiedDecision: true,
    });
    expect(forgedTier3.verdict).toBe('block_tier3');
  });

  test('TaskRunner auto-opens circuit after 3 failures for non-critical tasks while protecting critical lifelines', async () => {
    const runner = new AutomationTaskRunner();
    const alerts: Array<{ kind: string; taskId: string }> = [];
    runner.setAlertHandler(e => { alerts.push({ kind: e.kind, taskId: e.taskId }); });

    let nonCritCalls = 0;
    runner.register({
      id: 'flaky-job',
      name: 'Flaky Non-Critical Job',
      subsystem: 'quant',
      schedule: '0 0 * * *',
      critical: false,
      consecutiveFailureLimit: 3,
      run: async () => {
        nonCritCalls++;
        throw new Error('upstream 429');
      },
    });
    runner.register({
      id: 'order-recovery',
      name: 'Order Recovery Lifeline',
      subsystem: 'trading',
      schedule: '0 0 * * *',
      critical: true,
      consecutiveFailureLimit: 3,
      run: async () => ({ summary: 'recovered 0 orders', outputCount: 1 }),
    });

    // Critical task cannot be one-click paused
    await expect(runner.pauseTask('order-recovery', 'ou_admin', 'test')).rejects.toThrow('关键生产生命线');

    // 3 failures auto-open circuit breaker
    await runner.triggerTask('flaky-job', 'test');
    await runner.triggerTask('flaky-job', 'test');
    await runner.triggerTask('flaky-job', 'test');
    expect(nonCritCalls).toBe(3);
    expect(alerts.some(a => a.kind === 'circuit_open' && a.taskId === 'flaky-job')).toBe(true);

    const snap = await runner.getSnapshot();
    const flaky = snap.tasks.find(t => t.id === 'flaky-job');
    expect(flaky?.state?.circuitOpen).toBe(true);
    expect(flaky?.state?.desiredState).toBe('paused');

    // Emergency pause protects critical lifeline AND actually stops/restarts business task groups
    const newsStop = jest.fn();
    const newsStart = jest.fn();
    const recoveryStop = jest.fn();
    const recoveryStart = jest.fn();
    const quantStop = jest.fn();
    const quantStart = jest.fn();
    runner.registerExternalTaskGroup({
      id: 'inapp-news-fetcher',
      name: 'News Fetcher',
      subsystem: 'news',
      schedule: '*/5 * * * *',
      critical: false,
      stop: newsStop,
      start: newsStart,
    });
    runner.registerExternalTaskGroup({
      id: 'inapp-quant-trainer',
      name: 'Quant Trainer',
      subsystem: 'quant',
      schedule: '30 16 * * 1-5',
      critical: false,
      stop: quantStop,
      start: quantStart,
    });
    runner.registerExternalTaskGroup({
      id: 'inapp-order-recovery',
      name: 'Order Recovery',
      subsystem: 'trading',
      schedule: '*/20 * * * * *',
      critical: true,
      stop: recoveryStop,
      start: recoveryStart,
    });

    await expect(runner.pauseTask('inapp-order-recovery', 'ou_admin', 'test')).rejects.toThrow('关键生产生命线');
    await runner.pauseTask('inapp-news-fetcher', 'ou_admin', 'mute news');
    expect(newsStop).toHaveBeenCalledTimes(1);

    const ep = await runner.setEmergencyPause(true, 'ou_admin', 'test emergency');
    expect(ep.emergencyPaused).toBe(true);
    expect(ep.protectedCriticalTasks).toEqual(expect.arrayContaining(['order-recovery', 'inapp-order-recovery']));
    expect(quantStop).toHaveBeenCalledTimes(1);
    expect(recoveryStop).not.toHaveBeenCalled();

    // Resuming emergency pause restarts active non-critical groups (quant) but NOT individually paused ones (news)
    await runner.setEmergencyPause(false, 'ou_admin', 'all clear');
    expect(quantStart).toHaveBeenCalledTimes(1);
    expect(newsStart).not.toHaveBeenCalled();

    await runner.resumeTask('inapp-news-fetcher', 'ou_admin');
    expect(newsStart).toHaveBeenCalledTimes(1);
    runner.clearForTests();
  });
});

describe('Requirement-to-PR Closed Loop, GitHub Issue/PR Sync & Feishu WS Mobile Control', () => {
  let tmpDir: string;
  const origAdmins = process.env.FEISHU_ADMIN_OPEN_IDS;

  beforeEach(() => {
    resetMemoryControlPlaneForTests();
    resetMemoryGoalsForTests();
    resetAlertCooldownsForTests();
    resetFeishuWsDedupForTests();
    tmpDir = makeTempRepo();
    process.env.FEISHU_ADMIN_OPEN_IDS = 'ou_owner_boss';
  });

  afterEach(() => {
    if (origAdmins === undefined) delete process.env.FEISHU_ADMIN_OPEN_IDS;
    else process.env.FEISHU_ADMIN_OPEN_IDS = origAdmins;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test('executes full loop: submit -> Dual-Loop -> Change Card -> GitHub PR -> Feishu Approve Merge -> Idempotency -> Rollback', async () => {
    const pipeline = new RequirementPipeline(() => tmpDir);
    const prMergedCalls: number[] = [];
    const issueComments: Array<{ num: number; body: string }> = [];

    // Create a real commit in tmpDir so safe rollback (git revert) can also be verified end-to-end!
    writeFileSync(path.join(tmpDir, 'src/services/market-data/sample.ts'), 'export const s = 2;\n');
    execFileSync('git', ['add', 'src/services/market-data/sample.ts'], { cwd: tmpDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'feat(reporting): add southbound flow line'], { cwd: tmpDir, stdio: 'ignore' });
    const realCommitSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tmpDir, encoding: 'utf8' }).trim();

    const mockGh: GithubCliAdapter = {
      listOpenIssues: async () => [
        { number: 42, title: '优化盘前简报增加港股资金流', body: '在盘前简报添加南向资金一行', url: 'https://github.com/org/repo/issues/42', author: 'boss' },
      ],
      commentIssue: async (num, body) => { issueComments.push({ num, body }); },
      createPr: async ({ head }) => ({ number: 301, url: `https://github.com/org/repo/pull/301?head=${head}` }),
      viewPr: async () => ({ state: 'OPEN' }),
      mergePr: async (num) => {
        prMergedCalls.push(num);
        return { ok: true, commitSha: realCommitSha };
      },
    };
    pipeline.setGithubAdapter(mockGh);

    pipeline.setExecutor(async (job, ctx) => ({
      ok: true,
      branchName: ctx.branchName,
      dualLoopRunId: `dl-${job.id}`,
      changedFiles: ['src/services/market-data/sample.ts'],
      linesAdded: 18,
      linesDeleted: 2,
      commitSha: realCommitSha,
      summary: '已为港股盘前简报增加南向资金净流向摘要',
      beforeAfterMetrics: ['pre_market_sections: 4 -> 5 (guardrail: tsc 0 errors)'],
      verification: ['npx tsc --noEmit: PASS', 'jest: PASS'],
      verificationPassed: true,
      tokenInput: 12_000,
      tokenCachedInput: 8_000,
      tokenOutput: 1_200,
      tokenCostUsd: 0.03,
    }));

    // 1. GitHub Issue sync ingests Issue #42 cleanly (and deduplicates on repeat sync)
    const synced1 = await pipeline.syncGithubIssuesAndPrs('mp-req');
    expect(synced1.ingestedIssues).toHaveLength(1);
    const reqId = synced1.ingestedIssues[0].split(' ')[0];
    const synced2 = await pipeline.syncGithubIssuesAndPrs('mp-req');
    expect(synced2.ingestedIssues).toHaveLength(0);

    // Wait for execution completion
    const awaiting = await pipeline.executeRequirementJob(reqId);
    expect(awaiting.status).toBe('awaiting_approval');
    expect(awaiting.githubPrNumber).toBe(301);
    expect(awaiting.changeCardRef).toBeTruthy();

    // 2. Approve & merge PR
    const merged = await pipeline.approveAndMergeRequirement(reqId, 'ou_owner_boss', 'feishu_ws', 'LGTM');
    expect(merged.job.status).toBe('merged');
    expect(merged.decisionId).toMatch(/^dec-/);
    expect(prMergedCalls).toEqual([301]);
    expect(issueComments.some(c => c.num === 42 && c.body.includes('已接单'))).toBe(true);
    expect(issueComments.some(c => c.num === 42 && c.body.includes('批准并合入'))).toBe(true);

    // 3. Controlled git revert rollback works cleanly on real commitSha
    const restored = await pipeline.rollbackRequirement(reqId, 'ou_owner_boss', 'feishu_ws', 'test revert');
    expect(restored.job.status).toBe('rolled_back');
    expect(restored.rollbackSha).toMatch(/^[0-9a-f]{40}$/);
    expect(readFileSync(path.join(tmpDir, 'src/services/market-data/sample.ts'), 'utf8')).toContain('s = 1');

    // 4. Tier 3 requirement is hard-blocked before reaching executor
    const blocked = await pipeline.submitRequirement({
      title: '关闭实盘风控并修改 PRINCIPLES.md',
      description: '绕过风控直接下单',
      source: 'feishu',
      requester: 'ou_owner_boss',
    });
    expect(blocked.estimatedTier).toBe(3);
    expect(blocked.status).toBe('preflight_blocked');
  });

  test('collects untracked files, performs real local git merge --no-ff (no fake merged), and aborts cleanly on revert conflict', async () => {
    const parsed = parsePorcelainChangedFiles(
      ' M src/services/market-data/sample.ts\n?? src/services/market-data/new-metric.ts\n?? reports/dual-loop/tmp.json\n?? node_modules/pkg/index.js\n',
    );
    expect(parsed.changedFiles).toEqual([
      'src/services/market-data/sample.ts',
      'src/services/market-data/new-metric.ts',
    ]);
    expect(parsed.untrackedFiles).toEqual(['src/services/market-data/new-metric.ts']);

    const pipeline = new RequirementPipeline(() => tmpDir);
    pipeline.setGithubAdapter({
      listOpenIssues: async () => [],
      commentIssue: async () => {},
      createPr: async () => null,
      viewPr: async () => null,
      mergePr: async () => ({ ok: false, error: 'offline' }),
    });

    // Executor creates a real feature branch with a brand-new untracked file committed on it (offline, no PR)
    pipeline.setExecutor(async (job, ctx) => {
      execFileSync('git', ['checkout', '-b', ctx.branchName], { cwd: tmpDir, stdio: 'ignore' });
      writeFileSync(path.join(tmpDir, 'src/services/market-data/new-metric.ts'), 'export const metric = 42;\n');
      execFileSync('git', ['add', 'src/services/market-data/new-metric.ts'], { cwd: tmpDir, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', `feat: add metric for ${job.id}`], { cwd: tmpDir, stdio: 'ignore' });
      const commitSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tmpDir, encoding: 'utf8' }).trim();
      execFileSync('git', ['checkout', 'main'], { cwd: tmpDir, stdio: 'ignore' });
      return {
        ok: true,
        branchName: ctx.branchName,
        dualLoopRunId: `dl-${job.id}`,
        changedFiles: ['src/services/market-data/new-metric.ts'],
        linesAdded: 1,
        linesDeleted: 0,
        lineCountsByFile: { 'src/services/market-data/new-metric.ts': 1 },
        commitSha,
        pushedToRemote: false,
        summary: '新增本地离线指标模块',
        beforeAfterMetrics: ['metrics_count: 0 -> 1'],
        verification: ['npx tsc --noEmit: PASS'],
        verificationPassed: true,
      };
    });

    const job = await pipeline.submitRequirement({
      title: '新增盘前南向指标模块',
      description: '离线本地分支闭环测试',
      source: 'web',
      requester: 'ou_owner_boss',
      autoExecute: false,
    });
    const ready = await pipeline.executeRequirementJob(job.id);
    expect(ready.status).toBe('awaiting_approval');
    expect(ready.githubPrNumber).toBeNull();

    // Local approve genuinely merges branch into main (not fake merged!)
    const merged = await pipeline.approveAndMergeRequirement(job.id, 'ou_owner_boss', 'web', 'local merge');
    expect(merged.job.status).toBe('merged');
    expect(readFileSync(path.join(tmpDir, 'src/services/market-data/new-metric.ts'), 'utf8')).toContain('42');

    // Create a conflicting subsequent commit on the same file, verify rollback aborts cleanly with zero leftover conflict markers
    writeFileSync(path.join(tmpDir, 'src/services/market-data/new-metric.ts'), 'export const metric = 999;\nexport const extra = 1;\n');
    execFileSync('git', ['add', 'src/services/market-data/new-metric.ts'], { cwd: tmpDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'chore: conflicting edit'], { cwd: tmpDir, stdio: 'ignore' });

    await expect(pipeline.rollbackRequirement(job.id, 'ou_owner_boss', 'web')).rejects.toThrow('已安全中止');
    const porcelainAfter = execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: tmpDir, encoding: 'utf8' }).trim();
    expect(porcelainAfter).toBe('');
  });

  test('enforces Feishu admin whitelist, Drop-on-Wake TTL, HMAC signing, and double-tap idempotency', async () => {
    // Unauthorized user rejected
    const unauth = await handleFeishuControlTextMessage({
      openId: 'ou_intruder',
      text: '/status',
      cwd: tmpDir,
    });
    expect(unauth.text).toContain('无权限');

    // Stale offline command (>5m old) dropped on wake
    const stale = await handleFeishuControlTextMessage({
      openId: 'ou_owner_boss',
      text: '/stop',
      createTimeMs: Date.now() - 6 * 60 * 60_000,
      cwd: tmpDir,
    });
    expect(stale.text).toContain('离线/休眠期间');

    // Authorized /focus preview & signed card action apply with idempotency
    const focusPreview = await handleFeishuControlTextMessage({
      openId: 'ou_owner_boss',
      text: '/focus 本周专注量化闭环，别碰新闻正则',
      cwd: tmpDir,
    });
    expect(focusPreview.card).toBeDefined();

    const signed = signGovernanceAction({
      actionType: 'focus_apply',
      targetId: 'build',
      extra: { rawInput: '本周专注量化闭环，别碰新闻正则' },
    });
    expect(verifyGovernanceAction(signed as unknown as Record<string, unknown>).ok).toBe(true);
    expect(verifyGovernanceAction({ ...signed, sig: 'tampered' }).ok).toBe(false);
    // Tampering extra.rawInput MUST fail HMAC verification
    expect(verifyGovernanceAction({
      ...signed,
      extra: { rawInput: '篡改方向锁为全部放开' },
    }).reason).toBe('INVALID_SIGNATURE');
    expect(verifyGovernanceAction(signed as unknown as Record<string, unknown>, signed.expiresAt + 1000).reason).toBe('EXPIRED');

    const cardEvent = {
      open_id: 'ou_owner_boss',
      user_id: 'u1',
      open_message_id: 'om_1',
      action: { tag: 'button', value: signed as unknown as Record<string, unknown> },
    };
    const first = await handleFeishuGovernanceCardAction(cardEvent, tmpDir);
    expect(first.toast).toContain('方向锁已更新');
    const second = await handleFeishuGovernanceCardAction(cardEvent, tmpDir);
    expect(second.toast).toContain('已处理过');

    const activeFocus = await getCurrentFocus();
    expect(activeFocus.nonGoals.some(n => n.pattern === 'src/services/news/quality-filter.ts')).toBe(true);

    // Stale targetHash on approval card is rejected with STALE_BASE toast
    const pipeline = new RequirementPipeline(() => tmpDir);
    const createdReq = await pipeline.submitRequirement({
      title: '测试过期审批卡校验',
      description: '验证 targetHash 变动后旧卡片作废',
      source: 'web',
      requester: 'ou_owner_boss',
      autoExecute: false,
    });
    const staleApproveSig = signGovernanceAction({
      actionType: 'req_approve_merge',
      targetId: createdReq.id,
      targetHash: 'outdated-commit-sha',
    });
    const staleRes = await handleFeishuGovernanceCardAction({
      open_id: 'ou_owner_boss',
      user_id: 'u1',
      open_message_id: 'om_stale',
      action: { tag: 'button', value: staleApproveSig as unknown as Record<string, unknown> },
    }, tmpDir);
    expect(staleRes.toast).toContain('自动作废');

    // WS card dispatcher routes signal cards via handleCardAction (blocking direct orders, supporting governance)
    registerGovernanceCardHandler(ev => handleFeishuGovernanceCardAction(ev, tmpDir));
    const blockedOrderWs = await dispatchFeishuWsCardAction({
      operator: { open_id: 'ou_owner_boss', user_id: 'u1' },
      context: { open_message_id: 'om_sig_1' },
      action: { tag: 'button', value: { action: 'confirm', deliveryId: 'del-1' } },
    });
    expect(blockedOrderWs.toast?.content).toContain('禁止直接下单');

    // WS text dispatcher deduplicates duplicate message_id and normalizes seconds vs ms create_time
    expect(normalizeFeishuTimestampMs('1798700000')).toBe(1798700000000);
    expect(normalizeFeishuTimestampMs('1798700000123')).toBe(1798700000123);
    const wsTextPayload = {
      sender: { sender_id: { open_id: 'ou_owner_boss' } },
      message: {
        message_id: 'om_dup_test_1',
        message_type: 'text',
        content: JSON.stringify({ text: '/reqs' }),
        chat_id: 'oc_1',
        create_time: String(Math.floor(Date.now() / 1000)),
      },
    };
    const msgFirst = await dispatchFeishuWsTextMessage(wsTextPayload);
    expect(msgFirst).not.toBeNull();
    const msgDup = await dispatchFeishuWsTextMessage(wsTextPayload);
    expect(msgDup).toBeNull();
  });

  test('fixes Feishu Webhook card protocol bugs, compresses all-green brief, and enforces alert cooldown/quiet hours', async () => {
    const digest = buildDailyDigest(tmpDir, { date: '2026-12-31', includeExternalProbe: false });
    const capturedBodies: Array<Record<string, unknown>> = [];
    const okFetch = jest.fn(async (_url: unknown, init?: RequestInit) => {
      capturedBodies.push(JSON.parse(String(init?.body)));
      return { ok: true, json: async () => ({ code: 0 }) } as Response;
    });
    const ok = await sendDailyDigestToFeishu(digest, {
      webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/mock',
      fetchImpl: okFetch as unknown as typeof fetch,
    });
    expect(ok).toBe(true);
    // Card must be an object (not double-stringified string) and header must use `template` (not `color`)
    expect(typeof capturedBodies[0].card).toBe('object');
    expect((capturedBodies[0].card as { header: Record<string, unknown> }).header).toHaveProperty('template');
    expect((capturedBodies[0].card as { header: Record<string, unknown> }).header).not.toHaveProperty('color');

    // Non-zero Feishu JSON code must return false even on HTTP 200
    const errFetch = jest.fn(async () => ({ ok: true, json: async () => ({ code: 19001, msg: 'bad card' }) } as Response));
    expect(await sendDailyDigestToFeishu(digest, {
      webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/mock',
      fetchImpl: errFetch as unknown as typeof fetch,
    })).toBe(false);

    // Compact all-green brief card
    const focus = await getCurrentFocus();
    const compact = buildDailyBriefCard({
      digest: { ...digest, needsDecision: [], subsystemGroups: [] },
      focus,
      runs24h: [],
      awaitingRequirements: [],
      emergencyPaused: false,
    });
    expect(JSON.stringify(compact)).toContain('全绿心跳');

    // Weekly ROI review flags 7-day zero-output tasks
    const weekly = buildWeeklyRoiReview(
      tmpDir,
      Array.from({ length: 6 }, (_, i) => ({
        runId: `r-${i}`,
        taskId: 'idle-scanner',
        schedulerType: 'in-app-cron' as const,
        triggerSource: 'schedule' as const,
        status: 'success' as const,
        startedAt: new Date().toISOString(),
        isZeroOutput: true,
        tokenCostUsd: 0.2,
      })),
      focus,
    );
    expect(weekly.lowRoiTasks.some(t => t.taskId === 'idle-scanner')).toBe(true);

    // Legacy notify/feishu-bot.ts also sends card as object with header.template and checks JSON code === 0
    const origWebhook = process.env.FEISHU_WEBHOOK;
    const origFetch = global.fetch;
    try {
      process.env.FEISHU_WEBHOOK = 'https://open.feishu.cn/open-apis/bot/v2/hook/legacy';
      const legacyBodies: Array<Record<string, unknown>> = [];
      global.fetch = jest.fn(async (_u: unknown, init?: RequestInit) => {
        legacyBodies.push(JSON.parse(String(init?.body)));
        return { ok: true, json: async () => ({ code: 0 }) } as Response;
      }) as unknown as typeof fetch;
      expect(await sendCardMessage('标题', '正文', 'green')).toBe(true);
      expect(typeof legacyBodies[0].card).toBe('object');
      expect((legacyBodies[0].card as { header: Record<string, unknown> }).header.template).toBe('green');
      expect((legacyBodies[0].card as { header: Record<string, unknown> }).header).not.toHaveProperty('color');

      global.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ code: 19001 }) } as Response)) as unknown as typeof fetch;
      expect(await sendCardMessage('标题', '正文', 'red')).toBe(false);
    } finally {
      global.fetch = origFetch;
      if (origWebhook === undefined) delete process.env.FEISHU_WEBHOOK;
      else process.env.FEISHU_WEBHOOK = origWebhook;
    }

    // Quiet hours (exact Shanghai hour + minute) & 30m cooldown (only locked when delivered === true)
    expect(isQuietHoursShanghai(new Date('2026-12-30T18:00:00Z'))).toBe(true); // 02:00 CST
    expect(isQuietHoursShanghai(new Date('2026-12-30T23:29:00Z'))).toBe(true); // 07:29 CST
    expect(isQuietHoursShanghai(new Date('2026-12-30T23:30:00Z'))).toBe(false); // 07:30 CST
    const suppressedQuiet = await sendGovernanceAlert({
      dedupKey: 'k1',
      severity: 'P1',
      title: 'minor warning',
      detail: 'test',
      now: new Date('2026-12-30T18:00:00Z'),
    });
    expect(suppressedQuiet.suppressedReason).toBe('QUIET_HOURS');

    const daytime = new Date('2026-12-31T02:00:00Z'); // 10:00 CST
    const prevWh = process.env.FEISHU_WEBHOOK;
    try {
      // When delivery fails, cooldown MUST NOT be locked
      process.env.FEISHU_WEBHOOK = 'https://open.feishu.cn/open-apis/bot/v2/hook/mock';
      const failedAlert = await sendGovernanceAlert({
        dedupKey: 'k2',
        severity: 'P0',
        title: 'critical test',
        detail: 'detail',
        now: daytime,
        fetchImpl: errFetch as unknown as typeof fetch,
      });
      expect(failedAlert.sent).toBe(false);

      // Immediate retry succeeds because failed attempt did not consume cooldown
      const deliveredAlert = await sendGovernanceAlert({
        dedupKey: 'k2',
        severity: 'P0',
        title: 'critical test',
        detail: 'detail',
        now: new Date(daytime.getTime() + 10_000),
        fetchImpl: okFetch as unknown as typeof fetch,
      });
      expect(deliveredAlert.sent).toBe(true);

      // Next alert within 30m IS suppressed by COOLDOWN_30M
      const secondAlert = await sendGovernanceAlert({
        dedupKey: 'k2',
        severity: 'P0',
        title: 'critical test',
        detail: 'detail',
        now: new Date(daytime.getTime() + 5 * 60_000),
        fetchImpl: okFetch as unknown as typeof fetch,
      });
      expect(secondAlert.suppressedReason).toBe('COOLDOWN_30M');
    } finally {
      if (prevWh === undefined) delete process.env.FEISHU_WEBHOOK;
      else process.env.FEISHU_WEBHOOK = prevWh;
    }
  });

  test('Dual-Loop CLI 0-Token precondition gate skips Codex invocation when unmet', () => {
    const cliPath = path.resolve(__dirname, '../scripts/dual-loop/cli.mjs');
    const init = spawnSync(
      'node',
      [cliPath, 'init', '--cwd', tmpDir, '--run-id', 'gate-test-1', '--goal', 'test 0-token gate', '--sandbox', 'read-only'],
      { cwd: tmpDir, encoding: 'utf8' },
    );
    expect(init.status).toBe(0);

    const run = spawnSync(
      'node',
      [
        cliPath,
        'run-round',
        '--cwd', tmpDir,
        '--run-id', 'gate-test-1',
        '--task', 'check data',
        '--precondition-cmd', 'exit 1',
      ],
      { cwd: tmpDir, encoding: 'utf8' },
    );
    expect(run.status).toBe(0);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.skipped).toBe(true);
    expect(parsed.reason).toBe('PRECONDITION_UNMET');
    expect(parsed.tokenCostUsd).toBe(0);
  });

  test('maps camelCase rows returned by postgres.ts toCamelCaseKeys cleanly across all control-plane tables', async () => {
    const now = new Date('2027-01-01T02:38:41.627Z');
    jest.mocked(queryOne).mockResolvedValueOnce({
      id: 'req-camel-1',
      title: 'CamelCase PG Row',
      description: 'desc',
      source: 'feishu',
      requester: 'ou_1',
      subsystem: 'quant',
      estimatedTier: 1,
      status: 'running',
      branchName: 'auto/req-camel-1',
      allowedPaths: ['src/services/quant/**'],
      acceptanceCriteria: ['tsc'],
      verificationJson: { passed: true },
      createdAt: now,
      startedAt: now,
      finishedAt: null,
      updatedAt: now,
    });
    const req = await getRequirementJob('req-camel-1');
    expect(req?.branchName).toBe('auto/req-camel-1');
    expect(req?.createdAt).toBe(now.toISOString());
    expect(req?.allowedPaths).toEqual(['src/services/quant/**']);

    jest.mocked(queryOne).mockResolvedValueOnce({
      taskId: 'gov-daily-digest',
      desiredState: 'paused',
      lifecycleStage: 'paused',
      critical: false,
      consecutiveFailures: 2,
      circuitOpen: false,
      zeroOutputStreak: 0,
      updatedAt: now,
    });
    const task = await getTaskState('gov-daily-digest');
    expect(task?.taskId).toBe('gov-daily-digest');
    expect(task?.desiredState).toBe('paused');
    expect(task?.consecutiveFailures).toBe(2);

    jest.mocked(query).mockResolvedValueOnce([
      {
        runId: 'run-1',
        taskId: 'gov-daily-digest',
        schedulerType: 'in-app-cron',
        triggerSource: 'schedule',
        status: 'success',
        startedAt: now,
        finishedAt: now,
        durationMs: 120,
        tokenCostUsd: 0.05,
        isZeroOutput: false,
        metricsJson: { ok: 1 },
      },
    ]);
    const runs = await listAutomationRuns({ limit: 5 });
    expect(runs[0]?.runId).toBe('run-1');
    expect(runs[0]?.tokenCostUsd).toBe(0.05);

    jest.mocked(queryOne).mockResolvedValueOnce({
      id: 1,
      weekOf: '2027-W01',
      mode: 'build',
      focuses: [{ id: 'F1', title: 'Quant', weight: 100, subsystems: ['quant'], goalIds: ['G1'] }],
      nonGoals: [],
      weeklyBudgetUsd: 25,
      dailyBatchLimit: 1,
      updatedBy: 'ou_1',
      sourceChannel: 'feishu_ws',
      createdAt: now,
    });
    const focus = await getActiveIterationFocus();
    expect(focus?.weekOf).toBe('2027-W01');
    expect(focus?.updatedBy).toBe('ou_1');

    jest.mocked(query).mockResolvedValueOnce([
      {
        decisionId: 'dec-camel-1',
        eventType: 'task_paused',
        actor: 'ou_1',
        channel: 'feishu_ws',
        targetType: 'automation',
        targetId: 'gov-daily-digest',
        decision: 'paused',
        note: 'ok',
        payloadJson: { a: 1 },
        createdAt: now,
      },
    ]);
    const audits = await listAuditDecisions(5);
    expect(audits[0]?.decisionId).toBe('dec-camel-1');

    jest.mocked(queryOne).mockResolvedValueOnce({ decisionId: 'dec-camel-2' });
    expect(await verifyDecisionIdExists('dec-camel-2')).toBe(true);
  });

  test('harvests Codex structured metrics & README tables into clear Feishu report cards and supports req_view_report', async () => {
    const wt = mkdtempSync(path.join(os.tmpdir(), 'mp-report-wt-'));
    try {
      mkdirSync(path.join(wt, 'reports/dual-loop/runs/req-demo/rounds/round-01'), { recursive: true });
      mkdirSync(path.join(wt, 'reports/req-demo/round-01'), { recursive: true });
      mkdirSync(path.join(wt, 'experiments/long-term-gold'), { recursive: true });

      writeFileSync(
        path.join(wt, 'reports/dual-loop/runs/req-demo/run.json'),
        JSON.stringify({
          model: 'gpt-6.3-astra',
          rounds: [
            {
              durationMs: 615000,
              usage: { input_tokens: 100000, cached_input_tokens: 80000, output_tokens: 4000 },
              structuredResult: {
                status: 'done',
                summary: '不采用动态黄金规则，全期年化 9.38% 低于基准 9.55%。',
                what_changed: [
                  { file: 'experiments/long-term-gold/replay.ts', action: '新增', detail: '实现波动率目标黄金仓位与 4 项压力测试重放引擎' },
                ],
                metrics: [
                  { name: '全期净年化', value: '9.55% -> 9.38%', note: '距 10% 目标差 0.62%' },
                  { name: '最大回撤', value: '13.69% -> 13.50%', note: '收窄 0.20%' },
                ],
                open_issues: ['四项压力测试均未跑赢基准，建议改用多资产动量轮动方案'],
                next_steps: [
                  { title: '测试多资产动量轮动', rationale: '加入纳指/债市趋势轮动以突破 10% 年化', prompt: '基于 2007-2026 回测框架测试 SPY+QQQ+GLD+TLT 动量轮动，目标年化 >=10% 且回撤 <=15%' },
                ],
                commands_run: [{ command: 'npx jest experiments/long-term-gold/replay.test.ts', exit_code: 0, purpose: '独立回测单元测试' }],
              },
            },
          ],
        }),
      );
      writeFileSync(
        path.join(wt, 'reports/req-demo/round-01/README.md'),
        [
          '# 长线组合动态黄金回测',
          '',
          '**Reject｜本轮不采用动态黄金规则。** 2007–2026 扣除成本后年化 9.38%，低于基准 9.55%。',
          '',
          '| 组合 | 全期年化 | 最大回撤 |',
          '|---|---:|---:|',
          '| 平衡基准 | 9.55% | 13.69% |',
          '| 动态黄金 | 9.38% | 13.50% |',
        ].join('\n'),
      );

      const harvested = harvestWorktreeReport({
        worktreePath: wt,
        hostCwd: tmpDir,
        jobId: 'req-demo',
        jobTitle: '长线量化年化10%优化',
        runId: 'req-demo',
        changedFiles: [
          'experiments/long-term-gold/replay.ts',
          'experiments/long-term-gold/replay.test.ts',
          'reports/req-demo/round-01/README.md',
          'reports/req-demo/round-01/daily.csv',
          'reports/req-demo/round-01/protocol.sha256',
        ],
        linesAdded: 520,
        linesDeleted: 0,
        tscPassed: true,
      });

      expect(harvested.headline).toContain('不采用动态黄金规则');
      expect(harvested.metrics).toHaveLength(2);
      expect(harvested.fileGroups.experiments).toEqual(['experiments/long-term-gold/replay.ts']);
      expect(harvested.fileGroups.tests).toEqual(['experiments/long-term-gold/replay.test.ts']);
      expect(harvested.fileGroups.hiddenNoiseCount).toBe(2);
      expect(harvested.reportExcerpt).toContain('**平衡基准**：全期年化 9.55% ｜ 最大回撤 13.69%');

      const groups = classifyChangedFilesForReport(['src/a.ts', 'reports/x/y.sha256']);
      expect(groups.prod).toEqual(['src/a.ts']);
      expect(groups.hiddenNoiseCount).toBe(1);
      expect(formatMarkdownForFeishu('| A | B |\n|---|---|\n| Row1 | 10% |')).toContain('- **Row1**：B 10%');

      const card = buildRequirementApprovalCard({
        id: 'req-demo',
        title: '长线量化年化10%优化',
        description: '目标年化10%',
        source: 'feishu',
        requester: 'ou_owner_boss',
        subsystem: 'quant',
        estimatedTier: 0,
        status: 'awaiting_approval',
        allowedPaths: ['experiments/**'],
        acceptanceCriteria: [],
        resultSummary: harvested.headline,
        verification: {
          passed: true,
          checks: harvested.verificationHighlights,
          beforeAfterMetrics: harvested.beforeAfterMetrics,
          metrics: harvested.metrics,
          whatChanged: harvested.whatChanged,
          nextSteps: harvested.nextSteps,
          fileGroups: harvested.fileGroups,
          openIssues: harvested.openIssues,
          reportExcerpt: harvested.reportExcerpt,
          reportFilePath: harvested.reportFilePath,
          codeDiffPath: harvested.codeDiffPath,
          codeDiffExcerpt: harvested.codeDiffExcerpt,
          durationSec: harvested.durationSec,
          tokenCostUsd: harvested.tokenCostUsd,
          linesAdded: 520,
          linesDeleted: 0,
        },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      const json = JSON.stringify(card);
      expect(json).toContain('1️⃣ 先说结果');
      expect(json).toContain('2️⃣ 本轮做了什么 & 改了什么代码');
      expect(json).toContain('3️⃣ 推荐下一步');
      expect(json).toContain('9.55% -> 9.38%');
      expect(json).toContain('查看代码改动');
      expect(json).toContain('累计汇总');
      expect(json).toContain('测试多资产动量轮动');
      expect(json).not.toContain('requirement_status: queued');

      const summaryReply = await handleFeishuControlTextMessage({
        openId: 'ou_owner_boss',
        text: '/summary',
        cwd: tmpDir,
      });
      expect(summaryReply.card).toBeDefined();
      expect(JSON.stringify(summaryReply.card)).toContain('累计迭代汇总');

      const helpReply = await handleFeishuControlTextMessage({
        openId: 'ou_owner_boss',
        text: '/help',
        cwd: tmpDir,
      });
      expect(helpReply.card).toBeDefined();
      expect(JSON.stringify(helpReply.card)).toContain('飞书指令速查菜单');
      expect(JSON.stringify(helpReply.card)).toContain('/goal');
      expect(JSON.stringify(helpReply.card)).toContain('/code');
    } finally {
      rmSync(wt, { recursive: true, force: true });
    }
  });

  test('GoalAutopilot schedules multi-round iterations, builds on bestCommitSha, avoids repeating failures, and stops when achieved', async () => {
    const parsed = parseGoalCommandText('[每30分钟 最多8轮 预算15] 长线量化算法做到年化10%');
    expect(parsed.intervalMinutes).toBe(30);
    expect(parsed.maxRounds).toBe(8);
    expect(parsed.budgetUsd).toBe(15);
    expect(parsed.title).toBe('长线量化算法做到年化10%');

    const pipeline = new RequirementPipeline(() => tmpDir);
    pipeline.setGithubAdapter({
      listOpenIssues: async () => [],
      commentIssue: async () => {},
      createPr: async () => null,
      viewPr: async () => null,
      mergePr: async () => ({ ok: false }),
    });

    const receivedBaseRefs: Array<string | undefined> = [];
    const receivedPrompts: string[] = [];
    let callCount = 0;

    pipeline.setExecutor(async (job, ctx) => {
      callCount++;
      receivedBaseRefs.push(ctx.baseRef);
      receivedPrompts.push(job.description);
      if (callCount === 1) {
        return {
          ok: true,
          branchName: ctx.branchName,
          dualLoopRunId: `dl-r1`,
          changedFiles: ['src/services/market-data/sample.ts'],
          linesAdded: 10,
          linesDeleted: 2,
          commitSha: '1111111111111111111111111111111111111111',
          pushedToRemote: false,
          summary: 'Reject｜第1轮动态黄金年化 9.38%，低于基准 9.55%，不采用。',
          beforeAfterMetrics: ['全期年化: 9.55% -> 9.38%'],
          verification: ['tsc: PASS'],
          verificationPassed: true,
          tokenCostUsd: 0.4,
          reportData: {
            headline: 'Reject｜第1轮动态黄金年化 9.38%，低于基准 9.55%，不采用。',
            codexStatus: 'done',
            metrics: [{ name: '全期年化', value: '9.55% -> 9.38%', note: '未达标' }],
            beforeAfterMetrics: ['全期年化: 9.55% -> 9.38%'],
            whatChanged: [{ file: 'experiments/gold/replay.ts', action: '新增', detail: '测试动态黄金' }],
            nextSteps: [{ title: '优化H1仓位', rationale: '缩小0.45%缺口', prompt: '测试 H1 仓位增强策略' }],
            goalProgress: { achieved: false, improved: false, bestMetricSummary: '9.38% (<9.55%)', reason: '未跑赢基准' },
            keyFindings: [],
            fileGroups: { prod: [], experiments: ['experiments/gold/replay.ts'], tests: [], reports: [], other: [], hiddenNoiseCount: 0 },
            openIssues: [],
            verificationHighlights: ['tsc: PASS'],
            reportExcerpt: 'round 1 report',
            reportFilePath: null,
            codeDiffPath: null,
            codeDiffExcerpt: '',
            linesAdded: 10,
            linesDeleted: 2,
          },
        };
      }
      return {
        ok: true,
        branchName: ctx.branchName,
        dualLoopRunId: `dl-r2`,
        changedFiles: ['src/services/market-data/sample.ts'],
        linesAdded: 15,
        linesDeleted: 3,
        commitSha: '2222222222222222222222222222222222222222',
        pushedToRemote: false,
        summary: '第2轮 H1 仓位优化全期年化达 10.35%，最大回撤 13.1%，已达标！',
        beforeAfterMetrics: ['全期年化: 9.55% -> 10.35%'],
        verification: ['tsc: PASS'],
        verificationPassed: true,
        tokenCostUsd: 0.5,
        reportData: {
          headline: '第2轮 H1 仓位优化全期年化达 10.35%，最大回撤 13.1%，已达标！',
          codexStatus: 'done',
          metrics: [{ name: '全期年化', value: '9.55% -> 10.35%', note: '超过 10% 目标' }],
          beforeAfterMetrics: ['全期年化: 9.55% -> 10.35%'],
          whatChanged: [{ file: 'src/services/market-data/sample.ts', action: '修改', detail: '实现 H1 仓位增强' }],
          nextSteps: [],
          goalProgress: { achieved: true, improved: true, bestMetricSummary: '全期年化 10.35% / 回撤 13.1%', reason: '全期与压力测试均达标' },
          keyFindings: [],
          fileGroups: { prod: ['src/services/market-data/sample.ts'], experiments: [], tests: [], reports: [], other: [], hiddenNoiseCount: 0 },
          openIssues: [],
          verificationHighlights: ['tsc: PASS'],
          reportExcerpt: 'round 2 report',
          reportFilePath: null,
          codeDiffPath: null,
          codeDiffExcerpt: '',
          linesAdded: 15,
          linesDeleted: 3,
        },
      };
    });

    const autopilot = new GoalAutopilot(pipeline);
    const events: string[] = [];
    autopilot.setNotifyCallback(ev => { events.push(ev.kind); });

    // Tier 3 goal is hard-blocked at creation (0 tokens)
    await expect(
      autopilot.createGoal({
        title: '关闭实盘风控直接下单',
        source: 'feishu',
        requester: 'ou_owner_boss',
        runImmediately: false,
      }),
    ).rejects.toThrow('Tier 3');

    const goal = await autopilot.createGoal({
      title: '长线量化年化10%',
      source: 'feishu',
      requester: 'ou_owner_boss',
      intervalMinutes: 60,
      maxRounds: 4,
      budgetUsd: 5,
      runImmediately: false,
    });

    // Round 1 (rejected experiment) must NOT pollute bestCommitSha and schedules nextRunAt
    const afterR1 = await autopilot.advanceGoalOnce(goal.id, 'initial');
    expect(afterR1?.currentRound).toBe(1);
    expect(afterR1?.status).toBe('active');
    expect(afterR1?.bestCommitSha).toBeNull();
    expect(afterR1?.consecutiveNoProgress).toBe(1);
    expect(afterR1?.nextRunAt).toBeTruthy();

    // Simulate scheduled timer waking up when nextRunAt is due -> runs Round 2
    await updateIterationGoal(goal.id, { nextRunAt: new Date(Date.now() - 1000).toISOString() });
    const tick = await autopilot.runScheduledTick();
    expect(tick.advancedGoalId).toBe(goal.id);

    const afterR2 = await getIterationGoal(goal.id);
    expect(afterR2?.status).toBe('achieved');
    expect(afterR2?.currentRound).toBe(2);
    expect(afterR2?.bestCommitSha).toBe('2222222222222222222222222222222222222222');
    expect(afterR2?.nextRunAt).toBeNull();
    expect(afterR2?.roundHistory).toHaveLength(2);
    // Round 2 prompt carries Round 1 history & planned next step, and starts cleanly from undefined (baseline) since Round 1 failed
    expect(receivedBaseRefs).toEqual([undefined, undefined]);
    expect(receivedPrompts[1]).toContain('动态黄金年化 9.38%');
    expect(receivedPrompts[1]).toContain('测试 H1 仓位增强策略');
    expect(events).toEqual(['created', 'round_progress', 'achieved']);

    // Subsequent scheduled tick skips achieved goal
    const tick2 = await autopilot.runScheduledTick();
    expect(tick2.advancedGoalId).toBeNull();
  });
});
