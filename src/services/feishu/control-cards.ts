import crypto from 'crypto';
import { config } from '../../config';
import {
  classifyChangedFilesForReport,
  formatMarkdownForFeishu,
  type RequirementCodeChangeItem,
  type RequirementFileGroups,
  type RequirementMetricItem,
  type RequirementNextStepItem,
} from '../governance/requirement-report';
import type { IterationGoal } from '../governance/goal-store';
import type {
  AutomationRunRecord,
  ChangeCard,
  DailyDigestReport,
  IterationFocus,
  RequirementJob,
} from '../governance/types';

export interface SignedActionPayload {
  domain: 'governance';
  actionId: string;
  actionType: string;
  targetId: string;
  targetHash?: string;
  expiresAt: number; // epoch ms
  sig: string;
  extra?: Record<string, string>;
}

const OPS_TTL_MS = 5 * 60_000;
const APPROVAL_TTL_MS = 2 * 60 * 60_000;

function getSigningKey(): string {
  const explicit = (process.env.FEISHU_CARD_SIGNING_SECRET ?? config.FEISHU_CARD_SIGNING_SECRET)?.trim();
  if (explicit) return explicit;
  return crypto.createHash('sha256').update(`mp-feishu-card:${config.JWT_SECRET}`).digest('hex');
}

function canonicalizeExtra(extra?: Record<string, string>): string {
  if (!extra) return '';
  const keys = Object.keys(extra).sort();
  if (keys.length === 0) return '';
  return JSON.stringify(keys.map(k => [k, String(extra[k])]));
}

export function computeCardSignature(parts: {
  actionId: string;
  actionType: string;
  targetId: string;
  targetHash?: string;
  expiresAt: number;
  extra?: Record<string, string>;
}): string {
  const base = [
    parts.actionId,
    parts.actionType,
    parts.targetId,
    parts.targetHash ?? '',
    String(parts.expiresAt),
    canonicalizeExtra(parts.extra),
  ].join('|');
  return crypto.createHmac('sha256', getSigningKey()).update(base).digest('hex').slice(0, 32);
}

export function signGovernanceAction(params: {
  actionType: string;
  targetId: string;
  targetHash?: string;
  ttlMs?: number;
  extra?: Record<string, string>;
}): SignedActionPayload {
  const actionId = `act-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
  const isApproval = /approve|reject|rollback|focus_apply|req_/i.test(params.actionType);
  const ttlMs = params.ttlMs ?? (isApproval ? APPROVAL_TTL_MS : OPS_TTL_MS);
  const expiresAt = Date.now() + ttlMs;
  const sig = computeCardSignature({
    actionId,
    actionType: params.actionType,
    targetId: params.targetId,
    targetHash: params.targetHash,
    expiresAt,
    extra: params.extra,
  });
  return {
    domain: 'governance',
    actionId,
    actionType: params.actionType,
    targetId: params.targetId,
    targetHash: params.targetHash,
    expiresAt,
    sig,
    extra: params.extra,
  };
}

export function verifyGovernanceAction(raw: Record<string, unknown>, nowMs = Date.now()): {
  ok: boolean;
  reason?: 'INVALID_PAYLOAD' | 'INVALID_SIGNATURE' | 'EXPIRED';
  payload?: SignedActionPayload;
} {
  if (
    raw?.domain !== 'governance' ||
    typeof raw.actionId !== 'string' ||
    typeof raw.actionType !== 'string' ||
    typeof raw.targetId !== 'string' ||
    typeof raw.sig !== 'string'
  ) {
    return { ok: false, reason: 'INVALID_PAYLOAD' };
  }
  const expiresAt = Number(raw.expiresAt);
  if (!Number.isFinite(expiresAt)) {
    return { ok: false, reason: 'INVALID_PAYLOAD' };
  }
  let extra: Record<string, string> | undefined;
  if (raw.extra !== undefined) {
    if (typeof raw.extra !== 'object' || raw.extra === null || Array.isArray(raw.extra)) {
      return { ok: false, reason: 'INVALID_PAYLOAD' };
    }
    extra = {};
    for (const [k, v] of Object.entries(raw.extra as Record<string, unknown>)) {
      if (typeof v !== 'string') {
        return { ok: false, reason: 'INVALID_PAYLOAD' };
      }
      extra[k] = v;
    }
  }
  const targetHash = typeof raw.targetHash === 'string' ? raw.targetHash : undefined;
  const expected = computeCardSignature({
    actionId: raw.actionId,
    actionType: raw.actionType,
    targetId: raw.targetId,
    targetHash,
    expiresAt,
    extra,
  });
  const a = Buffer.from(raw.sig, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, reason: 'INVALID_SIGNATURE' };
  }
  if (nowMs > expiresAt) {
    return { ok: false, reason: 'EXPIRED' };
  }
  return {
    ok: true,
    payload: {
      domain: 'governance',
      actionId: raw.actionId,
      actionType: raw.actionType,
      targetId: raw.targetId,
      targetHash,
      expiresAt,
      sig: raw.sig,
      extra,
    },
  };
}

/** 每日 3 分钟《总控早报》飞书交互卡片（全绿自动折叠 3 行极简心跳） */
export function buildDailyBriefCard(params: {
  digest: DailyDigestReport;
  focus: IterationFocus;
  runs24h: AutomationRunRecord[];
  awaitingRequirements: RequirementJob[];
  emergencyPaused: boolean;
}): Record<string, unknown> {
  const { digest, focus, runs24h, awaitingRequirements, emergencyPaused } = params;
  const totalCostUsd = runs24h.reduce((sum, r) => sum + Number(r.tokenCostUsd ?? 0), 0);
  const failedCount = runs24h.filter(r => r.status === 'failed').length;
  const hasRed = emergencyPaused || failedCount > 0 || digest.needsDecision.some(n => n.severity === 'red');
  const hasYellow = !hasRed && (digest.needsDecision.length > 0 || awaitingRequirements.length > 0);
  const template = hasRed ? 'red' : hasYellow ? 'orange' : 'green';

  // All-green compact 3-line heartbeat mode (anti-fatigue)
  if (!hasRed && !hasYellow && digest.subsystemGroups.length === 0) {
    return {
      config: { wide_screen_mode: true },
      header: {
        title: { tag: 'plain_text', content: `🟢 MarketPlayer 每日早报 · ${digest.date}（全绿心跳）` },
        template: 'green',
      },
      elements: [
        {
          tag: 'div',
          text: {
            tag: 'lark_md',
            content: [
              `✅ **状态**：运行正常（24h 执行 ${runs24h.length} 次 / 0 失败 / AI 成本 $${totalCostUsd.toFixed(2)}）`,
              `🧭 **本周方向 (${focus.weekOf} · ${focus.mode})**：${focus.focuses.map(f => f.title).join('；')}`,
              `📥 **快捷操作**：发 \`/req 需求内容\` 自动闭环开发，或发 \`/status\` 查看全部任务。`,
            ].join('\n'),
          },
        },
      ],
    };
  }

  const lines: string[] = [
    `**📊 5 秒仪表盘**`,
    `- 运行态：${emergencyPaused ? '🛑 全局急停中' : '🟢 正常运行'} ｜ 24h 执行 ${runs24h.length} 次（失败 ${failedCount}）｜ AI 成本 \`$${totalCostUsd.toFixed(2)}\``,
    `- 本周方向（\`${focus.weekOf}\` / \`${focus.mode}\`）：${focus.focuses.map(f => `${f.id} ${f.title}`).join('；')}`,
    `- 护栏：分支 ${digest.health.localBranches}/${digest.health.guardrails.localBranchesOk ? 'OK' : '超限'} ｜ Worktree ${digest.health.worktrees} ｜ 热区 ${digest.health.hotspots7d.length}`,
    '',
    `**🔴 待你拍板（需求 ${awaitingRequirements.length} + 治理 ${digest.needsDecision.length}）**`,
  ];

  for (const req of awaitingRequirements.slice(0, 3)) {
    lines.push(`- [需求待合入] \`${req.id}\` **${req.title}**${req.githubPrUrl ? `（[查看 PR](${req.githubPrUrl})）` : ''}`);
  }
  for (const item of digest.needsDecision.slice(0, 3)) {
    lines.push(`- ${item.severity === 'red' ? '🔴' : '🟡'} ${item.title}：${item.detail}`);
  }
  if (awaitingRequirements.length === 0 && digest.needsDecision.length === 0) {
    lines.push('- ✅ 今日无待拍板红黄灯事项');
  }

  const actions: Array<Record<string, unknown>> = [];
  if (awaitingRequirements[0]) {
    const req = awaitingRequirements[0];
    actions.push({
      tag: 'button',
      type: 'primary',
      text: { tag: 'plain_text', content: `✅ 批准合入 ${req.id}` },
      value: signGovernanceAction({
        actionType: 'req_approve_merge',
        targetId: req.id,
        targetHash: req.commitSha ?? req.updatedAt,
      }),
    });
  }
  actions.push(
    {
      tag: 'button',
      type: 'default',
      text: { tag: 'plain_text', content: '🎛 查看任务与开关' },
      value: signGovernanceAction({ actionType: 'show_status', targetId: 'all' }),
    },
    {
      tag: 'button',
      type: emergencyPaused ? 'primary' : 'danger',
      text: { tag: 'plain_text', content: emergencyPaused ? '▶️ 解除自动化急停' : '🛑 应急暂停自动化' },
      confirm: {
        title: { tag: 'plain_text', content: emergencyPaused ? '确认恢复自动化？' : '确认开启全局自动化急停？' },
        text: {
          tag: 'plain_text',
          content: emergencyPaused
            ? '将恢复所有未单独暂停的定时与需求任务。'
            : '将立即暂停所有非生命线自动化与 AI 需求任务；order-recovery 与 slTpEngine 保持运行保护。',
        },
      },
      value: signGovernanceAction({
        actionType: emergencyPaused ? 'emergency_resume' : 'emergency_pause',
        targetId: '__global__',
      }),
    },
  );

  return {
    config: { wide_screen_mode: true },
    header: {
      title: { tag: 'plain_text', content: `MarketPlayer 总控早报 · ${digest.date}` },
      template,
    },
    elements: [
      { tag: 'div', text: { tag: 'lark_md', content: lines.join('\n') } },
      { tag: 'hr' },
      { tag: 'action', actions },
      {
        tag: 'note',
        elements: [{ tag: 'plain_text', content: `快照时间 ${new Date().toISOString()} ｜ 发 /req 提交新需求，/focus 调方向` }],
      },
    ],
  };
}

