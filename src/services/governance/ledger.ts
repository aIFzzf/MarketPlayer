import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import {
  isProductionCodePath,
  loadAutomationRegistry,
  normalizeRepoPath,
} from './policy';
import type {
  ChangeCard,
  ChangeCardStatus,
  ChurnHotspotEntry,
  CleanupPlanReport,
  ExternalSchedulerAudit,
  OversizedFileEntry,
  RepoHealthSnapshot,
  UncardedCommitSummary,
} from './types';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CARD_ID_RE = /^[a-z0-9][a-z0-9-]{2,79}$/;

function safeGit(args: string[], cwd: string): string {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

export function getCardsDir(cwd: string, date: string): string {
  if (!DATE_RE.test(date)) {
    throw new RangeError(`Invalid date format: ${date}`);
  }
  return path.join(cwd, 'docs', 'changelog', 'cards', date);
}

export function getDailyChangelogPath(cwd: string, date: string): string {
  if (!DATE_RE.test(date)) {
    throw new RangeError(`Invalid date format: ${date}`);
  }
  return path.join(cwd, 'docs', 'changelog', `${date}.md`);
}

export function listChangeCards(cwd: string, date?: string): ChangeCard[] {
  const baseDir = path.join(cwd, 'docs', 'changelog', 'cards');
  if (!existsSync(baseDir)) return [];

  const dates = date
    ? (DATE_RE.test(date) ? [date] : [])
    : readdirSync(baseDir)
        .filter(entry => DATE_RE.test(entry))
        .sort()
        .reverse();

  const cards: ChangeCard[] = [];
  for (const day of dates) {
    const dayDir = path.join(baseDir, day);
    if (!existsSync(dayDir)) continue;
    for (const file of readdirSync(dayDir).sort()) {
      if (!file.endsWith('.json')) continue;
      try {
        const parsed = JSON.parse(readFileSync(path.join(dayDir, file), 'utf8')) as ChangeCard;
        cards.push(parsed);
      } catch {
        // Ignore malformed card files rather than crashing the ledger reader
      }
    }
  }
  return cards.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function renderDailyChangelogMarkdown(date: string, cards: ChangeCard[]): string {
  const sorted = [...cards].sort((a, b) => a.subsystem.localeCompare(b.subsystem) || a.createdAt.localeCompare(b.createdAt));
  const lines: string[] = [
    `# MarketPlayer 变更账本 · ${date}`,
    '',
    `> 共记录 **${sorted.length}** 张 Change Card（按子系统分组，3 分钟可读）。`,
    '',
  ];

  if (sorted.length === 0) {
    lines.push('_当日暂无自动化变更卡片记录。_', '');
    return lines.join('\n');
  }

  const bySubsystem = new Map<string, ChangeCard[]>();
  for (const card of sorted) {
    const list = bySubsystem.get(card.subsystem) ?? [];
    list.push(card);
    bySubsystem.set(card.subsystem, list);
  }

  for (const [subsystem, group] of bySubsystem.entries()) {
    lines.push(`## 子系统：${subsystem}（${group.length} 项）`, '');
    for (const card of group) {
      const badge =
        card.status === 'approved' || card.status === 'auto_merged'
          ? '✅'
          : card.status === 'rejected' || card.status === 'reverted'
            ? '⛔'
            : '🟡';
      lines.push(
        `### ${badge} [Tier ${card.tier}] ${card.summary}`,
        '',
        `- **Card ID**：\`${card.id}\` ｜ **状态**：\`${card.status}\` ｜ **来源**：\`${card.automationId}\``,
        `- **动机**：${card.motivation}`,
        `- **影响文件**（+${card.linesAdded} / -${card.linesDeleted}）：${card.files.map(f => `\`${f}\``).join(', ')}`,
        `- **原则与目标**：${card.principleIds.join(', ') || '-'} ｜ ${card.goalIds.join(', ') || '-'}`,
        `- **指标与护栏**：${card.beforeAfterMetrics.join('；') || '待补充'}`,
        `- **验证记录**：${card.verification.join('；') || '无'}`,
        `- **一键回滚**：\`${card.rollbackCmd}\``,
      );
      if (card.decisionNote) {
        lines.push(`- **人工批注**（${card.decidedAt ?? ''}）：${card.decisionNote}`);
      }
      lines.push('');
    }
  }

  return lines.join('\n');
}

