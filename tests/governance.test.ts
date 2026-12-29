import express from 'express';
import { execFileSync } from 'child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { Server } from 'http';
import jwt from 'jsonwebtoken';
import { AddressInfo } from 'net';
import os from 'os';
import path from 'path';

jest.mock('../src/db/queries', () => ({
  getUserById: jest.fn(async (id: string) => ({ id, isActive: true })),
}));
jest.mock('../src/utils/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { config } from '../src/config';
import { createGovernanceRouter } from '../src/api/routes/governance';
import { buildDailyDigest, sendDailyDigestToFeishu, writeDailyDigest } from '../src/services/governance/digest';
import {
  buildCleanupPlan,
  collectRepoHealth,
  listChangeCards,
  saveChangeCard,
  updateCardDecision,
} from '../src/services/governance/ledger';
import {
  classifyPathTier,
  evaluateChangeGate,
  loadAutomationRegistry,
  matchesGlob,
  parseDocumentIds,
  validateChangeCard,
} from '../src/services/governance/policy';
import type { AutomationRegistry, ChangeCard } from '../src/services/governance/types';

function makeTempWorkspace(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mp-governance-'));
  writeFileSync(
    path.join(dir, 'PRINCIPLES.md'),
    '# Design Principles\n\n## P1 — Comprehensibility\n\n## P2 — Convergence\n\n## P6 — Human Gate\n',
    'utf8',
  );
  writeFileSync(
    path.join(dir, 'GOALS.md'),
    '# Project Goals\n\n### G1 — Control\n\n### G2 — Bounded Entropy\n',
    'utf8',
  );
  const registry: AutomationRegistry = {
    schemaVersion: 1,
    updatedAt: '2026-12-30',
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
        id: 'daily-news-tuner',
        name: 'News Tuner',
        scheduler: 'agent-loop',
        schedule: 'daily',
        subsystem: 'news',
        tierCap: 1,
        status: 'active',
        allowedPaths: ['src/services/news/**', 'tests/news-*.test.ts'],
        dailyChangeBudget: 1,
        consecutiveFailureLimit: 3,
        owner: 'dev-commander',
        entryPoint: 'auto/daily-YYYY-MM-DD',
      },
      {
        id: 'paused-tuner',
        name: 'Paused Tuner',
        scheduler: 'agent-loop',
        schedule: 'daily',
        subsystem: 'news',
        tierCap: 1,
        status: 'paused',
        allowedPaths: ['src/services/news/**'],
        dailyChangeBudget: 1,
        consecutiveFailureLimit: 3,
        owner: 'dev-commander',
        entryPoint: 'paused',
      },
      {
        id: 'broken-cron',
        name: 'Broken Legacy Cron',
        scheduler: 'openclaw-cron',
        schedule: '0 7 * * *',
        subsystem: 'legacy',
        tierCap: 0,
        status: 'broken',
        allowedPaths: [],
        dailyChangeBudget: 0,
        consecutiveFailureLimit: 3,
        owner: 'ops-agent',
        entryPoint: '~/.openclaw/cron/jobs.json',
        auditNotes: 'Failing 17 times in a row',
      },
    ],
  };
  writeFileSync(path.join(dir, 'AUTOMATION_REGISTRY.json'), JSON.stringify(registry, null, 2), 'utf8');
  mkdirSync(path.join(dir, 'src/services/news'), { recursive: true });
  writeFileSync(path.join(dir, 'src/services/news/filter.ts'), 'export const ok = true;\n', 'utf8');
  return dir;
}

function makeValidCard(overrides: Partial<ChangeCard> = {}): ChangeCard {
  return {
    schemaVersion: 1,
    id: 'news-dedup-cleanup',
    date: '2026-12-30',
    createdAt: '2026-12-30T08:00:00.000Z',
    automationId: 'daily-news-tuner',
    subsystem: 'news',
    tier: 1,
    summary: '统一新闻标题去重规则，减少重复快讯推送',
    motivation: '近 24 小时出现 4 起中英文同源重复推送',
    files: ['src/services/news/filter.ts'],
    linesAdded: 24,
    linesDeleted: 10,
    principleIds: ['P1', 'P2'],
    goalIds: ['G1', 'G2'],
    beforeAfterMetrics: ['duplicate_push_rate: 6.2% -> 1.8% (guardrail: core_recall 100% -> 100%)'],
    verification: ['npm test -- tests/news-filter.test.ts'],
    rollbackCmd: 'git revert abc1234',
    commitSha: 'abc1234',
    status: 'pending_review',
    ...overrides,
  };
}