interface StoredRequirementVerification {
  passed?: boolean;
  checks?: string[];
  files?: string[];
  linesAdded?: number;
  linesDeleted?: number;
  beforeAfterMetrics?: string[];
  codexStatus?: string | null;
  metrics?: RequirementMetricItem[];
  whatChanged?: RequirementCodeChangeItem[];
  nextSteps?: RequirementNextStepItem[];
  keyFindings?: string[];
  fileGroups?: RequirementFileGroups | null;
  openIssues?: string[];
  reportExcerpt?: string | null;
  reportFilePath?: string | null;
  codeDiffPath?: string | null;
  codeDiffExcerpt?: string | null;
  durationSec?: number;
  tokenCostUsd?: number | null;
}

function formatFileGroupsForCard(
  groups: RequirementFileGroups | null | undefined,
  fallbackFiles: string[],
  linesAdded?: number,
  linesDeleted?: number,
): string[] {
  const g = groups ?? (fallbackFiles.length > 0 ? classifyChangedFilesForReport(fallbackFiles) : null);
  if (!g) return [];
  const rows: string[] = [];
  const addRow = (icon: string, label: string, list: string[]) => {
    if (list.length === 0) return;
    const shown = list.slice(0, 3).map(f => `\`${f}\``).join('、');
    const more = list.length > 3 ? ` 等 ${list.length} 个` : '';
    rows.push(`- ${icon} **${label}**（${list.length}）：${shown}${more}`);
  };
  addRow('💻', '生产代码', g.prod);
  addRow('🧪', '实验/回测代码', g.experiments);
  addRow('✅', '单元测试', g.tests);
  addRow('📄', '分析报告', g.reports);
  addRow('📦', '其他变更', g.other);
  if (g.hiddenNoiseCount > 0 || linesAdded !== undefined) {
    const statBits: string[] = [];
    if (linesAdded !== undefined && linesDeleted !== undefined) {
      statBits.push(`代码量 +${linesAdded}/-${linesDeleted}`);
    }
    if (g.hiddenNoiseCount > 0) {
      statBits.push(`另有 ${g.hiddenNoiseCount} 个中间数据/校验文件已折叠`);
    }
    if (statBits.length > 0) rows.push(`- 📎 ${statBits.join(' ｜ ')}`);
  }
  return rows;
}

/**
 * 需求闭环三段式决策卡片：
 * 1️⃣ 先说结果（达标了吗 + 关键数据 Before→After）
 * 2️⃣ 自己做了什么 & 改了什么代码（每文件人话说明 + 一键看代码 Diff）
 * 3️⃣ 推荐下一步（2~3 个可执行方案 + 一键点击直接跑下一轮）
 */
