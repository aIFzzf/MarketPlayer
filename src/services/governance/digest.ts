import { mkdirSync, writeFileSync } from 'fs';
import path from 'path';
import { collectRepoHealth, listChangeCards, listRecentCommits } from './ledger';
import { loadAutomationRegistry } from './policy';
import type { DailyDigestReport, SubsystemDigestGroup } from './types';

export interface BuildDigestOptions {
  date?: string;
  ref?: string;
  sinceRef?: string;
  includeExternalProbe?: boolean;
  homeDir?: string;
}

export function buildDailyDigest(cwd: string, options: BuildDigestOptions = {}): DailyDigestReport {
  const date = options.date ?? new Date().toISOString().slice(0, 10);
  const generatedAt = new Date().toISOString();
  const registry = loadAutomationRegistry(cwd);
  const health = collectRepoHealth(cwd, {
    ref: options.ref,
    includeExternalProbe: options.includeExternalProbe,
    homeDir: options.homeDir,
  });

  const dayCards = listChangeCards(cwd, date);
  const allPendingCards = listChangeCards(cwd).filter(c => c.status === 'pending_review');
  const cardCommitShas = new Set(dayCards.map(c => c.commitSha).filter(Boolean) as string[]);

  const recentCommits = listRecentCommits(cwd, {
    refRange: options.sinceRef ? `${options.sinceRef}..${options.ref ?? 'HEAD'}` : undefined,
    since: '24 hours ago',
    limit: 30,
  });
  const uncardedCommits = recentCommits.filter(commit => !cardCommitShas.has(commit.sha));

  const needsDecision: DailyDigestReport['needsDecision'] = [];

  for (const card of allPendingCards) {
    if (card.tier >= 2) {
      needsDecision.push({
        kind: 'card',
        severity: card.tier === 3 ? 'red' : 'yellow',
        title: `[Tier ${card.tier} 待拍板 · ${card.subsystem}] ${card.summary}`,
        detail: `来源：${card.automationId}｜原则：${card.principleIds.join(', ') || '-'}｜文件数：${card.files.length}`,
        actionHint: '在 /dashboard/changes.html 或 CLI 批复 approved / rejected',
        refId: `${card.date}/${card.id}`,
      });
    }
  }

  for (const hotspot of health.hotspots7d) {
    needsDecision.push({
      kind: 'hotspot',
      severity: 'red',
      title: `[热区熔断] ${hotspot.file}`,
      detail: `7 天内修改 ${hotspot.commits7d} 次，当前 ${hotspot.lineCount} 行（触发 P2 熔断）`,
      actionHint: '暂停追加补丁，批复规则数据化/架构收敛提案',
      refId: hotspot.file,
    });
  }

  for (const oversized of health.oversizedFiles.filter(f => f.level === 'block')) {
    if (health.hotspots7d.some(h => h.file === oversized.file)) continue;
    needsDecision.push({
      kind: 'hotspot',
      severity: 'yellow',
      title: `[超大文件红线] ${oversized.file}`,
      detail: `当前 ${oversized.lineCount} 行，超过 ${registry.defaults.fileLineBlockThreshold} 行硬上限`,
      actionHint: '下周架构保洁日安排拆分',
      refId: oversized.file,
    });
  }

  for (const item of health.automations.attentionItems) {
    if (item.status === 'broken' || item.status === 'needs_retire') {
      needsDecision.push({
        kind: 'automation',
        severity: item.status === 'broken' ? 'red' : 'yellow',
        title: `[自动化异常 · ${item.status}] ${item.name}`,
        detail: item.auditNotes ?? `任务 ID：${item.id}`,
        actionHint: '运行 npm run gov:cleanup-plan 复核并停用/迁移',
        refId: item.id,
      });
    }
  }

  const groupMap = new Map<string, SubsystemDigestGroup>();
  for (const card of dayCards) {
    const existing = groupMap.get(card.subsystem) ?? {
      subsystem: card.subsystem,
      cards: [],
      totalAdded: 0,
      totalDeleted: 0,
    };
    existing.cards.push(card);
    existing.totalAdded += card.linesAdded;
    existing.totalDeleted += card.linesDeleted;
    groupMap.set(card.subsystem, existing);
  }
  const subsystemGroups = [...groupMap.values()].sort((a, b) => a.subsystem.localeCompare(b.subsystem));

  const mdLines: string[] = [
    `# MarketPlayer 系统进化早报 · ${date}`,
    '',
    `> 生成时间：${generatedAt} ｜ 当前分支：\`${health.branch}\` ｜ 预计阅读耗时：3 分钟`,
    '',
    `## 🔴 需要你拍板的事项（${needsDecision.length} 项）`,
    '',
  ];

  if (needsDecision.length === 0) {
    mdLines.push('- ✅ 今日无待拍板红黄灯事项。', '');
  } else {
    for (const item of needsDecision) {
      const icon = item.severity === 'red' ? '🔴' : '🟡';
      mdLines.push(`- ${icon} **${item.title}**`, `  - ${item.detail}`, `  - 建议动作：${item.actionHint}`);
    }
    mdLines.push('');
  }

  mdLines.push(`## 🟡 过去 24h 变更摘要（${dayCards.length} 张 Change Card）`, '');
  if (subsystemGroups.length === 0) {
    mdLines.push('- 当日暂无已登记的 Change Card。', '');
  } else {
    for (const group of subsystemGroups) {
      mdLines.push(
        `### [${group.subsystem}] ${group.cards.length} 项（+${group.totalAdded} / -${group.totalDeleted} 行）`,
      );
      for (const card of group.cards) {
        const metricText = card.beforeAfterMetrics[0] ? `｜指标：${card.beforeAfterMetrics[0]}` : '';
        mdLines.push(
          `- **[Tier ${card.tier} · ${card.status}]** ${card.summary}${metricText}｜回滚：\`${card.rollbackCmd}\``,
        );
      }
      mdLines.push('');
    }
  }

  if (uncardedCommits.length > 0) {
    mdLines.push(`### ⚠️ 未绑定 Change Card 的近期提交（${uncardedCommits.length} 条）`, '');
    for (const commit of uncardedCommits.slice(0, 12)) {
      mdLines.push(`- \`${commit.sha}\` (${commit.date}) ${commit.subject}`);
    }
    if (uncardedCommits.length > 12) {
      mdLines.push(`- _... 另有 ${uncardedCommits.length - 12} 条提交未展开_`);
    }
    mdLines.push('');
  }

  mdLines.push(
    '## 🟢 系统可维护性护栏快照（GOALS.md）',
    '',
    `- **分支数量**：本地 \`${health.localBranches}\`（上限 ${registry.defaults.maxLocalBranches}）${health.guardrails.localBranchesOk ? '✅' : '⚠️'} ｜ 远端 \`${health.remoteBranches}\``,
    `- **活跃 Worktree**：\`${health.worktrees}\`（上限 ${registry.defaults.maxWorktrees}）${health.guardrails.worktreesOk ? '✅' : '⚠️'}`,
    `- **工作区脏状态**：已修改 \`${health.dirtyFiles}\` ｜ 未跟踪 \`${health.untrackedFiles}\``,
    `- **超大生产文件**：红线(>1200行) \`${health.oversizedFiles.filter(f => f.level === 'block').length}\` ｜ 预警(>800行) \`${health.oversizedFiles.filter(f => f.level === 'warn').length}\``,
    `- **自动化总表**：共 \`${health.automations.total}\` 项（正常 ${health.automations.active} / 暂停 ${health.automations.paused} / 异常 ${health.automations.broken} / 待下线 ${health.automations.needsRetire}）`,
    '',
  );

  const markdown = mdLines.join('\n');

  const feishuLines: string[] = [
    `**🔴 待你拍板（${needsDecision.length} 项）**`,
    ...(needsDecision.length === 0
      ? ['- ✅ 今日无待拍板事项']
      : needsDecision.slice(0, 5).map(item => `- ${item.title}：${item.detail}`)),
    '',
    `**🟡 当日变更卡片（${dayCards.length} 项）**`,
    ...(subsystemGroups.length === 0
      ? ['- 当日无新增 Change Card']
      : subsystemGroups.map(
          g => `- [${g.subsystem}] ${g.cards.length} 项 (+${g.totalAdded}/-${g.totalDeleted})：${g.cards.map(c => c.summary).join('；')}`,
        )),
    '',
    `**🟢 护栏快照**`,
    `- 分支：${health.localBranches}/${registry.defaults.maxLocalBranches} ｜ Worktree：${health.worktrees}/${registry.defaults.maxWorktrees} ｜ 超大文件：${health.oversizedFiles.filter(f => f.level === 'block').length}`,
    `- 自动化：正常 ${health.automations.active}/${health.automations.total}（异常 ${health.automations.broken}，待下线 ${health.automations.needsRetire}）`,
    '- 详情与一键审批：打开本地 `/dashboard/changes.html`',
  ];

  return {
    date,
    generatedAt,
    needsDecision,
    subsystemGroups,
    uncardedCommits,
    health,
    markdown,
    feishuTitle: `MarketPlayer 系统进化早报 · ${date}`,
    feishuMarkdown: feishuLines.join('\n'),
  };
}