export function saveChangeCard(cwd: string, card: ChangeCard): { cardPath: string; changelogPath: string } {
  if (!CARD_ID_RE.test(card.id)) {
    throw new RangeError(`Invalid card id: ${card.id}`);
  }
  const dayDir = getCardsDir(cwd, card.date);
  mkdirSync(dayDir, { recursive: true });
  const cardPath = path.join(dayDir, `${card.id}.json`);
  writeFileSync(cardPath, JSON.stringify(card, null, 2) + '\n', 'utf8');

  const dayCards = listChangeCards(cwd, card.date);
  const changelogPath = getDailyChangelogPath(cwd, card.date);
  writeFileSync(changelogPath, renderDailyChangelogMarkdown(card.date, dayCards), 'utf8');
  return { cardPath, changelogPath };
}

export function updateCardDecision(
  cwd: string,
  date: string,
  id: string,
  status: Extract<ChangeCardStatus, 'approved' | 'rejected' | 'reverted'>,
  decisionNote?: string,
  meta?: { decidedBy?: string; decisionId?: string },
): ChangeCard | null {
  if (!DATE_RE.test(date) || !CARD_ID_RE.test(id)) {
    throw new RangeError('Invalid card date or id');
  }
  const cardPath = path.join(getCardsDir(cwd, date), `${id}.json`);
  if (!existsSync(cardPath)) return null;

  const existing = JSON.parse(readFileSync(cardPath, 'utf8')) as ChangeCard;
  const updated: ChangeCard = {
    ...existing,
    status,
    decidedAt: new Date().toISOString(),
    decidedBy: meta?.decidedBy ?? existing.decidedBy,
    decisionId: meta?.decisionId ?? existing.decisionId,
    decisionNote: decisionNote?.trim() || existing.decisionNote,
  };
  saveChangeCard(cwd, updated);
  return updated;
}

export function countFileLines(cwd: string, relFile: string): number {
  const absPath = path.join(cwd, relFile);
  if (!existsSync(absPath)) return 0;
  try {
    const stat = statSync(absPath);
    if (!stat.isFile()) return 0;
    const text = readFileSync(absPath, 'utf8');
    if (!text) return 0;
    return text.split(/\r?\n/).length;
  } catch {
    return 0;
  }
}

export function collectGitChurn7d(cwd: string, ref = 'HEAD'): Record<string, number> {
  const out = safeGit(['log', '--since=7 days ago', '--no-merges', '--name-only', '--pretty=format:', ref], cwd);
  const counts: Record<string, number> = {};
  if (!out) return counts;
  for (const line of out.split(/\r?\n/)) {
    const file = normalizeRepoPath(line.trim());
    if (!file) continue;
    counts[file] = (counts[file] ?? 0) + 1;
  }
  return counts;
}

function walkProductionFiles(cwd: string, relDir: string, acc: string[]): void {
  const absDir = path.join(cwd, relDir);
  if (!existsSync(absDir)) return;
  for (const entry of readdirSync(absDir)) {
    const relPath = path.join(relDir, entry);
    const absPath = path.join(cwd, relPath);
    let stat;
    try {
      stat = statSync(absPath);
    } catch {
      continue;
    }
    if (stat.isDirectory()) {
      if (entry === 'node_modules' || entry === 'dist' || entry.startsWith('.')) continue;
      walkProductionFiles(cwd, relPath, acc);
    } else if (isProductionCodePath(relPath)) {
      acc.push(normalizeRepoPath(relPath));
    }
  }
}

