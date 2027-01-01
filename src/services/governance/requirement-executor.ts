import { existsSync } from 'fs';
import { mkdir, symlink } from 'fs/promises';
import path from 'path';
import { runCommandAsync } from './github-cli';
import { countFileLines } from './ledger';
import { classifyPathTier } from './policy';
import { harvestWorktreeReport, type RequirementReportData } from './requirement-report';
import type { ChangeTier, RequirementJob } from './types';

export interface RequirementExecutionOutcome {
  ok: boolean;
  branchName: string;
  dualLoopRunId: string;
  changedFiles: string[];
  linesAdded: number;
  linesDeleted: number;
  lineCountsByFile?: Record<string, number>;
  commitSha?: string;
  pushedToRemote?: boolean;
  summary: string;
  beforeAfterMetrics: string[];
  verification: string[];
  verificationPassed: boolean;
  tokenInput?: number;
  tokenCachedInput?: number;
  tokenOutput?: number;
  tokenCostUsd?: number;
  githubPrNumber?: number;
  githubPrUrl?: string;
  errorMessage?: string;
  reportData?: RequirementReportData;
}

export type RequirementExecutor = (
  job: RequirementJob,
  ctx: { cwd: string; branchName: string; focusId: string | null; baseRef?: string },
) => Promise<RequirementExecutionOutcome>;

const EXCLUDED_WORKTREE_PREFIXES = [
  'node_modules/',
  'reports/dual-loop/',
  'reports/control-plane/',
  '.DS_Store',
];