export function buildRequirementApprovalCard(
  job: RequirementJob,
  card?: ChangeCard | null,
): Record<string, unknown> {
  const isQueued = job.status === 'queued' || job.status === 'running' || job.status === 'verifying';
  const isMerged = job.status === 'merged';
  const isBlocked = job.status === 'preflight_blocked' || job.status === 'failed' || job.status === 'rejected';
  const v = (job.verification ?? {}) as StoredRequirementVerification;

  const isNegativeConclusion = /^reject|不采用|未达标|未通过/i.test(job.resultSummary ?? '');
  const template = isMerged
    ? 'green'
    : isBlocked
      ? 'red'
      : isQueued
        ? 'indigo'
        : isNegativeConclusion
          ? 'orange'
          : 'blue';
  const badge = isMerged
    ? '🚀 已合入'
    : job.status === 'rolled_back'
      ? '↩️ 已回滚'
      : job.status === 'rejected'
        ? '❌ 已驳回'
        : job.status === 'preflight_blocked'
          ? '⛔ 门禁拦截'
          : job.status === 'failed'
            ? '❌ 执行失败'
            : isQueued
              ? '⏳ 执行中'
              : isNegativeConclusion
                ? '❌ 本轮未达标（建议点下方推荐跑下一轮）'
                : '✅ 验证通过 · 待拍板';

  const conclusion =
    (job.resultSummary && job.resultSummary.trim()) ||
    (card?.summary && card.summary.trim()) ||
    job.description.slice(0, 220);

  // Part 1: Metrics
  const metricBullets: string[] = [];
  if (Array.isArray(v.metrics) && v.metrics.length > 0) {
    for (const m of v.metrics.slice(0, 4)) {
      metricBullets.push(`- **${m.name}**：\`${m.value}\`${m.note ? `（${m.note}）` : ''}`);
    }
  }
  const beforeAfter = Array.isArray(v.beforeAfterMetrics) && v.beforeAfterMetrics.length > 0
    ? v.beforeAfterMetrics
    : (card?.beforeAfterMetrics ?? []);
  for (const line of beforeAfter.slice(0, 4)) {
    if (/^requirement_status:/i.test(line)) continue;
    if (metricBullets.length >= 5) break;
    if (!metricBullets.some(b => b.includes(line.slice(0, 24)))) {
      metricBullets.push(`- ${line}`);
    }
  }

  // Part 2: What changed (prefer per-file human explanation over raw path list)
  const whatChangedLines: string[] = [];
  if (Array.isArray(v.whatChanged) && v.whatChanged.length > 0) {
    for (const item of v.whatChanged.slice(0, 5)) {
      whatChangedLines.push(`- **[${item.action}] \`${item.file}\`**：${item.detail}`);
    }
  }
  const allFiles = Array.isArray(v.files) && v.files.length > 0 ? v.files : (card?.files ?? []);
  const fileRows = formatFileGroupsForCard(
    v.fileGroups,
    allFiles,
    v.linesAdded ?? card?.linesAdded,
    v.linesDeleted ?? card?.linesDeleted,
  );
  if (whatChangedLines.length === 0) {
    whatChangedLines.push(...fileRows);
  } else if (v.linesAdded !== undefined || (v.fileGroups?.hiddenNoiseCount ?? 0) > 0) {
    const statBits: string[] = [];
    if (v.linesAdded !== undefined && v.linesDeleted !== undefined) {
      statBits.push(`总代码量 +${v.linesAdded}/-${v.linesDeleted}`);
    }
    if (v.fileGroups?.hiddenNoiseCount) {
      statBits.push(`另有 ${v.fileGroups.hiddenNoiseCount} 个中间数据/校验文件已折叠`);
    }
    if (statBits.length > 0) whatChangedLines.push(`- 📎 ${statBits.join(' ｜ ')}`);
  }

  // Part 3: Recommended Next Steps
  const nextSteps = Array.isArray(v.nextSteps) ? v.nextSteps.slice(0, 3) : [];
  const openIssues = Array.isArray(v.openIssues) ? v.openIssues.slice(0, 2) : [];
  const checks = Array.isArray(v.checks) && v.checks.length > 0 ? v.checks : (card?.verification ?? []);

  const metaParts = [
    `\`${job.id}\``,
    badge,
    `\`${job.subsystem}\``,
    `\`T${job.estimatedTier}\``,
  ];
  if (v.durationSec && v.durationSec > 0) {
    const mins = v.durationSec >= 60 ? `${(v.durationSec / 60).toFixed(1)}m` : `${v.durationSec}s`;
    metaParts.push(`耗时 ${mins}`);
  }
  if (typeof v.tokenCostUsd === 'number' && v.tokenCostUsd > 0) {
    metaParts.push(`AI ~$${v.tokenCostUsd.toFixed(2)}`);
  }

  const sections: string[] = [
    metaParts.join(' ｜ '),
    `**目标**：${job.title}`,
    '',
    `**1️⃣ 先说结果**`,
    conclusion,
    ...metricBullets,
  ];

  if (whatChangedLines.length > 0) {
    sections.push('', `**2️⃣ 本轮做了什么 & 改了什么代码**`, ...whatChangedLines);
  }

  if (nextSteps.length > 0) {
    sections.push(
      '',
      `**3️⃣ 推荐下一步（可直接点下方按钮继续迭代）**`,
      ...nextSteps.map((s, idx) => `${idx + 1}. **${s.title}**：${s.rationale}`),
    );
  } else if (openIssues.length > 0) {
    sections.push('', `**3️⃣ 风险与下一步建议**`, ...openIssues.map(item => `- ${item}`));
  }

  if (checks.length > 0) {
    sections.push('', `**🛡 自动校验**：${checks.slice(0, 3).join(' ｜ ')}`);
  }

  if (job.githubIssueUrl || job.githubPrUrl) {
    const links = [
      job.githubIssueUrl ? `[Issue #${job.githubIssueNumber}](${job.githubIssueUrl})` : '',
      job.githubPrUrl ? `[PR #${job.githubPrNumber}](${job.githubPrUrl})` : '',
    ].filter(Boolean);
    sections.push(`**🔗 关联**：${links.join(' · ')}`);
  }

  if (job.errorMessage && job.status !== 'rejected') {
    sections.push('', `**❗ 提示**：${job.errorMessage}`);
  }

  // Row 1 buttons: Code Diff + Full Report + Summary
  const inspectActions: Array<Record<string, unknown>> = [];
  if (!isQueued) {
    inspectActions.push(
      {
        tag: 'button',
        type: 'default',
        text: { tag: 'plain_text', content: '💻 查看代码改动' },
        value: signGovernanceAction({
          actionType: 'req_view_code',
          targetId: job.id,
          ttlMs: 7 * 24 * 60 * 60_000,
        }),
      },
      {
        tag: 'button',
        type: 'default',
        text: { tag: 'plain_text', content: '📄 完整报告' },
        value: signGovernanceAction({
          actionType: 'req_view_report',
          targetId: job.id,
          ttlMs: 7 * 24 * 60 * 60_000,
        }),
      },
      {
        tag: 'button',
        type: 'default',
        text: { tag: 'plain_text', content: '📚 累计汇总' },
        value: signGovernanceAction({
          actionType: 'show_summary',
          targetId: 'all',
          ttlMs: 7 * 24 * 60 * 60_000,
        }),
      },
    );
  }

  // Row 2 buttons: Next-Step 1-tap iteration + Approve/Reject/Rollback
  const decisionActions: Array<Record<string, unknown>> = [];
  if (!isQueued && nextSteps.length > 0) {
    nextSteps.slice(0, 2).forEach((step, idx) => {
      decisionActions.push({
        tag: 'button',
        type: isNegativeConclusion && idx === 0 ? 'primary' : 'default',
        text: { tag: 'plain_text', content: `🚀 ${idx + 1}. ${step.title.slice(0, 12)}` },
        confirm: {
          title: { tag: 'plain_text', content: `确认按推荐 ${idx + 1} 发起下一轮迭代？` },
          text: { tag: 'plain_text', content: `${step.title}：${step.rationale.slice(0, 120)}` },
        },
        value: signGovernanceAction({
          actionType: 'req_next_step',
          targetId: job.id,
          ttlMs: 7 * 24 * 60 * 60_000,
          extra: { stepIndex: String(idx) },
        }),
      });
    });
  }

  if (job.status === 'awaiting_approval' && job.estimatedTier < 3) {
    decisionActions.push(
      {
        tag: 'button',
        type: isNegativeConclusion ? 'default' : 'primary',
        text: {
          tag: 'plain_text',
          content: isNegativeConclusion
            ? '📦 仅归档实验记录'
            : (job.githubPrNumber ? `✅ 批准并合入 PR #${job.githubPrNumber}` : '✅ 批准合入'),
        },
        confirm: {
          title: { tag: 'plain_text', content: isNegativeConclusion ? '确认归档此实验记录到主分支？' : '确认批准合入此需求？' },
          text: { tag: 'plain_text', content: `将记录不可变审计日志并合入 ${job.id}（合入后仍支持一键安全回滚）。` },
        },
        value: signGovernanceAction({
          actionType: 'req_approve_merge',
          targetId: job.id,
          targetHash: job.commitSha ?? job.updatedAt,
        }),
      },
      {
        tag: 'button',
        type: 'danger',
        text: { tag: 'plain_text', content: '❌ 驳回' },
        value: signGovernanceAction({
          actionType: 'req_reject',
          targetId: job.id,
          targetHash: job.commitSha ?? job.updatedAt,
        }),
      },
    );
  }
  if (job.status === 'merged' && job.commitSha) {
    decisionActions.push({
      tag: 'button',
      type: 'danger',
      text: { tag: 'plain_text', content: '↩️ 一键安全回滚' },
      confirm: {
        title: { tag: 'plain_text', content: '确认执行 git revert 回滚？' },
        text: { tag: 'plain_text', content: `将对提交 ${job.commitSha.slice(0, 8)} 执行受控 git revert。` },
      },
      value: signGovernanceAction({
        actionType: 'req_rollback',
        targetId: job.id,
        targetHash: job.commitSha,
      }),
    });
  }
  if (job.githubPrUrl) {
    decisionActions.push({
      tag: 'button',
      type: 'default',
      text: { tag: 'plain_text', content: '🔗 看 PR' },
      url: job.githubPrUrl,
    });
  }

  const elements: Array<Record<string, unknown>> = [
    { tag: 'div', text: { tag: 'lark_md', content: sections.join('\n') } },
  ];
  if (inspectActions.length > 0) {
    elements.push({ tag: 'hr' }, { tag: 'action', actions: inspectActions });
  }
  if (decisionActions.length > 0) {
    elements.push({ tag: 'action', actions: decisionActions });
  }
  elements.push({
    tag: 'note',
    elements: [
      {
        tag: 'plain_text',
        content: `点「查看代码改动」看真实源码 ｜ 发 /summary 看全部历史迭代汇总 ｜ 电脑端 http://127.0.0.1:3000/dashboard/changes.html`,
      },
    ],
  });

  const headerPrefix = isQueued ? '📥 已接单' : isNegativeConclusion ? '🔬 未达标汇报' : '📊 迭代汇报';
  return {
    config: { wide_screen_mode: true },
    header: {
      title: { tag: 'plain_text', content: `${headerPrefix} · ${job.title.slice(0, 30)}` },
      template,
    },
    elements,
  };
}

