import { execFile } from 'child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { promisify } from 'util';
import { config } from '../../config';
import { logger } from '../../utils/logger';
import {
  ContinuousTrainingRun,
  TrainingFinding,
  getLatestTrainingRun,
  runContinuousQuantTraining,
} from '../quant/continuous-trainer';

const execFileAsync = promisify(execFile);

export type ProposalType = 'Bugfix' | 'Feature' | 'Quant Optimization';

export interface DiscoveryProposal {
  slug: string;
  type: ProposalType;
  title: string;
  severity: 'info' | 'warning' | 'critical';
  discoverySource: string;
  rootCause: string;
  proposedFix: string;
  riskImpact: string;
  testPlan: string[];
  findingCode: string;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
}

export type ExecCommand = (cmd: string, args: string[], cwd?: string) => Promise<ExecResult>;

export interface HourlyDiscoveryOptions {
  writeProposals?: boolean;
  createPr?: boolean;
  runTraining?: boolean;
  fetchMarketData?: boolean;
  rounds?: number;
  proposalsDir?: string;
  baseBranch?: string;
  cwd?: string;
  execCommand?: ExecCommand;
}

export interface HourlyDiscoveryResult {
  discoveredAt: string;
  trainingRunId: string | null;
  trainingSummary: ContinuousTrainingRun['summary'] | null;
  totalFindings: number;
  proposals: DiscoveryProposal[];
  writtenFiles: string[];
  skippedDuplicates: string[];
  createdPrs: Array<{ slug: string; branch: string; url: string }>;
  ghAuthRequired: boolean;
}

const defaultExecCommand: ExecCommand = async (cmd, args, cwd) => {
  const { stdout, stderr } = await execFileAsync(cmd, args, { cwd });
  return { stdout: String(stdout), stderr: String(stderr) };
};