export function writeDailyDigest(cwd: string, report: DailyDigestReport): string {
  const outDir = path.join(cwd, 'docs', 'changelog');
  mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, `${report.date}-digest.md`);
  writeFileSync(outPath, report.markdown, 'utf8');
  return outPath;
}

export async function sendDailyDigestToFeishu(
  report: DailyDigestReport,
  options: { webhookUrl?: string; fetchImpl?: typeof fetch } = {},
): Promise<boolean> {
  const webhookUrl = (options.webhookUrl ?? process.env.FEISHU_WEBHOOK ?? '').trim();
  if (!webhookUrl) return false;

  const hasRed = report.needsDecision.some(item => item.severity === 'red');
  const color = hasRed ? 'red' : report.needsDecision.length > 0 ? 'yellow' : 'green';
  const card = {
    config: { wide_screen_mode: true },
    elements: [
      { tag: 'div', text: { tag: 'lark_md', content: `**${report.feishuTitle}**` } },
      { tag: 'div', text: { tag: 'lark_md', content: report.feishuMarkdown } },
    ],
    header: { title: { tag: 'plain_text', content: report.feishuTitle }, color },
  };

  try {
    const fetchFn = options.fetchImpl ?? fetch;
    const response = await fetchFn(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ msg_type: 'interactive', card: JSON.stringify(card) }),
    });
    return response.ok;
  } catch {
    return false;
  }
}