/** 真实代码改动预览卡片（点击「查看代码改动」弹出：逐文件改动说明 + 核心代码 Diff 片段） */
export function buildRequirementCodeDiffCard(
  job: RequirementJob,
  codeDiffText: string,
  whatChanged?: RequirementCodeChangeItem[],
): Record<string, unknown> {
  const v = (job.verification ?? {}) as StoredRequirementVerification;
  const changes = whatChanged && whatChanged.length > 0 ? whatChanged : (v.whatChanged ?? []);
  const lines: string[] = [
    `**需求**：\`${job.id}\` ｜ **分支**：\`${job.branchName ?? '-'}\` ｜ **提交**：\`${job.commitSha ? job.commitSha.slice(0, 8) : '-'}\``,
  ];
  if (changes.length > 0) {
    lines.push(
      '',
      '**📂 核心代码文件改动说明**',
      ...changes.slice(0, 8).map(c => `- **[${c.action}] \`${c.file}\`**：${c.detail}`),
    );
  }
  const cleanSnippet = (codeDiffText || '（暂无代码改动内容）').trim().slice(0, 2600);
  lines.push(
    '',
    '**💻 关键代码片段 / Diff**',
    '```',
    cleanSnippet,
    '```',
  );

  return {
    config: { wide_screen_mode: true },
    header: {
      title: { tag: 'plain_text', content: `💻 代码改动明细 · ${job.id}` },
      template: 'wathet',
    },
    elements: [
      { tag: 'div', text: { tag: 'lark_md', content: lines.join('\n') } },
      {
        tag: 'note',
        elements: [{ tag: 'plain_text', content: `完整全量代码可在电脑浏览器打开 http://127.0.0.1:3000/dashboard/changes.html 一键展开` }],
      },
    ],
  };
}