describe('Governance policy & change gate', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = makeTempWorkspace();
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test('classifies Tier 0/1/2/3 paths accurately and supports glob patterns', () => {
    expect(matchesGlob('src/services/news/sources/rss.ts', 'src/services/news/**')).toBe(true);
    expect(matchesGlob('src/services/news/filter.ts', 'src/services/news/**')).toBe(true);
    expect(matchesGlob('tests/news-filter.test.ts', 'tests/news-*.test.ts')).toBe(true);
    expect(matchesGlob('tests/nested/news-filter.test.ts', 'tests/news-*.test.ts')).toBe(false);
    expect(matchesGlob('src/a/c.ts', 'src/**/c.ts')).toBe(true);
    expect(matchesGlob('src/a/b/c.ts', 'src/**/c.ts')).toBe(true);
    expect(matchesGlob('src/services/risk/engine.ts', 'src/services/news/**')).toBe(false);

    expect(classifyPathTier('experiments/factor-check.ts').tier).toBe(0);
    expect(classifyPathTier('docs/proposals/refactor-news.md').tier).toBe(0);
    expect(classifyPathTier('src/services/news/filter.ts').tier).toBe(1);
    expect(classifyPathTier('package.json').tier).toBe(2);
    expect(classifyPathTier('PRINCIPLES.md').tier).toBe(3);
    expect(classifyPathTier('src/services/risk/guard.ts').tier).toBe(3);
    expect(classifyPathTier('src/db/migrations/025_add_table.sql').tier).toBe(3);
  });

  test('passes valid Tier 1 change within allowedPaths and below hotspot limits', () => {
    const registry = loadAutomationRegistry(tmpDir);
    const { principleIds, goalIds } = parseDocumentIds(tmpDir);
    const card = makeValidCard();

    const result = evaluateChangeGate({
      files: ['src/services/news/filter.ts'],
      linesAdded: 24,
      linesDeleted: 10,
      automationId: 'daily-news-tuner',
      card,
      commits7dByFile: { 'src/services/news/filter.ts': 2 },
      lineCountsByFile: { 'src/services/news/filter.ts': 220 },
      registry,
      knownPrincipleIds: principleIds,
      knownGoalIds: goalIds,
    });

    expect(result.verdict).toBe('pass');
    expect(result.requiredTier).toBe(1);
    expect(result.hotspotAlerts).toHaveLength(0);
  });

  test('escalates to Tier 2 when hotspot circuit breaker triggers (>=5 commits/7d or >1200 lines)', () => {
    const registry = loadAutomationRegistry(tmpDir);
    const { principleIds, goalIds } = parseDocumentIds(tmpDir);
    const card = makeValidCard({ files: ['src/services/news/quality-filter.ts'] });

    const churnResult = evaluateChangeGate({
      files: ['src/services/news/quality-filter.ts'],
      linesAdded: 12,
      linesDeleted: 2,
      automationId: 'daily-news-tuner',
      card,
      commits7dByFile: { 'src/services/news/quality-filter.ts': 7 },
      lineCountsByFile: { 'src/services/news/quality-filter.ts': 650 },
      registry,
      knownPrincipleIds: principleIds,
      knownGoalIds: goalIds,
    });
    expect(churnResult.verdict).toBe('escalate_tier2');
    expect(churnResult.requiredTier).toBe(2);
    expect(churnResult.hotspotAlerts[0]?.level).toBe('block');

    const sizeResult = evaluateChangeGate({
      files: ['src/services/news/quality-filter.ts'],
      linesAdded: 10,
      linesDeleted: 0,
      automationId: 'daily-news-tuner',
      card,
      commits7dByFile: { 'src/services/news/quality-filter.ts': 1 },
      lineCountsByFile: { 'src/services/news/quality-filter.ts': 1693 },
      registry,
      knownPrincipleIds: principleIds,
      knownGoalIds: goalIds,
    });
    expect(sizeResult.verdict).toBe('escalate_tier2');
    expect(sizeResult.hotspotAlerts[0]?.level).toBe('block');
  });

  test('hard-blocks Tier 3 redlines until human explicitly approves card', () => {
    const registry = loadAutomationRegistry(tmpDir);
    const { principleIds, goalIds } = parseDocumentIds(tmpDir);
    const pendingCard = makeValidCard({
      automationId: 'human-manual',
      tier: 3,
      files: ['src/services/risk/engine.ts'],
    });

    const blocked = evaluateChangeGate({
      files: ['src/services/risk/engine.ts'],
      automationId: 'human-manual',
      card: pendingCard,
      registry,
      knownPrincipleIds: principleIds,
      knownGoalIds: goalIds,
    });
    expect(blocked.verdict).toBe('block_tier3');
    expect(blocked.requiredTier).toBe(3);

    const approved = evaluateChangeGate({
      files: ['src/services/risk/engine.ts'],
      automationId: 'human-manual',
      card: { ...pendingCard, status: 'approved' },
      registry,
      knownPrincipleIds: principleIds,
      knownGoalIds: goalIds,
    });
    expect(approved.verdict).toBe('pass');
  });

  test('rejects unknown P/G IDs, paused automations, and missing Change Cards', () => {
    const registry = loadAutomationRegistry(tmpDir);
    const { principleIds, goalIds } = parseDocumentIds(tmpDir);

    const badIds = validateChangeCard(
      makeValidCard({ principleIds: ['P99'], goalIds: ['G42'] }),
      principleIds,
      goalIds,
      registry,
    );
    expect(badIds.some(e => e.includes('P99'))).toBe(true);
    expect(badIds.some(e => e.includes('G42'))).toBe(true);

    const pausedGate = evaluateChangeGate({
      files: ['src/services/news/filter.ts'],
      automationId: 'paused-tuner',
      card: makeValidCard({ automationId: 'paused-tuner' }),
      registry,
      knownPrincipleIds: principleIds,
      knownGoalIds: goalIds,
    });
    expect(pausedGate.verdict).toBe('reject_invalid');

    const missingCard = evaluateChangeGate({
      files: ['src/services/news/filter.ts'],
      automationId: 'daily-news-tuner',
      card: null,
      registry,
      knownPrincipleIds: principleIds,
      knownGoalIds: goalIds,
    });
    expect(missingCard.verdict).toBe('reject_invalid');
  });
});

