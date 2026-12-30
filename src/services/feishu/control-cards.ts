import crypto from 'crypto';
import { config } from '../../config';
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

/** 需求闭环完成后的手机一键审批卡片（附 PR 链接、验证摘要、批准合入/驳回/回滚按钮） */
export function buildRequirementApprovalCard(
  job: RequirementJob,
  card?: ChangeCard | null,
): Record<string, unknown> {
  const isMerged = job.status === 'merged';
  const isBlocked = job.status === 'preflight_blocked' || job.status === 'failed' || job.status === 'rejected';
  const template = isMerged ? 'green' : isBlocked ? 'red' : 'blue';
  const badge = isMerged ? '🚀 已合入' : job.status === 'rolled_back' ? '↩️ 已回滚' : isBlocked ? '⛔ 已拦截/失败' : '✅ 待你拍板合入';

  const checks = Array.isArray((job.verification as { checks?: string[] })?.checks)
    ? ((job.verification as { checks: string[] }).checks)
    : (card?.verification ?? []);

  const bodyLines = [
    `**需求 ID**：\`${job.id}\` ｜ **状态**：${badge} ｜ **Tier**：\`T${job.estimatedTier}\``,
    `**标题**：${job.title}`,
    `**来源**：\`${job.source}\`${job.githubIssueUrl ? ` · [Issue #${job.githubIssueNumber}](${job.githubIssueUrl})` : ''}${job.githubPrUrl ? ` · [PR #${job.githubPrNumber}](${job.githubPrUrl})` : ''}`,
    `**摘要**：${job.resultSummary ?? card?.summary ?? job.description.slice(0, 160)}`,
    checks.length > 0 ? `**验证证据**：${checks.join('；')}` : '',
    card ? `**改动文件**（+${card.linesAdded}/-${card.linesDeleted}）：${card.files.slice(0, 6).map(f => `\`${f}\``).join(', ')}` : '',
    job.errorMessage ? `**提示/原因**：${job.errorMessage}` : '',
  ].filter(Boolean);

  const actions: Array<Record<string, unknown>> = [];
  if (job.status === 'awaiting_approval' && job.estimatedTier < 3) {
    actions.push(
      {
        tag: 'button',
        type: 'primary',
        text: { tag: 'plain_text', content: job.githubPrNumber ? `✅ 批准并合入 PR #${job.githubPrNumber}` : '✅ 批准合入' },
        confirm: {
          title: { tag: 'plain_text', content: '确认批准合入此需求？' },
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
    actions.push({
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
    actions.push({
      tag: 'button',
      type: 'default',
      text: { tag: 'plain_text', content: '🔗 在 GitHub 查看 PR' },
      url: job.githubPrUrl,
    });
  }

  const elements: Array<Record<string, unknown>> = [
    { tag: 'div', text: { tag: 'lark_md', content: bodyLines.join('\n') } },
  ];
  if (actions.length > 0) {
    elements.push({ tag: 'hr' }, { tag: 'action', actions });
  }
  elements.push({
    tag: 'note',
    elements: [{ tag: 'plain_text', content: `决策有效期 2 小时（分支变动自动作废）｜ Tier 3 永不开放手机直批` }],
  });

  return {
    config: { wide_screen_mode: true },
    header: {
      title: { tag: 'plain_text', content: `🤖 需求闭环 · ${job.title.slice(0, 36)}` },
      template,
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