/** 累计迭代汇总卡片（/summary 或点击「累计汇总」弹出：解决“看不到全局进度和汇总”） */
export function buildIterationSummaryCard(params: {
  jobs: RequirementJob[];
  focus: IterationFocus;
}): Record<string, unknown> {
  const { jobs, focus } = params;
  const merged = jobs.filter(j => j.status === 'merged').length;
  const awaiting = jobs.filter(j => j.status === 'awaiting_approval').length;
  const running = jobs.filter(j => ['queued', 'running', 'verifying'].includes(j.status)).length;
  const rejectedOrFailed = jobs.filter(j => ['rejected', 'failed', 'preflight_blocked'].includes(j.status)).length;
  const totalCost = jobs.reduce((acc, j) => {
    const c = (j.verification as StoredRequirementVerification | undefined)?.tokenCostUsd;
    return acc + (typeof c === 'number' ? c : 0);
  }, 0);

  const lines: string[] = [
    `**🧭 当前主线方向（${focus.weekOf} · ${focus.mode}）**：${focus.focuses.map(f => f.title).join('；')}`,
    `**📊 累计进度**：共 ${jobs.length} 轮 ｜ 🚀 已合入 ${merged} ｜ ⏳ 待拍板 ${awaiting} ｜ 🔄 运行中 ${running} ｜ ❌ 驳回/未采纳 ${rejectedOrFailed}${totalCost > 0 ? ` ｜ AI 累计 ~$${totalCost.toFixed(2)}` : ''}`,
    '',
    '**📜 各轮迭代结果与代码汇总**',
  ];

  if (jobs.length === 0) {
    lines.push('- 暂无迭代记录，直接发送 `/req 你的目标` 启动第一轮。');
  } else {
    for (const j of jobs.slice(0, 8)) {
      const v = (j.verification ?? {}) as StoredRequirementVerification;
      const icon = j.status === 'merged' ? '🚀' : j.status === 'awaiting_approval' ? '⏳' : j.status === 'running' ? '🔄' : '🔬';
      const firstMetric = v.metrics?.[0]
        ? `${v.metrics[0].name} ${v.metrics[0].value}`
        : (v.beforeAfterMetrics?.[0] && !/^requirement_status:/i.test(v.beforeAfterMetrics[0]) ? v.beforeAfterMetrics[0] : '');
      const summaryLine = (j.resultSummary || j.title).slice(0, 90);
      lines.push(`- ${icon} **\`${j.id}\`** [${j.subsystem}/${j.status}] ${summaryLine}${firstMetric ? `\n  └ 指标：\`${firstMetric.slice(0, 80)}\`` : ''}`);
    }
  }

  const actions: Array<Record<string, unknown>> = [];
  if (jobs[0]) {
    actions.push(
      {
        tag: 'button',
        type: 'default',
        text: { tag: 'plain_text', content: `💻 看最新代码 (${jobs[0].id.slice(-6)})` },
        value: signGovernanceAction({ actionType: 'req_view_code', targetId: jobs[0].id, ttlMs: 7 * 24 * 60 * 60_000 }),
      },
      {
        tag: 'button',
        type: 'default',
        text: { tag: 'plain_text', content: `📄 看最新报告` },
        value: signGovernanceAction({ actionType: 'req_view_report', targetId: jobs[0].id, ttlMs: 7 * 24 * 60 * 60_000 }),
      },
    );
  }
  actions.push({
    tag: 'button',
    type: 'default',
    text: { tag: 'plain_text', content: '🎛 控制面总览' },
    value: signGovernanceAction({ actionType: 'show_status', targetId: 'all' }),
  });

  return {
    config: { wide_screen_mode: true },
    header: {
      title: { tag: 'plain_text', content: `📚 MarketPlayer 累计迭代汇总（共 ${jobs.length} 轮）` },
      template: 'blue',
    },
    elements: [
      { tag: 'div', text: { tag: 'lark_md', content: lines.join('\n') } },
      { tag: 'hr' },
      { tag: 'action', actions },
      {
        tag: 'note',
        elements: [{ tag: 'plain_text', content: `发 /detail <id> 看单轮报告 ｜ 电脑控制台 http://127.0.0.1:3000/dashboard/changes.html 看完整 Diff` }],
      },
    ],
  };
}

/** 完整可读分析报告卡片（点击「展开完整报告」或发 /detail <reqId> 弹出） */
export function buildRequirementFullReportCard(
  job: RequirementJob,
  fullReportMarkdown: string,
  card?: ChangeCard | null,
): Record<string, unknown> {
  const formatted = formatMarkdownForFeishu(fullReportMarkdown, 3400);
  const v = (job.verification ?? {}) as StoredRequirementVerification;
  const allFiles = Array.isArray(v.files) && v.files.length > 0 ? v.files : (card?.files ?? []);
  const fileRows = formatFileGroupsForCard(
    v.fileGroups,
    allFiles,
    v.linesAdded ?? card?.linesAdded,
    v.linesDeleted ?? card?.linesDeleted,
  );

  const elements: Array<Record<string, unknown>> = [
    {
      tag: 'div',
      text: {
        tag: 'lark_md',
        content: `**需求 ID**：\`${job.id}\` ｜ **分支**：\`${job.branchName ?? '-'}\` ｜ **提交**：\`${job.commitSha ? job.commitSha.slice(0, 8) : '-'}\`\n\n${formatted}`,
      },
    },
  ];
  if (fileRows.length > 0) {
    elements.push(
      { tag: 'hr' },
      { tag: 'div', text: { tag: 'lark_md', content: ['**📂 涉及改动清单**', ...fileRows].join('\n') } },
    );
  }
  elements.push({
    tag: 'note',
    elements: [{ tag: 'plain_text', content: `发 /req <下一轮优化要求> 可直接基于本轮结论继续迭代` }],
  });

  return {
    config: { wide_screen_mode: true },
    header: {
      title: { tag: 'plain_text', content: `📄 完整迭代报告 · ${job.id}` },
      template: 'indigo',
    },
    elements,
  };
}