function sanitizeSlug(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

function mapFindingToProposal(finding: TrainingFinding, runId: string): DiscoveryProposal {
  if (finding.code === 'SYNTHETIC_DATA_FALLBACK') {
    return {
      slug: sanitizeSlug(finding.id),
      type: 'Bugfix',
      title: `[Bugfix] ${finding.title}`,
      severity: finding.severity,
      discoverySource: `Hourly Discovery / Continuous Quant Training (${runId})`,
      rootCause: finding.description,
      proposedFix:
        'Add redundant historical quote providers or retry/cache fallback before falling back to synthetic candlesticks in continuous quant training.',
      riskImpact: 'Low risk; affects market data fetching in src/services/quant/regression.ts only.',
      testPlan: [
        'Verify public historical quote fetch succeeds or degrades gracefully with telemetry.',
        'Run npx tsc --noEmit && npm run build && npm run lint && npm test.',
      ],
      findingCode: finding.code,
    };
  }

  if (finding.code === 'ZERO_TRADE_STRATEGY') {
    const strategyName = finding.affectedStrategies?.[0] ?? 'preset';
    return {
      slug: sanitizeSlug(finding.id),
      type: 'Quant Optimization',
      title: `[Quant Optimization] ${finding.title}`,
      severity: finding.severity,
      discoverySource: `Hourly Discovery / Continuous Quant Training (${runId})`,
      rootCause: finding.description,
      proposedFix: `Review entry/exit signal conjunctions for ${strategyName} (e.g., relax simultaneous cross window or add bar-window tolerance) so valid setups trigger paper trades.`,
      riskImpact: 'Medium risk; changes signal frequency for the affected quant preset. Isolated to paper backtest/regression.',
      testPlan: [
        `Verify ${strategyName} generates non-zero paper trades on 10-round walk-forward regression.`,
        'Run npx tsc --noEmit && npm run build && npm run lint && npm test.',
      ],
      findingCode: finding.code,
    };
  }

  if (finding.code === 'NEGATIVE_ALPHA' || finding.code === 'HIGH_DRAWDOWN' || finding.code === 'PERFORMANCE_REGRESSION') {
    return {
      slug: sanitizeSlug(finding.id),
      type: 'Quant Optimization',
      title: `[Quant Optimization] ${finding.title}`,
      severity: finding.severity,
      discoverySource: `Hourly Discovery / Continuous Quant Training (${runId})`,
      rootCause: finding.description,
      proposedFix:
        'Tune stop-loss/take-profit thresholds, trend-regime filters, or position sizing across US/HK/Gold walk-forward slices to improve risk-adjusted alpha.',
      riskImpact: 'Medium risk; affects quant strategy parameters only, no live order routing changes.',
      testPlan: [
        'Compare before/after 10-round walk-forward alpha and max drawdown metrics.',
        'Run npx tsc --noEmit && npm run build && npm run lint && npm test.',
      ],
      findingCode: finding.code,
    };
  }

  return {
    slug: sanitizeSlug(finding.id),
    type: 'Quant Optimization',
    title: `[Quant Optimization] ${finding.title}`,
    severity: finding.severity,
    discoverySource: `Hourly Discovery (${runId})`,
    rootCause: finding.description,
    proposedFix: 'Investigate and address the reported quant training anomaly.',
    riskImpact: 'Low to medium risk; scoped to quant training.',
    testPlan: ['Run npx tsc --noEmit && npm run build && npm run lint && npm test.'],
    findingCode: finding.code,
  };
}

export function checkSystemHealthProposals(): DiscoveryProposal[] {
  const proposals: DiscoveryProposal[] = [];

  const hasNotificationChannel = Boolean(
    config.DISCORD_BOT_TOKEN ||
      config.TELEGRAM_BOT_TOKEN ||
      config.FEISHU_APP_ID ||
      config.RESEND_API_KEY ||
      config.EMAIL_SMTP_HOST,
  );
  if (!hasNotificationChannel) {
    proposals.push({
      slug: 'missing-notification-channel-config',
      type: 'Feature',
      title: '[Feature] Configure at least one notification delivery channel',
      severity: 'info',
      discoverySource: 'Hourly Discovery / System Health Check',
      rootCause: 'No Discord, Telegram, Feishu, or Email notification credentials are configured.',
      proposedFix: 'Configure one or more notification channels in environment settings so alerts and daily reviews can be delivered.',
      riskImpact: 'Low risk; configuration-only change.',
      testPlan: ['Verify notification channel health check passes.'],
      findingCode: 'MISSING_NOTIFICATION_CONFIG',
    });
  }

  const hasBrokerConfig = Boolean(config.LONGPORT_APP_KEY || config.FUTU_TRADE_ACC_ID);
  if (!config.COLD_START_MODE && !hasBrokerConfig) {
    proposals.push({
      slug: 'missing-broker-credentials',
      type: 'Feature',
      title: '[Feature] Configure broker credentials or enable COLD_START_MODE',
      severity: 'info',
      discoverySource: 'Hourly Discovery / System Health Check',
      rootCause: 'COLD_START_MODE is false, but neither Longbridge nor Futu broker credentials are configured.',
      proposedFix: 'Provide Longbridge/Futu credentials or set COLD_START_MODE=true for paper/read-only operation.',
      riskImpact: 'Low risk; configuration-only change.',
      testPlan: ['Verify broker adapter initialization or cold-start mode behavior.'],
      findingCode: 'MISSING_BROKER_CONFIG',
    });
  }

  return proposals;
}

export function formatProposalMarkdown(proposal: DiscoveryProposal): string {
  const check = (label: ProposalType) => (proposal.type === label ? 'x' : ' ');
  return [
    `# ${proposal.title}`,
    '',
    `<!-- proposal-slug: ${proposal.slug} -->`,
    '',
    '## 变更类型 / Change Type',
    '',
    `- [${check('Bugfix')}] \`[Bugfix]\` 问题修复 / Bug fix`,
    `- [${check('Feature')}] \`[Feature]\` 新功能 / New feature`,
    `- [${check('Quant Optimization')}] \`[Quant Optimization]\` 量化策略或数据优化 / Quant strategy or data optimization`,
    '',
    '## 发现来源 / Discovery Source',
    '',
    `- **Source / 来源**: ${proposal.discoverySource}`,
    `- **Proposal Slug**: \`${proposal.slug}\``,
    `- **Finding Code**: \`${proposal.findingCode}\``,
    `- **Severity**: \`${proposal.severity}\``,
    '',
    '## 根因分析 / Root Cause',
    '',
    proposal.rootCause,
    '',
    '## 修复方案 / Proposed Fix',
    '',
    proposal.proposedFix,
    '',
    '## 风险与影响评估 / Risk & Impact Assessment',
    '',
    `- **Risk / 风险**: ${proposal.riskImpact}`,
    '- **Rollback plan / 回滚方案**: Revert PR commit / 回退本次 PR 提交',
    '',
    '## 测试计划 / Test Plan',
    '',
    ...proposal.testPlan.map(item => `- [ ] ${item}`),
    '',
    '## 用户审批确认清单 / User Approval Checklist',
    '',
    '- [ ] 已确认根因与修复方向 / Root cause and fix direction approved',
    '- [ ] 已评估生产环境风险与回滚方案 / Production risk and rollback plan reviewed',
    '- [ ] CI 检查全部通过后方可合并 / Ready to merge once all CI checks pass',
    '',
  ].join('\n');
}

function loadExistingProposalIdentifiers(proposalsDir: string): Set<string> {
  const existing = new Set<string>();
  if (!existsSync(proposalsDir)) return existing;

  for (const entry of readdirSync(proposalsDir)) {
    if (!entry.endsWith('.md')) continue;
    existing.add(entry.replace(/\.md$/, '').toLowerCase());
    try {
      const content = readFileSync(path.join(proposalsDir, entry), 'utf8');
      const slugMatch = content.match(/<!--\s*proposal-slug:\s*([a-z0-9-]+)\s*-->/i);
      if (slugMatch?.[1]) existing.add(slugMatch[1].toLowerCase());
      const titleLine = content.split('\n').find(line => line.startsWith('# '));
      if (titleLine) existing.add(titleLine.slice(2).trim().toLowerCase());
    } catch {
      // Ignore unreadable proposal files
    }
  }
  return existing;
}

async function isGhAuthenticated(execCommand: ExecCommand, cwd: string): Promise<boolean> {
  try {
    await execCommand('gh', ['auth', 'status'], cwd);
    return true;
  } catch {
    return false;
  }
}

async function loadOpenPrIdentifiers(execCommand: ExecCommand, cwd: string): Promise<Set<string>> {
  const identifiers = new Set<string>();
  try {
    const { stdout } = await execCommand(
      'gh',
      ['pr', 'list', '--state', 'open', '--json', 'title,headRefName'],
      cwd,
    );
    const parsed = JSON.parse(stdout) as Array<{ title?: string; headRefName?: string }>;
    if (Array.isArray(parsed)) {
      for (const pr of parsed) {
        if (pr.title) identifiers.add(pr.title.trim().toLowerCase());
        if (pr.headRefName) identifiers.add(pr.headRefName.trim().toLowerCase());
      }
    }
  } catch {
    // Non-fatal if gh pr list fails
  }
  return identifiers;
}

export async function runHourlyDiscovery(
  options: HourlyDiscoveryOptions = {},
): Promise<HourlyDiscoveryResult> {
  const discoveredAt = new Date().toISOString();
  const cwd = options.cwd ?? process.cwd();
  const proposalsDir = options.proposalsDir ?? path.resolve(cwd, 'docs/proposals');
  const baseBranch = options.baseBranch ?? 'v2-refactor';
  const execCommand = options.execCommand ?? defaultExecCommand;

  const fetchMarketData = options.fetchMarketData ?? process.env.NODE_ENV !== 'test';
  let latestRun: ContinuousTrainingRun | null = await getLatestTrainingRun();
  if (options.runTraining || !latestRun) {
    latestRun = await runContinuousQuantTraining({ rounds: options.rounds ?? 10, fetchMarketData });
  }

  const candidateProposals: DiscoveryProposal[] = [
    ...latestRun.findings.map(finding => mapFindingToProposal(finding, latestRun!.runId)),
    ...checkSystemHealthProposals(),
  ];

  const existingLocal = loadExistingProposalIdentifiers(proposalsDir);
  const ghAuthed = await isGhAuthenticated(execCommand, cwd);
  const openPrIds = ghAuthed ? await loadOpenPrIdentifiers(execCommand, cwd) : new Set<string>();

  const proposals: DiscoveryProposal[] = [];
  const skippedDuplicates: string[] = [];

  for (const proposal of candidateProposals) {
    const slugKey = proposal.slug.toLowerCase();
    const titleKey = proposal.title.toLowerCase();
    const isDuplicateLocal = existingLocal.has(slugKey) || existingLocal.has(titleKey);
    const isDuplicatePr =
      openPrIds.has(titleKey) ||
      [...openPrIds].some(ref => ref.includes(slugKey));

    if (isDuplicateLocal || isDuplicatePr) {
      skippedDuplicates.push(proposal.slug);
      continue;
    }
    proposals.push(proposal);
  }

  const writtenFiles: string[] = [];
  if (options.writeProposals && proposals.length > 0) {
    mkdirSync(proposalsDir, { recursive: true });
    for (const proposal of proposals) {
      const filePath = path.join(proposalsDir, `${proposal.slug}.md`);
      writeFileSync(filePath, formatProposalMarkdown(proposal), 'utf8');
      writtenFiles.push(filePath);
    }
  }

  const createdPrs: Array<{ slug: string; branch: string; url: string }> = [];
  let ghAuthRequired = false;

  if (options.createPr) {
    if (!ghAuthed) {
      ghAuthRequired = true;
      logger.warn('gh CLI is not authenticated; skipping PR creation');
    } else if (proposals.length > 0) {
      const datePrefix = discoveredAt.slice(0, 10);
      for (const proposal of proposals) {
        const branch = `proposal/${datePrefix}-${proposal.slug}`;
        const filePath = path.join(proposalsDir, `${proposal.slug}.md`);
        if (!existsSync(filePath)) {
          mkdirSync(proposalsDir, { recursive: true });
          writeFileSync(filePath, formatProposalMarkdown(proposal), 'utf8');
          if (!writtenFiles.includes(filePath)) writtenFiles.push(filePath);
        }
        await execCommand('git', ['checkout', '-b', branch], cwd);
        await execCommand('git', ['add', filePath], cwd);
        await execCommand('git', ['commit', '-m', proposal.title], cwd);
        await execCommand('git', ['push', '-u', 'origin', branch], cwd);
        const { stdout } = await execCommand(
          'gh',
          ['pr', 'create', '--base', baseBranch, '--draft', '--title', proposal.title, '--body-file', filePath],
          cwd,
        );
        createdPrs.push({ slug: proposal.slug, branch, url: stdout.trim() });
      }
    }
  }

  return {
    discoveredAt,
    trainingRunId: latestRun?.runId ?? null,
    trainingSummary: latestRun?.summary ?? null,
    totalFindings: candidateProposals.length,
    proposals,
    writtenFiles,
    skippedDuplicates,
    createdPrs,
    ghAuthRequired,
  };
}