export function probeExternalSchedulers(homeDir = os.homedir(), cwd?: string): ExternalSchedulerAudit {
  const legacyLaunchAgents: string[] = [];
  const launchAgentsDir = path.join(homeDir, 'Library', 'LaunchAgents');
  if (existsSync(launchAgentsDir)) {
    try {
      for (const file of readdirSync(launchAgentsDir)) {
        if (!file.endsWith('.plist')) continue;
        if (!file.startsWith('com.marketplayer.') && file !== 'ai.openclaw.gateway.plist') continue;
        const full = path.join(launchAgentsDir, file);
        const content = readFileSync(full, 'utf8');
        if (file === 'ai.openclaw.gateway.plist' || content.includes('.openclaw/workspace/MarketPlayer')) {
          legacyLaunchAgents.push(full);
        }
      }
    } catch {
      // Ignore permission errors in restricted environments
    }
  }

  const failingOpenClawJobs: ExternalSchedulerAudit['failingOpenClawJobs'] = [];
  const openClawPath = path.join(homeDir, '.openclaw', 'cron', 'jobs.json');
  if (existsSync(openClawPath)) {
    try {
      const parsed = JSON.parse(readFileSync(openClawPath, 'utf8')) as {
        jobs?: Array<{
          name?: string;
          enabled?: boolean;
          schedule?: { expr?: string };
          state?: { consecutiveErrors?: number; lastRunStatus?: string };
        }>;
      };
      for (const job of parsed.jobs ?? []) {
        const errors = job.state?.consecutiveErrors ?? 0;
        if (job.enabled !== false && (errors >= 3 || job.state?.lastRunStatus === 'error')) {
          failingOpenClawJobs.push({
            name: job.name ?? 'unnamed-job',
            consecutiveErrors: errors,
            schedule: job.schedule?.expr,
          });
        }
      }
    } catch {
      // Ignore unreadable external cron file
    }
  }

  // Probe unregistered Antigravity sidecars that target MarketPlayer
  const unregisteredSidecars: string[] = [];
  const sidecarsDir = path.join(homeDir, '.gemini', 'config', 'sidecars');
  const registry = cwd ? loadAutomationRegistry(cwd) : null;
  if (existsSync(sidecarsDir)) {
    try {
      for (const entry of readdirSync(sidecarsDir)) {
        const sidecarFile = path.join(sidecarsDir, entry, 'sidecar.json');
        if (!existsSync(sidecarFile)) continue;
        const content = readFileSync(sidecarFile, 'utf8');
        if (!/marketplayer/i.test(entry) && !/marketplayer/i.test(content)) continue;
        const registered = registry?.automations.some(
          a => a.id === entry || a.entryPoint.includes(entry),
        );
        if (!registered) {
          unregisteredSidecars.push(entry);
        }
      }
    } catch {
      // Ignore restricted filesystem
    }
  }

  // Check active registry entries whose local/home file entryPoints are missing
  const missingEntryPoints: Array<{ id: string; entryPoint: string }> = [];
  if (registry && cwd) {
    for (const auto of registry.automations) {
      if (auto.status !== 'active') continue;
      const ep = auto.entryPoint.trim();
      if (!ep || ep.startsWith('npm ') || ep.includes('(')) continue;
      const resolved = ep.startsWith('~/')
        ? path.join(homeDir, ep.slice(2))
        : path.isAbsolute(ep)
          ? ep
          : path.join(cwd, ep);
      if (!existsSync(resolved)) {
        missingEntryPoints.push({ id: auto.id, entryPoint: ep });
      }
    }
  }

  return { legacyLaunchAgents, failingOpenClawJobs, unregisteredSidecars, missingEntryPoints };
}