/** 实时状态与任务开关控制卡（/status） */
export function buildStatusControlCard(params: {
  emergencyPaused: boolean;
  tasks: Array<{
    id: string;
    name: string;
    critical: boolean;
    stale: boolean;
    state: { desiredState: string; circuitOpen: boolean; consecutiveFailures: number; lastStatus?: string | null } | null;
  }>;
  focus: IterationFocus;
  recentRequirements: RequirementJob[];
}): Record<string, unknown> {
  const { emergencyPaused, tasks, focus, recentRequirements } = params;
  const lines = [
    `**总开关**：${emergencyPaused ? '🛑 全局自动化急停中' : '🟢 正常运行'} ｜ **本周方向 (${focus.weekOf})**：\`${focus.mode}\` · ${focus.focuses[0]?.title ?? '未设'}`,
    '',
    '**受管定时任务**',
    ...tasks.map(t => {
      const st = t.state;
      const icon = t.stale ? '🟠' : st?.circuitOpen ? '🔴' : st?.desiredState === 'paused' ? '⏸️' : '🟢';
      const tag = t.critical ? '[生命线]' : '';
      return `- ${icon} ${tag}\`${t.id}\` ${t.name}（${st?.desiredState ?? 'active'}，连败 ${st?.consecutiveFailures ?? 0}）`;
    }),
  ];

  if (recentRequirements.length > 0) {
    lines.push('', '**近期需求闭环**');
    for (const r of recentRequirements.slice(0, 4)) {
      lines.push(`- \`${r.id}\` [${r.status}] ${r.title}`);
    }
  }

  const toggleButtons = tasks
    .filter(t => !t.critical)
    .slice(0, 3)
    .map(t => {
      const isPaused = t.state?.desiredState === 'paused' || t.state?.circuitOpen;
      return {
        tag: 'button',
        type: isPaused ? 'primary' : 'default',
        text: { tag: 'plain_text', content: `${isPaused ? '▶️ 恢复' : '⏸ 暂停'} ${t.id}` },
        value: signGovernanceAction({
          actionType: isPaused ? 'task_resume' : 'task_pause',
          targetId: t.id,
        }),
      };
    });

  toggleButtons.push({
    tag: 'button',
    type: emergencyPaused ? 'primary' : 'danger',
    text: { tag: 'plain_text', content: emergencyPaused ? '▶️ 解除急停' : '🛑 全局急停' },
    value: signGovernanceAction({
      actionType: emergencyPaused ? 'emergency_resume' : 'emergency_pause',
      targetId: '__global__',
    }),
  });

  return {
    config: { wide_screen_mode: true },
    header: {
      title: { tag: 'plain_text', content: '🎛 MarketPlayer 控制面状态' },
      template: emergencyPaused ? 'red' : 'blue',
    },
    elements: [
      { tag: 'div', text: { tag: 'lark_md', content: lines.join('\n') } },
      { tag: 'hr' },
      { tag: 'action', actions: toggleButtons },
      {
        tag: 'note',
        elements: [{ tag: 'plain_text', content: `指令提示：/req <需求> | /focus <方向> | /pause <id> | /resume <id> | /sync-issues` }],
      },
    ],
  };
}