describe('Change ledger, daily digest, and governance HTTP API', () => {
  let tmpDir: string;
  let server: Server;
  let baseUrl: string;

  beforeEach(async () => {
    tmpDir = makeTempWorkspace();
    execFileSync('git', ['init', '-b', 'main'], { cwd: tmpDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: tmpDir, stdio: 'ignore' });
    execFileSync('git', ['add', '.'], { cwd: tmpDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'chore: initial governance fixture'], { cwd: tmpDir, stdio: 'ignore' });

    const app = express();
    app.use(express.json());
    app.use('/api/governance', createGovernanceRouter(() => tmpDir));
    server = app.listen(0);
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test('saves Change Cards, renders daily markdown, generates digest, and sends Feishu card', async () => {
    const tier1 = makeValidCard({ id: 'news-dedup-01', tier: 1 });
    const tier2 = makeValidCard({
      id: 'news-refactor-proposal',
      tier: 2,
      summary: '将新闻推送规则抽离为声明式配置并冻结正则直改',
    });

    const saved = saveChangeCard(tmpDir, tier1);
    saveChangeCard(tmpDir, tier2);

    const md = readFileSync(saved.changelogPath, 'utf8');
    expect(md).toContain('统一新闻标题去重规则');
    expect(md).toContain('git revert abc1234');
    expect(listChangeCards(tmpDir, '2026-12-30')).toHaveLength(2);

    const digest = buildDailyDigest(tmpDir, { date: '2026-12-30', includeExternalProbe: false });
    expect(digest.subsystemGroups).toHaveLength(1);
    expect(digest.needsDecision.some(n => n.kind === 'card' && n.refId === '2026-12-30/news-refactor-proposal')).toBe(true);
    expect(digest.needsDecision.some(n => n.kind === 'automation' && n.refId === 'broken-cron')).toBe(true);
    expect(digest.markdown).toContain('MarketPlayer 系统进化早报 · 2026-12-30');

    const digestPath = writeDailyDigest(tmpDir, digest);
    expect(readFileSync(digestPath, 'utf8')).toContain('Broken Legacy Cron');
    const mockFetch = jest.fn(async () => ({ ok: true } as Response));
    await expect(
      sendDailyDigestToFeishu(digest, { webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/test', fetchImpl: mockFetch }),
    ).resolves.toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    await expect(sendDailyDigestToFeishu(digest, { webhookUrl: '' })).resolves.toBe(false);

    const updated = updateCardDecision(tmpDir, '2026-12-30', 'news-refactor-proposal', 'approved', '同意按配置化拆分');
    expect(updated?.status).toBe('approved');
    expect(readFileSync(saved.changelogPath, 'utf8')).toContain('同意按配置化拆分');
  });

  test('collects repo health and read-only cleanup plan safely', () => {
    const health = collectRepoHealth(tmpDir, { includeExternalProbe: false });
    expect(health.branch).toBe('main');
    expect(health.localBranches).toBe(1);
    expect(health.automations.broken).toBe(1);
    expect(health.guardrails.automationsHealthy).toBe(false);

    const plan = buildCleanupPlan(tmpDir, { baseBranch: 'main', includeExternalProbe: false });
    expect(plan.markdown).toContain('只读生成，需人工确认执行');
  });

  test('serves /api/governance/overview and records human card decisions with JWT auth', async () => {
    saveChangeCard(tmpDir, makeValidCard({ id: 'api-review-card', tier: 2 }));
    const token = jwt.sign({ userId: 'u-admin', role: 'admin' }, config.JWT_SECRET, { expiresIn: '1h' });

    const unauth = await fetch(`${baseUrl}/api/governance/overview?date=2026-12-30`);
    expect(unauth.status).toBe(401);

    const overviewRes = await fetch(`${baseUrl}/api/governance/overview?date=2026-12-30`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(overviewRes.status).toBe(200);
    const overview = (await overviewRes.json()) as {
      constitution: { principleIds: string[]; goalIds: string[] };
      recentCards: ChangeCard[];
    };
    expect(overview.constitution.principleIds).toEqual(expect.arrayContaining(['P1', 'P2', 'P6']));
    expect(overview.recentCards).toHaveLength(1);

    const decisionRes = await fetch(`${baseUrl}/api/governance/cards/2026-12-30/api-review-card/decision`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ status: 'approved', note: 'OK to merge in daily train' }),
    });
    expect(decisionRes.status).toBe(200);
    const decisionBody = (await decisionRes.json()) as { card: ChangeCard };
    expect(decisionBody.card.status).toBe('approved');
    expect(decisionBody.card.decisionNote).toBe('OK to merge in daily train');
  });
});

describe('Repository root constitution sanity check', () => {
  test('repo root PRINCIPLES.md, GOALS.md, and AUTOMATION_REGISTRY.json parse cleanly', () => {
    const repoRoot = path.resolve(__dirname, '..');
    const docs = parseDocumentIds(repoRoot);
    const registry = loadAutomationRegistry(repoRoot);

    expect(docs.hasPrinciplesFile).toBe(true);
    expect(docs.hasGoalsFile).toBe(true);
    expect(docs.principleIds.size).toBeGreaterThanOrEqual(5);
    expect(docs.goalIds.size).toBeGreaterThanOrEqual(3);
    expect(registry.automations.length).toBeGreaterThanOrEqual(5);
  });
});