export function collectRepoHealth(
  cwd: string,
  options: { ref?: string; includeExternalProbe?: boolean; homeDir?: string } = {},
): RepoHealthSnapshot {
  const registry = loadAutomationRegistry(cwd);
  const defaults = registry.defaults;
  const ref = options.ref ?? 'HEAD';

  const branch = safeGit(['rev-parse', '--abbrev-ref', 'HEAD'], cwd) || 'unknown';
  const localBranchLines = safeGit(['for-each-ref', '--format=%(refname:short)', 'refs/heads/'], cwd)
    .split(/\r?\n/)
    .filter(Boolean);
  const remoteBranchLines = safeGit(['for-each-ref', '--format=%(refname:short)', 'refs/remotes/origin/'], cwd)
    .split(/\r?\n/)
    .filter(Boolean);
  const worktreeLines = safeGit(['worktree', 'list', '--porcelain'], cwd)
    .split(/\r?\n/)
    .filter(line => line.startsWith('worktree '));
  const statusLines = safeGit(['status', '--porcelain', '-uall'], cwd)
    .split(/\r?\n/)
    .filter(Boolean);

  let untrackedFiles = 0;
  let dirtyFiles = 0;
  for (const line of statusLines) {
    if (line.startsWith('??')) untrackedFiles++;
    else dirtyFiles++;
  }

  const prodFiles: string[] = [];
  walkProductionFiles(cwd, 'src', prodFiles);
  walkProductionFiles(cwd, 'public/js', prodFiles);

  const oversizedFiles: OversizedFileEntry[] = [];
  const lineCountMap: Record<string, number> = {};
  for (const file of prodFiles) {
    const lineCount = countFileLines(cwd, file);
    lineCountMap[file] = lineCount;
    if (lineCount > defaults.fileLineBlockThreshold) {
      oversizedFiles.push({ file, lineCount, level: 'block' });
    } else if (lineCount > defaults.fileLineWarnThreshold) {
      oversizedFiles.push({ file, lineCount, level: 'warn' });
    }
  }
  oversizedFiles.sort((a, b) => b.lineCount - a.lineCount);

  const churn7d = collectGitChurn7d(cwd, ref);
  const hotspots7d: ChurnHotspotEntry[] = [];
  for (const [file, commits7d] of Object.entries(churn7d)) {
    if (!isProductionCodePath(file)) continue;
    if (commits7d >= defaults.hotspot7dCommitThreshold) {
      hotspots7d.push({
        file,
        commits7d,
        lineCount: lineCountMap[file] ?? countFileLines(cwd, file),
      });
    }
  }
  hotspots7d.sort((a, b) => b.commits7d - a.commits7d);

  const active = registry.automations.filter(a => a.status === 'active').length;
  const paused = registry.automations.filter(a => a.status === 'paused').length;
  const broken = registry.automations.filter(a => a.status === 'broken').length;
  const needsRetire = registry.automations.filter(a => a.status === 'needs_retire').length;
  const attentionItems = registry.automations
    .filter(a => a.status !== 'active')
    .map(a => ({ id: a.id, name: a.name, status: a.status, auditNotes: a.auditNotes }));

  const externalAudit = options.includeExternalProbe ? probeExternalSchedulers(options.homeDir, cwd) : undefined;

  return {
    collectedAt: new Date().toISOString(),
    branch,
    localBranches: localBranchLines.length,
    remoteBranches: remoteBranchLines.length,
    worktrees: worktreeLines.length,
    dirtyFiles,
    untrackedFiles,
    oversizedFiles,
    hotspots7d,
    automations: {
      total: registry.automations.length,
      active,
      paused,
      broken,
      needsRetire,
      attentionItems,
    },
    guardrails: {
      localBranchesOk: localBranchLines.length <= defaults.maxLocalBranches,
      worktreesOk: worktreeLines.length <= defaults.maxWorktrees,
      noHardOversizedFiles: oversizedFiles.every(f => f.level !== 'block'),
      noUnresolvedHotspots: hotspots7d.length === 0,
      automationsHealthy: broken === 0 && needsRetire === 0,
    },
    externalAudit,
  };
}

export function listRecentCommits(
  cwd: string,
  options: { since?: string; refRange?: string; limit?: number } = {},
): UncardedCommitSummary[] {
  const args = ['log', '--no-merges', `--max-count=${options.limit ?? 30}`, '--format=%h\t%ad\t%s', '--date=short'];
  if (options.refRange) {
    args.push(options.refRange);
  } else {
    args.push(`--since=${options.since ?? '24 hours ago'}`);
  }
  const out = safeGit(args, cwd);
  if (!out) return [];
  return out
    .split(/\r?\n/)
    .filter(Boolean)
    .map(line => {
      const [sha = '', date = '', ...rest] = line.split('\t');
      return { sha, date, subject: rest.join('\t') };
    });
}