/** 自然语言 /focus 预览确认卡（避免误解析直接修改方向锁） */
export function buildFocusPreviewCard(params: {
  rawInput: string;
  mode: IterationFocus['mode'];
  title: string;
  subsystems: string[];
}): Record<string, unknown> {
  return {
    config: { wide_screen_mode: true },
    header: {
      title: { tag: 'plain_text', content: '🧭 确认更新本周迭代方向锁' },
      template: 'indigo',
    },
    elements: [
      {
        tag: 'div',
        text: {
          tag: 'lark_md',
          content: [
            `**原始指令**：${params.rawInput}`,
            `**运行模式**：\`${params.mode}\``,
            `**核心北极星**：${params.title}`,
            `**聚焦子系统**：${params.subsystems.map(s => `\`${s}\``).join(', ')}`,
          ].join('\n'),
        },
      },
      {
        tag: 'action',
        actions: [
          {
            tag: 'button',
            type: 'primary',
            text: { tag: 'plain_text', content: '✅ 确认立即生效' },
            value: signGovernanceAction({
              actionType: 'focus_apply',
              targetId: params.mode,
              extra: {
                rawInput: params.rawInput.slice(0, 200),
              },
            }),
          },
        ],
      },
    ],
  };
}

/** P0/P1 实时异常熔断告警卡 */
export function buildAlertCard(params: {
  severity: 'P0' | 'P1';
  title: string;
  detail: string;
  taskId?: string;
  canRetry?: boolean;
}): Record<string, unknown> {
  const actions: Array<Record<string, unknown>> = [];
  if (params.taskId && params.canRetry) {
    actions.push({
      tag: 'button',
      type: 'default',
      text: { tag: 'plain_text', content: '🔁 恢复并重试 1 次' },
      value: signGovernanceAction({ actionType: 'task_resume', targetId: params.taskId }),
    });
  }
  actions.push({
    tag: 'button',
    type: 'default',
    text: { tag: 'plain_text', content: '🎛 打开状态总览' },
    value: signGovernanceAction({ actionType: 'show_status', targetId: 'all' }),
  });

  return {
    config: { wide_screen_mode: true },
    header: {
      title: { tag: 'plain_text', content: `${params.severity === 'P0' ? '🚨' : '⚠️'} [${params.severity}] ${params.title}` },
      template: params.severity === 'P0' ? 'red' : 'orange',
    },
    elements: [
      { tag: 'div', text: { tag: 'lark_md', content: params.detail } },
      { tag: 'action', actions },
    ],
  };
}

/** /help 交互式指令菜单卡片（含一键快捷按钮） */
export function buildHelpControlCard(): Record<string, unknown> {
  const content = [
    '**🎯 长期目标（定时巡检自动持续迭代，直到达标）**',
    '- `/goal <目标>`（或 `/目标 <目标>`）：下达目标立即跑第 1 轮，之后**每 2 小时自动巡检推进下一轮**（默认最多 6 轮 / 预算 $8，可写 `/goal [每30分钟 最多8轮] ...` 自定义）',
    '- `/goals`（或 `/目标列表`）：查看所有目标进度、最佳成绩、下次自动运行时间与开关',
    '- `/goal-steer <目标ID> <新思路>`（或 `/纠偏 <ID> <思路>`）：随时手机插话改方向，下一轮自动按新思路执行',
    '- `/goal-run` / `/goal-pause` / `/goal-resume` / `/goal-stop <目标ID>`：立即推进、暂停、恢复或终止目标',
    '',
    '**🚀 单次需求与方向锁**',
    '- `/req <需求描述>`：单次研发任务，自动编码验证并推送三段式审批卡',
    '- `/focus [本周方向]`：查看或切换本周迭代方向锁',
    '',
    '**📊 看汇总、报告与真实代码**',
    '- `/summary`（或 `/汇总`）：查看累计迭代进度与指标汇总',
    '- `/code <需求ID>`（或 `/代码 <ID>`）：查看真实代码 Diff 与改动说明',
    '- `/detail <需求ID>`（或 `/详情 <ID>`）：查看完整实验/分析报告',
    '- `/digest`（或 `/早报`）：拉取 3 分钟总控早报',
    '',
    '**🎛 管定时任务与安全急停**',
    '- `/status`（或 `/状态`）：查看全部定时任务开关与健康度',
    '- `/pause <任务ID>` / `/resume <任务ID>`：单独启停定时任务',
    '- `/stop`（或 `/急停`）：一键暂停所有非生命线自动化（实盘订单恢复与止损继续保护）',
  ].join('\n');

  return {
    config: { wide_screen_mode: true },
    header: {
      title: { tag: 'plain_text', content: '📖 MarketPlayer 飞书指令速查菜单' },
      template: 'indigo',
    },
    elements: [
      { tag: 'div', text: { tag: 'lark_md', content } },
      { tag: 'hr' },
      {
        tag: 'action',
        actions: [
          {
            tag: 'button',
            type: 'primary',
            text: { tag: 'plain_text', content: '🎯 长期目标进度' },
            value: signGovernanceAction({ actionType: 'show_goals', targetId: 'all', ttlMs: 7 * 24 * 60 * 60_000 }),
          },
          {
            tag: 'button',
            type: 'default',
            text: { tag: 'plain_text', content: '📚 累计迭代汇总' },
            value: signGovernanceAction({ actionType: 'show_summary', targetId: 'all', ttlMs: 7 * 24 * 60 * 60_000 }),
          },
          {
            tag: 'button',
            type: 'default',
            text: { tag: 'plain_text', content: '🎛 状态与开关' },
            value: signGovernanceAction({ actionType: 'show_status', targetId: 'all', ttlMs: 7 * 24 * 60 * 60_000 }),
          },
          {
            tag: 'button',
            type: 'default',
            text: { tag: 'plain_text', content: '📰 拉取总控早报' },
            value: signGovernanceAction({ actionType: 'show_digest', targetId: 'today', ttlMs: 7 * 24 * 60 * 60_000 }),
          },
        ],
      },
      {
        tag: 'note',
        elements: [
          {
            tag: 'plain_text',
            content: '⛔ 安全红线：飞书端严禁直接下实盘单或修改 Tier 3 实盘/风控/鉴权配置',
          },
        ],
      },
    ],
  };
}

function formatShanghaiTimeShort(iso: string | null | undefined): string {
  if (!iso) return '未排期';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '未排期';
  return new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone: 'Asia/Shanghai',
  }).format(d);
}

/** 长期持续推进目标的每轮进度 / 达标交付 / 需拍板卡片（严格三段式 + 定时计划 + 一键控制） */
export function buildGoalProgressCard(
  goal: IterationGoal,
  latestJob?: RequirementJob | null,
): Record<string, unknown> {
  const isAchieved = goal.status === 'achieved';
  const isNeedsHuman = goal.status === 'needs_human';
  const isStopped = goal.status === 'stopped' || goal.status === 'paused';
  const template = isAchieved ? 'green' : isNeedsHuman ? 'orange' : isStopped ? 'grey' : 'blue';
  const badge = isAchieved
    ? '🏆 目标已达标'
    : isNeedsHuman
      ? '⚠️ 已暂停 · 需你拍板'
      : goal.status === 'paused'
        ? '⏸️ 已手动暂停'
        : goal.status === 'stopped'
          ? '🛑 已终止'
          : goal.currentRound === 0
            ? '🚀 已启动 · 第1轮运行中'
            : `🔄 定时推进中 (${goal.currentRound}/${goal.maxRounds}轮)`;

  const v = (latestJob?.verification ?? {}) as StoredRequirementVerification;
  const planHeadline = goal.nextStepPlan?.split('||PROMPT||')[0]?.trim();

  const lines: string[] = [
    `\`${goal.id}\` ｜ ${badge} ｜ 节奏：每 ${goal.intervalMinutes} 分钟 ｜ 预算：\`$${goal.spentUsd.toFixed(2)} / $${goal.budgetUsd.toFixed(2)}\``,
    `**总目标**：${goal.title}`,
    '',
    `**1️⃣ 进度与本轮结果**`,
    `- **当前最佳成绩**：${goal.bestMetricSummary || '第 1 轮建立基线中…'}`,
  ];
  if (goal.lastOutcomeSummary) {
    lines.push(`- **本轮结论**：${goal.lastOutcomeSummary}`);
  }
  if (Array.isArray(v.metrics) && v.metrics.length > 0) {
    for (const m of v.metrics.slice(0, 3)) {
      lines.push(`- **${m.name}**：\`${m.value}\`${m.note ? `（${m.note}）` : ''}`);
    }
  }

  if (Array.isArray(v.whatChanged) && v.whatChanged.length > 0) {
    lines.push(
      '',
      `**2️⃣ 本轮做了什么 & 改了什么代码**`,
      ...v.whatChanged.slice(0, 4).map(c => `- **[${c.action}] \`${c.file}\`**：${c.detail}`),
    );
  }

  if (goal.roundHistory.length > 0) {
    lines.push(
      '',
      `**📜 历史轮次轨迹（最近 ${Math.min(goal.roundHistory.length, 4)} 轮）**`,
      ...goal.roundHistory.slice(-4).map(r => {
        const mark = r.achieved ? '🏆达标' : r.improved ? '📈有提升' : '🧪未达标';
        return `- 第${r.round}轮 [${mark}] ${r.keyMetric || r.headline.slice(0, 60)}`;
      }),
    );
  }

  lines.push('', `**3️⃣ 下一步定时自动计划**`);
  if (isAchieved) {
    lines.push(`- ✅ 目标已达成并自动停止迭代！最佳分支：\`${goal.bestBranchName ?? '-'}\`，可直接点下方按钮批准合入 \`main\`。`);
  } else if (isNeedsHuman) {
    lines.push(`- ⏸️ ${goal.pausedReason ?? '已触发安全保护暂停'}。可点下方「追加3轮继续」，或发 \`/goal-steer ${goal.id} 你的新思路\` 纠偏后继续。`);
  } else if (goal.status === 'active') {
    lines.push(`- ⏰ 下次自动巡检：**${formatShanghaiTimeShort(goal.nextRunAt)}**（无需你手动操作，系统将自动继续推进）`);
    if (planHeadline) lines.push(`- 🧭 下一轮计划方向：${planHeadline.slice(0, 160)}`);
    if (goal.steeringNote) lines.push(`- 🎯 已记录你的纠偏指示：${goal.steeringNote.slice(0, 140)}`);
  } else {
    lines.push(`- 当前状态：${goal.status}${goal.pausedReason ? `（${goal.pausedReason}）` : ''}`);
  }

  const inspectActions: Array<Record<string, unknown>> = [];
  const targetReqId = latestJob?.id || goal.lastRequirementId || goal.bestRequirementId;
  if (targetReqId) {
    inspectActions.push(
      {
        tag: 'button',
        type: 'default',
        text: { tag: 'plain_text', content: '💻 查看本轮代码' },
        value: signGovernanceAction({ actionType: 'req_view_code', targetId: targetReqId, ttlMs: 7 * 24 * 60 * 60_000 }),
      },
      {
        tag: 'button',
        type: 'default',
        text: { tag: 'plain_text', content: '📄 完整报告' },
        value: signGovernanceAction({ actionType: 'req_view_report', targetId: targetReqId, ttlMs: 7 * 24 * 60 * 60_000 }),
      },
    );
  }
  inspectActions.push({
    tag: 'button',
    type: 'default',
    text: { tag: 'plain_text', content: '🎯 全部目标' },
    value: signGovernanceAction({ actionType: 'show_goals', targetId: 'all', ttlMs: 7 * 24 * 60 * 60_000 }),
  });

  const controlActions: Array<Record<string, unknown>> = [];
  if (isAchieved && goal.bestRequirementId) {
    controlActions.push({
      tag: 'button',
      type: 'primary',
      text: { tag: 'plain_text', content: '✅ 批准合入最终成果' },
      confirm: {
        title: { tag: 'plain_text', content: '确认将目标最佳成果合入 main？' },
        text: { tag: 'plain_text', content: `将合入 ${goal.bestRequirementId}（支持一键安全回滚）。` },
      },
      value: signGovernanceAction({
        actionType: 'req_approve_merge',
        targetId: goal.bestRequirementId,
        targetHash: goal.bestCommitSha ?? goal.updatedAt,
      }),
    });
  } else if (goal.status === 'active') {
    controlActions.push(
      {
        tag: 'button',
        type: 'primary',
        text: { tag: 'plain_text', content: '⚡ 立刻跑下一轮' },
        value: signGovernanceAction({ actionType: 'goal_run_now', targetId: goal.id, ttlMs: 7 * 24 * 60 * 60_000 }),
      },
      {
        tag: 'button',
        type: 'default',
        text: { tag: 'plain_text', content: '⏸ 暂停此目标' },
        value: signGovernanceAction({ actionType: 'goal_pause', targetId: goal.id, ttlMs: 7 * 24 * 60 * 60_000 }),
      },
      {
        tag: 'button',
        type: 'danger',
        text: { tag: 'plain_text', content: '🛑 终止' },
        value: signGovernanceAction({ actionType: 'goal_stop', targetId: goal.id, ttlMs: 7 * 24 * 60 * 60_000 }),
      },
    );
  } else if (isNeedsHuman) {
    controlActions.push(
      {
        tag: 'button',
        type: 'primary',
        text: { tag: 'plain_text', content: '▶️ 追加3轮继续跑' },
        value: signGovernanceAction({ actionType: 'goal_extend', targetId: goal.id, ttlMs: 7 * 24 * 60 * 60_000 }),
      },
      {
        tag: 'button',
        type: 'danger',
        text: { tag: 'plain_text', content: '🛑 结束目标' },
        value: signGovernanceAction({ actionType: 'goal_stop', targetId: goal.id, ttlMs: 7 * 24 * 60 * 60_000 }),
      },
    );
  } else if (goal.status === 'paused') {
    controlActions.push(
      {
        tag: 'button',
        type: 'primary',
        text: { tag: 'plain_text', content: '▶️ 恢复定时推进' },
        value: signGovernanceAction({ actionType: 'goal_resume', targetId: goal.id, ttlMs: 7 * 24 * 60 * 60_000 }),
      },
      {
        tag: 'button',
        type: 'danger',
        text: { tag: 'plain_text', content: '🛑 终止' },
        value: signGovernanceAction({ actionType: 'goal_stop', targetId: goal.id, ttlMs: 7 * 24 * 60 * 60_000 }),
      },
    );
  }

  const elements: Array<Record<string, unknown>> = [
    { tag: 'div', text: { tag: 'lark_md', content: lines.join('\n') } },
    { tag: 'hr' },
    { tag: 'action', actions: inspectActions },
  ];
  if (controlActions.length > 0) {
    elements.push({ tag: 'action', actions: controlActions });
  }
  elements.push({
    tag: 'note',
    elements: [
      {
        tag: 'plain_text',
        content: `随时发 /goal-steer ${goal.id} 你的新思路 可直接插话改方向 ｜ 全局急停 /stop 立即生效`,
      },
    ],
  });

  return {
    config: { wide_screen_mode: true },
    header: {
      title: { tag: 'plain_text', content: `🎯 目标自动推进 · ${goal.title.slice(0, 28)}` },
      template,
    },
    elements,
  };
}

/** /goals 全部长期目标总进度卡片 */
export function buildGoalListCard(params: {
  goals: IterationGoal[];
  focus: IterationFocus;
}): Record<string, unknown> {
  const { goals, focus } = params;
  const activeCount = goals.filter(g => g.status === 'active').length;
  const achievedCount = goals.filter(g => g.status === 'achieved').length;
  const lines: string[] = [
    `**🧭 当前方向锁**：${focus.focuses.map(f => f.title).join('；')}（模式 \`${focus.mode}\`）`,
    `**📊 目标统计**：共 ${goals.length} 个 ｜ 🔄 自动推进中 ${activeCount} ｜ 🏆 已达标 ${achievedCount}`,
    '',
  ];

  if (goals.length === 0) {
    lines.push('暂无长期自动目标。直接发 `/goal 长线量化优化做到年化10%` 即可开启定时持续推进！');
  } else {
    for (const g of goals.slice(0, 8)) {
      const icon = g.status === 'achieved' ? '🏆' : g.status === 'active' ? '🔄' : g.status === 'needs_human' ? '⚠️' : '⏸️';
      const nextStr = g.status === 'active' ? ` ｜ 下次 ${formatShanghaiTimeShort(g.nextRunAt)}` : '';
      lines.push(
        `- ${icon} **\`${g.id}\`** [${g.currentRound}/${g.maxRounds}轮 · $${g.spentUsd.toFixed(2)}/$${g.budgetUsd}] ${g.title.slice(0, 48)}${nextStr}\n  └ 最佳：${(g.bestMetricSummary || g.lastOutcomeSummary || '准备中').slice(0, 75)}`,
      );
    }
  }

  const actions: Array<Record<string, unknown>> = [];
  const topActive = goals.find(g => g.status === 'active');
  if (topActive) {
    actions.push(
      {
        tag: 'button',
        type: 'primary',
        text: { tag: 'plain_text', content: `⚡ 立刻推进 ${topActive.id.slice(-6)}` },
        value: signGovernanceAction({ actionType: 'goal_run_now', targetId: topActive.id, ttlMs: 7 * 24 * 60 * 60_000 }),
      },
      {
        tag: 'button',
        type: 'default',
        text: { tag: 'plain_text', content: `⏸ 暂停 ${topActive.id.slice(-6)}` },
        value: signGovernanceAction({ actionType: 'goal_pause', targetId: topActive.id, ttlMs: 7 * 24 * 60 * 60_000 }),
      },
    );
  }
  actions.push({
    tag: 'button',
    type: 'default',
    text: { tag: 'plain_text', content: '📚 累计迭代汇总' },
    value: signGovernanceAction({ actionType: 'show_summary', targetId: 'all', ttlMs: 7 * 24 * 60 * 60_000 }),
  });

  return {
    config: { wide_screen_mode: true },
    header: {
      title: { tag: 'plain_text', content: `🎯 长期目标自动推进列表（活跃 ${activeCount}）` },
      template: 'blue',
    },
    elements: [
      { tag: 'div', text: { tag: 'lark_md', content: lines.join('\n') } },
      { tag: 'hr' },
      { tag: 'action', actions },
      {
        tag: 'note',
        elements: [{ tag: 'plain_text', content: `发 /goal [每2小时 最多6轮] 目标内容 新建持续推进目标 ｜ 发 /goal-steer <ID> 新思路 随时纠偏` }],
      },
    ],
  };
}