function isExcludedArtifactPath(p: string): boolean {
  const norm = p.replace(/\\/g, '/').replace(/^\.\//, '');
  return (
    norm === 'node_modules' ||
    EXCLUDED_WORKTREE_PREFIXES.some(prefix => norm === prefix || norm.startsWith(prefix))
  );
}

/** 解析 `git -c core.quotepath=false status --porcelain -uall` 输出，完整收集修改与新建文件 */
export function parsePorcelainChangedFiles(porcelainOutput: string): {
  changedFiles: string[];
  untrackedFiles: string[];
} {
  const changedSet = new Set<string>();
  const untrackedSet = new Set<string>();

  for (const rawLine of porcelainOutput.split(/\r?\n/)) {
    if (rawLine.length < 4) continue;
    const status = rawLine.slice(0, 2);
    let filePath = rawLine.slice(3).trim();
    if (!filePath) continue;
    if (filePath.includes(' -> ')) {
      filePath = filePath.split(' -> ').pop()!.trim();
    }
    if (filePath.startsWith('"') && filePath.endsWith('"')) {
      filePath = filePath.slice(1, -1);
    }
    if (!filePath || isExcludedArtifactPath(filePath)) continue;
    changedSet.add(filePath);
    if (status === '??') {
      untrackedSet.add(filePath);
    }
  }

  return {
    changedFiles: [...changedSet],
    untrackedFiles: [...untrackedSet],
  };
}

/** 粗略识别需求所属子系统、建议允许路径与风险分级（Tier 3 绝对拦截，治理自身不可被 AI 修改） */
export function classifyRequirementIntent(input: {
  title: string;
  description: string;
  subsystem?: string;
  allowedPaths?: string[];
}): { subsystem: string; estimatedTier: ChangeTier; allowedPaths: string[]; tier3Reasons: string[] } {
  const combined = `${input.title}\n${input.description}`;
  const explicitPaths = (input.allowedPaths ?? []).map(p => p.trim()).filter(Boolean);
  const tier3Reasons: string[] = [];

  for (const p of explicitPaths) {
    const c = classifyPathTier(p);
    if (c.tier === 3) tier3Reasons.push(`${p}: ${c.reason}`);
  }

  if (
    /(?:实盘|直接|自动)下单|(?:绕过|关闭|禁用)[^\n]{0,6}风控|修改风控|改\s*PRINCIPLES|改\s*GOALS|修改治理门禁|修改\s*policy\.ts|修改\s*dual-loop|数据库迁移|删除表|切换\s*REAL|券商密钥|解锁密码/i.test(
      combined,
    )
  ) {
    tier3Reasons.push('需求涉及 Tier 3 红线（实盘交易/风控规则/治理门禁/数据库迁移/宪法/鉴权密钥），禁止自动化修改（P6）');
  }

  let subsystem = input.subsystem?.trim().toLowerCase() || '';
  if (!subsystem) {
    if (/新闻|快讯|过滤|rss|macro/i.test(combined)) subsystem = 'news';
    else if (/量化|回测|策略|模拟盘|quant/i.test(combined)) subsystem = 'quant';
    else if (/盘前|复盘|简报|日报|周报|report/i.test(combined)) subsystem = 'reporting';
    else if (/飞书|治理|早报|任务|控制|需求|github|pr/i.test(combined)) subsystem = 'governance';
    else if (/看板|页面|前端|ui|dashboard/i.test(combined)) subsystem = 'dashboard';
    else subsystem = 'general';
  }

  const defaultPathsBySubsystem: Record<string, string[]> = {
    news: ['src/services/news/**', 'tests/news-*.test.ts', 'docs/proposals/**'],
    quant: ['experiments/**', 'reports/**', 'src/services/quant/**', 'tests/**'],
    reporting: ['src/services/market-data/**', 'docs/proposals/**', 'tests/**'],
    governance: ['public/changes.*', 'docs/**', 'tests/governance*.test.ts'],
    dashboard: ['public/**', 'tests/**'],
    general: ['src/**', 'tests/**', 'docs/**'],
  };

  const allowedPaths =
    explicitPaths.length > 0
      ? explicitPaths
      : (defaultPathsBySubsystem[subsystem] ?? ['src/**', 'tests/**']);
  let estimatedTier: ChangeTier = 1;
  if (tier3Reasons.length > 0) {
    estimatedTier = 3;
  } else if (/调研|分析|研究|报告|提案|只读/i.test(combined) && !/修改代码|修复|新增功能|实现|重构/i.test(combined)) {
    estimatedTier = 0;
  } else if (/新功能|重构|架构|依赖|package\.json/i.test(combined)) {
    estimatedTier = 2;
  }

  return { subsystem, estimatedTier, allowedPaths, tier3Reasons };
}

/**
 * 默认异步非阻塞 Dual-Loop 需求执行器：
 * 全程使用 async child_process.spawn，绝不阻塞主进程事件循环；
 * 完整捕获修改 + 未跟踪新文件，在删除 worktree 前测量真实行数并走 Tier 3/Dual-Loop review 校验，再推送分支。
 */
export const defaultDualLoopExecutor: RequirementExecutor = async (job, { cwd, branchName, baseRef }) => {
  const cliPath = path.join(cwd, 'scripts', 'dual-loop', 'cli.mjs');
  const runId = `req-${job.id.replace(/^req-/, '')}`.slice(0, 64).toLowerCase().replace(/[^a-z0-9-]/g, '-');
  const worktreesDir = path.join(cwd, 'reports', 'control-plane', 'worktrees');
  const worktreePath = path.join(worktreesDir, runId);
  await mkdir(worktreesDir, { recursive: true });

  const cleanupWorktree = async () => {
    try {
      if (existsSync(worktreePath)) {
        await runCommandAsync('git', ['worktree', 'remove', '--force', worktreePath], { cwd, timeoutMs: 30_000 });
      }
      await runCommandAsync('git', ['worktree', 'prune'], { cwd, timeoutMs: 15_000 });
    } catch {
      // Best-effort cleanup
    }
  };

  try {
    await cleanupWorktree();
    const resolvedBase = baseRef && /^[0-9a-f]{7,40}$/i.test(baseRef) ? baseRef : 'HEAD';
    const addWt = await runCommandAsync(
      'git',
      ['worktree', 'add', '-B', branchName, worktreePath, resolvedBase],
      { cwd, timeoutMs: 30_000 },
    );
    if (!addWt.ok) {
      throw new Error(`git worktree add failed: ${(addWt.stderr || addWt.stdout).slice(0, 300)}`);
    }

    const srcNm = path.join(cwd, 'node_modules');
    const dstNm = path.join(worktreePath, 'node_modules');
    if (existsSync(srcNm) && !existsSync(dstNm)) {
      await symlink(srcNm, dstNm).catch(() => {});
    }

    const criteria =
      job.acceptanceCriteria.length > 0
        ? job.acceptanceCriteria
        : ['npx tsc --noEmit passes with 0 errors', 'All relevant Jest tests pass', 'No Tier 3 redline files modified'];

    const initArgs = [
      cliPath,
      'init',
      '--cwd', worktreePath,
      '--run-id', runId,
      '--goal', `[${job.id}] ${job.title}: ${job.description}`,
      '--sandbox', 'workspace-write',
      '--max-rounds', '2',
      ...job.allowedPaths.flatMap(p => ['--allowed-path', p]),
      ...criteria.flatMap(c => ['--criteria', c]),
    ];
    const initRes = await runCommandAsync('node', initArgs, { cwd: worktreePath, timeoutMs: 60_000 });
    if (!initRes.ok) {
      throw new Error(`dual-loop init failed: ${(initRes.stderr || initRes.stdout).slice(0, 400)}`);
    }

    const taskPrompt = [
      `实现用户需求 [${job.id}]：${job.title}`,
      '',
      '需求详情：',
      job.description,
      '',
      '约束与验收：',
      '- 严禁修改任何 Tier 3 红线文件（实盘交易、风控引擎、券商适配、鉴权、治理门禁、DB 迁移、PRINCIPLES/GOALS/AUTOMATION_REGISTRY）',
      '- 严禁直接执行 git commit 或 git push',
      '- 完成后必须运行 `npx tsc --noEmit` 与相关 Jest 单元测试并报告真实结果',
      '',
      '手机端汇报格式要求（非常重要，最终结果会直接推送到用户手机飞书，必须严格遵守三段式）：',
      '- 1. 先说结果：JSON `summary` 用通俗中文 2~3 句话先给结论（是否达标 / 建议采用还是不采用 / 关键数字），并在 `metrics` 填至少 2 条 Before → After 量化指标；',
      '- 2. 说清自己做了什么、改了什么代码：JSON `what_changed` 逐条列出每个核心代码/实验/测试文件的 `file`、`action`（新增/修改）和人话说明 `detail`（不要列 .sha256/.csv/.log）；',
      '- 3. 推荐下一步：JSON `next_steps` 必须给出 2~3 个具体可执行的下一轮迭代方案，每条含短标题 `title`（<=14字，做飞书按钮文案）、推荐理由 `rationale`、以及可直接自动跑下一轮的完整任务指令 `prompt`。',
      '- 4. 目标达成自评：JSON `goal_progress` 必须如实填写 `achieved`（是否已用真实数据达成用户目标）、`improved`（是否较上一轮/基准有实质提升）、`best_metric_summary`（1句话关键数据）、`reason`（判定依据）。',
    ].join('\n');

    const roundRes = await runCommandAsync(
      'node',
      [
        cliPath,
        'run-round',
        '--cwd', worktreePath,
        '--run-id', runId,
        '--task', taskPrompt,
        '--timeout-sec', '900',
      ],
      { cwd: worktreePath, timeoutMs: 930_000 },
    );
    if (!roundRes.ok) {
      throw new Error(`dual-loop run-round failed: ${(roundRes.stderr || roundRes.stdout).slice(0, 400)}`);
    }

    const statusRes = await runCommandAsync(
      'git',
      ['-c', 'core.quotepath=false', 'status', '--porcelain', '-uall'],
      { cwd: worktreePath, timeoutMs: 20_000 },
    );
    const { changedFiles, untrackedFiles } = parsePorcelainChangedFiles(statusRes.stdout);

    const numstatRes = await runCommandAsync('git', ['diff', '--numstat'], { cwd: worktreePath, timeoutMs: 20_000 });
    let linesAdded = 0;
    let linesDeleted = 0;
    for (const line of numstatRes.stdout.split(/\r?\n/).filter(Boolean)) {
      const [a, d] = line.split('\t');
      if (Number.isFinite(Number(a))) linesAdded += Number(a);
      if (Number.isFinite(Number(d))) linesDeleted += Number(d);
    }

    const lineCountsByFile: Record<string, number> = {};
    const untrackedSet = new Set(untrackedFiles);
    for (const f of changedFiles) {
      const lines = countFileLines(worktreePath, f);
      lineCountsByFile[f] = lines;
      if (untrackedSet.has(f)) {
        linesAdded += lines;
      }
    }

    const tier3Touched = changedFiles.filter(f => classifyPathTier(f).tier === 3);
    if (tier3Touched.length > 0) {
      return {
        ok: false,
        branchName,
        dualLoopRunId: runId,
        changedFiles,
        linesAdded,
        linesDeleted,
        lineCountsByFile,
        pushedToRemote: false,
        summary: `检测到禁止触碰的 Tier 3 红线文件：${tier3Touched.join(', ')}`,
        beforeAfterMetrics: ['tier3_precommit_check: BLOCKED'],
        verification: [`tier3-precommit-check: BLOCKED (${tier3Touched.join(', ')})`],
        verificationPassed: false,
        errorMessage: `Tier 3 redline files touched: ${tier3Touched.join(', ')}`,
      };
    }

    const tscRes = await runCommandAsync('npx', ['tsc', '--noEmit'], { cwd: worktreePath, timeoutMs: 120_000 });
    const verificationPassed = tscRes.ok;

    // Capture real tracked code diff BEFORE commit/worktree cleanup
    const codeDiffFiles = changedFiles.filter(f => /\.(ts|tsx|js|jsx|mjs|cjs|py|html|css|sql|sh)$/i.test(f) && !untrackedSet.has(f));
    const gitDiffRes = codeDiffFiles.length > 0
      ? await runCommandAsync('git', ['diff', '--', ...codeDiffFiles], { cwd: worktreePath, timeoutMs: 20_000 })
      : { stdout: '' };

    // Harvest Codex structured results, metrics, code diff, whatChanged & nextSteps BEFORE worktree cleanup
    const reportData = harvestWorktreeReport({
      worktreePath,
      hostCwd: cwd,
      jobId: job.id,
      jobTitle: job.title,
      runId,
      changedFiles,
      untrackedFiles,
      lineCountsByFile,
      gitDiffText: gitDiffRes.stdout,
      linesAdded,
      linesDeleted,
      tscPassed: verificationPassed,
    });
    const verification = [...reportData.verificationHighlights];

    if (changedFiles.length > 0) {
      await runCommandAsync(
        'node',
        [
          cliPath,
          'review',
          '--cwd', worktreePath,
          '--run-id', runId,
          '--verdict', verificationPassed ? 'approved' : 'changes_requested',
          '--summary', reportData.headline.slice(0, 240),
          '--command', 'npx tsc --noEmit',
          '--evidence', `tsc=${verificationPassed ? 'PASS' : 'FAIL'}; files=${changedFiles.length}`,
        ],
        { cwd: worktreePath, timeoutMs: 30_000 },
      );
    }

    let commitSha: string | undefined;
    let pushedToRemote = false;
    if (changedFiles.length > 0 && verificationPassed) {
      const addRes = await runCommandAsync('git', ['add', '-A', '--', ...changedFiles], { cwd: worktreePath, timeoutMs: 20_000 });
      if (!addRes.ok) {
        throw new Error(`git add failed: ${addRes.stderr}`);
      }
      const commitRes = await runCommandAsync(
        'git',
        ['commit', '-m', `feat(${job.subsystem}): ${job.title} [${job.id}]`],
        { cwd: worktreePath, timeoutMs: 30_000 },
      );
      if (!commitRes.ok) {
        throw new Error(`git commit failed: ${(commitRes.stderr || commitRes.stdout).slice(0, 300)}`);
      }
      const revRes = await runCommandAsync('git', ['rev-parse', 'HEAD'], { cwd: worktreePath, timeoutMs: 10_000 });
      commitSha = revRes.stdout.trim() || undefined;

      if (commitSha) {
        const pushRes = await runCommandAsync(
          'git',
          ['push', '-u', 'origin', branchName],
          { cwd: worktreePath, timeoutMs: 30_000 },
        );
        pushedToRemote = pushRes.ok;
      }
    }

    return {
      ok: verificationPassed && changedFiles.length > 0,
      branchName,
      dualLoopRunId: runId,
      changedFiles,
      linesAdded,
      linesDeleted,
      lineCountsByFile,
      commitSha,
      pushedToRemote,
      summary: reportData.headline,
      beforeAfterMetrics: reportData.beforeAfterMetrics,
      verification,
      verificationPassed,
      tokenInput: reportData.tokenInput,
      tokenCachedInput: reportData.tokenCachedInput,
      tokenOutput: reportData.tokenOutput,
      tokenCostUsd: reportData.tokenCostUsd,
      errorMessage: verificationPassed ? undefined : (tscRes.stderr || tscRes.stdout || 'tsc failed').slice(0, 400),
      reportData,
    };
  } finally {
    await cleanupWorktree();
  }
};