export function buildCleanupPlan(
  cwd: string,
  options: { baseBranch?: string; includeExternalProbe?: boolean; homeDir?: string } = {},
): CleanupPlanReport {
  const baseBranch = options.baseBranch ?? 'main';
  const mergedLocalBranches = safeGit(['branch', '--merged', baseBranch, '--format=%(refname:short)'], cwd)
    .split(/\r?\n/)
    .map(b => b.trim())
    .filter(b => b && b !== baseBranch && b !== 'v2-refactor' && !b.startsWith('*'));

  const wtRaw = safeGit(['worktree', 'list', '--porcelain'], cwd);
  const staleWorktrees: Array<{ path: string; branch: string }> = [];
  let currentPath = '';
  let currentBranch = '';
  for (const line of wtRaw.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      currentPath = line.slice('worktree '.length).trim();
      currentBranch = '';
    } else if (line.startsWith('branch refs/heads/')) {
      currentBranch = line.slice('branch refs/heads/'.length).trim();
    } else if (line === '' && currentPath) {
      if (
        currentPath.includes('/.worktrees/') ||
        currentPath.includes('/tmp/pr-') ||
        currentPath.includes('/subagent-')
      ) {
        staleWorktrees.push({ path: currentPath, branch: currentBranch || 'detached' });
      }
      currentPath = '';
      currentBranch = '';
    }
  }
  if (
    currentPath &&
    (currentPath.includes('/.worktrees/') ||
      currentPath.includes('/tmp/pr-') ||
      currentPath.includes('/subagent-'))
  ) {
    staleWorktrees.push({ path: currentPath, branch: currentBranch || 'detached' });
  }

  const external = options.includeExternalProbe
    ? probeExternalSchedulers(options.homeDir)
    : { legacyLaunchAgents: [], failingOpenClawJobs: [] };

  const commands: string[] = [];
  for (const plist of external.legacyLaunchAgents) {
    commands.push(`launchctl unload "${plist}" && mv "${plist}" "${plist}.retired"`);
  }
  if (mergedLocalBranches.length > 0) {
    commands.push(
      `# 批量删除已合入 ${baseBranch} 的本地分支（共 ${mergedLocalBranches.length} 个，请先复核列表）`,
      ...mergedLocalBranches.slice(0, 10).map(b => `git branch -d "${b}"`),
    );
    if (mergedLocalBranches.length > 10) {
      commands.push(`# ... 另有 ${mergedLocalBranches.length - 10} 个已合入分支`);
    }
  }
  if (staleWorktrees.length > 0) {
    commands.push(
      `# 清理历史临时 worktree（共 ${staleWorktrees.length} 个）`,
      ...staleWorktrees.slice(0, 10).map(w => `git worktree remove "${w.path}"`),
      'git worktree prune',
    );
  }

  const mdLines = [
    '# MarketPlayer 仓库与僵尸任务清理预案（只读生成，需人工确认执行）',
    '',
    `- 已合入 \`${baseBranch}\` 的可删除本地分支：**${mergedLocalBranches.length}** 个`,
    `- 历史临时 / 子代理 worktree：**${staleWorktrees.length}** 个`,
    `- 指向旧目录的 LaunchAgents：**${external.legacyLaunchAgents.length}** 个`,
    `- 连续报错的 OpenClaw 定时任务：**${external.failingOpenClawJobs.length}** 个`,
    '',
  ];

  if (external.failingOpenClawJobs.length > 0) {
    mdLines.push('## 连续报错的 OpenClaw 任务（建议逐项停用或迁移）', '');
    for (const job of external.failingOpenClawJobs) {
      mdLines.push(`- **${job.name}**：连续失败 \`${job.consecutiveErrors}\` 次`);
    }
    mdLines.push('');
  }

  if (commands.length > 0) {
    mdLines.push('## 建议清理命令（复核后手动执行）', '', '```bash', ...commands, '```', '');
  } else {
    mdLines.push('_未发现需要立即清理的历史遗留项。_', '');
  }

  return {
    generatedAt: new Date().toISOString(),
    mergedLocalBranches,
    staleWorktrees,
    legacyLaunchAgents: external.legacyLaunchAgents,
    failingOpenClawJobs: external.failingOpenClawJobs.map(j => ({
      name: j.name,
      consecutiveErrors: j.consecutiveErrors,
    })),
    commands,
    markdown: mdLines.join('\n'),
  };
}
