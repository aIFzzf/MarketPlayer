import { existsSync, readFileSync } from 'fs';
import path from 'path';
import * as lark from '@larksuiteoapi/node-sdk';
import { config } from '../../config';
import { logger } from '../../utils/logger';
import { sendMessageToUser, updateMessage } from './bot';
import {
  buildDailyBriefCard,
  buildFocusPreviewCard,
  buildGoalListCard,
  buildGoalProgressCard,
  buildHelpControlCard,
  buildIterationSummaryCard,
  buildRequirementApprovalCard,
  buildRequirementCodeDiffCard,
  buildRequirementFullReportCard,
  buildStatusControlCard,
  verifyGovernanceAction,
} from './control-cards';
import { goalAutopilot, parseGoalCommandText } from '../governance/goal-autopilot';
import { getIterationGoal, listIterationGoals } from '../governance/goal-store';
import { runCommandAsync } from '../governance/github-cli';
import type { RequirementCodeChangeItem, RequirementNextStepItem } from '../governance/requirement-report';
import { handleCardAction, isFeishuAdminOpenId, registerGovernanceCardHandler } from './handler';
import type { FeishuCardActionEvent } from './types';
import {
  claimRemoteCommand,
  finalizeRemoteCommand,
  getRequirementJob,
  isGlobalEmergencyPaused,
  listAutomationRuns,
  listRequirementJobs,
} from '../governance/control-plane-store';
import { buildDailyDigest } from '../governance/digest';
import {
  getCurrentFocus,
  parseNaturalLanguageFocus,
  updateCurrentFocus,
} from '../governance/focus-service';
import { listChangeCards } from '../governance/ledger';
import { requirementPipeline } from '../governance/requirement-pipeline';
import { taskRunner } from '../governance/task-runner';

const TEXT_COMMAND_MAX_AGE_MS = 5 * 60_000;
const SEEN_MESSAGE_TTL_MS = 10 * 60_000;

let wsClient: lark.WSClient | null = null;
let wsActive = false;
const seenWsMessageIds = new Map<string, number>();

export function resetFeishuWsDedupForTests(): void {
  seenWsMessageIds.clear();
}

function isDuplicateWsMessage(messageId: string | undefined): boolean {
  if (!messageId) return false;
  const now = Date.now();
  if (seenWsMessageIds.size > 500) {
    for (const [k, ts] of seenWsMessageIds) {
      if (now - ts > SEEN_MESSAGE_TTL_MS) seenWsMessageIds.delete(k);
    }
  }
  const prev = seenWsMessageIds.get(messageId);
  if (prev && now - prev <= SEEN_MESSAGE_TTL_MS) return true;
  seenWsMessageIds.set(messageId, now);
  return false;
}

export function normalizeFeishuTimestampMs(raw: string | number | undefined): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return undefined;
  return num > 1e12 ? num : num * 1000;
}

export interface FeishuControlReply {
  text?: string;
  card?: Record<string, unknown>;
  toast?: string;
}

/** 处理飞书管理员发来的斜杠控制指令与自然语言需求（纯逻辑，支持离线单测与 WS 实时驱动） */
export async function handleFeishuControlTextMessage(params: {
  openId: string;
  chatId?: string;
  messageId?: string;
  text: string;
  createTimeMs?: number;
  cwd?: string;
}): Promise<FeishuControlReply> {
  const cwd = params.cwd ?? process.cwd();
  if (!isFeishuAdminOpenId(params.openId)) {
    logger.warn(`Ignored Feishu command from non-admin open_id=${params.openId}`);
    return { text: '⛔ 无权限：仅管理员本人可通过飞书控制 MarketPlayer。' };
  }

  // Drop-on-Wake: discard stale offline commands older than 5 minutes
  if (params.createTimeMs && Date.now() - params.createTimeMs > TEXT_COMMAND_MAX_AGE_MS) {
    logger.warn(`Dropped stale offline Feishu command (${Math.round((Date.now() - params.createTimeMs) / 1000)}s old)`);
    return { text: '⏱️ 该指令产生于离线/休眠期间（已超过 5 分钟），为防误触发已自动作废，请基于最新状态重新发送。' };
  }

  // Strip @mention prefixes in group chats
  const raw = params.text.replace(/@_user_\d+/g, '').trim();
  if (!raw || /^(?:\/?(?:help|帮助|menu|菜单|指令)|\?)$/i.test(raw)) {
    return { card: buildHelpControlCard() };
  }

  // /goal <description> or /目标 <描述> — start autonomous scheduled multi-round goal autopilot
  const goalMatch = raw.match(/^\/(?:goal|目标)\s+([\s\S]+)$/i);
  if (goalMatch) {
    if (params.messageId) {
      const msgKey = `feishu-goal-msg:${params.messageId}`;
      const claim = await claimRemoteCommand({
        idempotencyKey: msgKey,
        actionId: params.messageId,
        actionType: 'goal_create',
        actor: params.openId,
        channel: 'feishu_ws',
        targetId: params.chatId ?? params.openId,
        expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      });
      if (!claim.claimed) {
        return { text: 'ℹ️ 该目标消息已处理过，已自动防重忽略。' };
      }
    }
    try {
      const parsed = parseGoalCommandText(goalMatch[1]);
      const goal = await goalAutopilot.createGoal({
        title: parsed.title,
        description: parsed.description,
        source: 'feishu',
        requester: params.openId,
        feishuChatId: params.chatId,
        intervalMinutes: parsed.intervalMinutes,
        maxRounds: parsed.maxRounds,
        budgetUsd: parsed.budgetUsd,
        runImmediately: true,
      });
      if (params.messageId) {
        await finalizeRemoteCommand(`feishu-goal-msg:${params.messageId}`, 'succeeded', { goalId: goal.id });
      }
      return { card: buildGoalProgressCard(goal) };
    } catch (err) {
      return { text: err instanceof Error ? err.message : String(err) };
    }
  }

  // /goals or /目标列表
  if (/^\/(?:goals|目标列表)\b/i.test(raw)) {
    const [goals, focus] = await Promise.all([
      listIterationGoals({ limit: 15 }),
      getCurrentFocus(),
    ]);
    return { card: buildGoalListCard({ goals, focus }) };
  }

  // /goal-steer <goalId> <note> or /纠偏 <goalId> <新思路>
  const steerMatch = raw.match(/^\/(?:goal-steer|纠偏)\s+([a-z0-9-]+)\s+([\s\S]+)$/i);
  if (steerMatch) {
    try {
      const updated = await goalAutopilot.steerGoal(steerMatch[1], steerMatch[2].trim(), params.openId, 'feishu_ws', false);
      return { card: buildGoalProgressCard(updated) };
    } catch (err) {
      return { text: `❌ 纠偏失败：${err instanceof Error ? err.message : String(err)}` };
    }
  }

  const goalCtrlMatch = raw.match(/^\/goal-(pause|resume|stop|run)\s+([a-z0-9-]+)$/i);
  if (goalCtrlMatch) {
    const [, action, goalId] = goalCtrlMatch;
    try {
      if (action === 'pause') {
        const g = await goalAutopilot.pauseGoal(goalId, params.openId, '飞书指令暂停', 'feishu_ws');
        return { card: buildGoalProgressCard(g) };
      }
      if (action === 'resume') {
        const g = await goalAutopilot.resumeGoal(goalId, params.openId, 'feishu_ws', false);
        return { card: buildGoalProgressCard(g) };
      }
      if (action === 'stop') {
        const g = await goalAutopilot.stopGoal(goalId, params.openId, '飞书指令终止', 'feishu_ws');
        return { card: buildGoalProgressCard(g) };
      }
      const g = await getIterationGoal(goalId);
      if (!g) return { text: `❓ 未找到目标 \`${goalId}\`` };
      void goalAutopilot.advanceGoalOnce(goalId, 'manual').catch(err => {
        logger.error(`Manual /goal-run failed for ${goalId}:`, err);
      });
      return { text: `⚡ 已立即启动目标 \`${goalId}\` 的下一轮迭代，完成后自动推送三段式汇报卡片。` };
    } catch (err) {
      return { text: `❌ 操作失败：${err instanceof Error ? err.message : String(err)}` };
    }
  }

  // /req <title + description> or /需求 <内容>
  const reqMatch = raw.match(/^\/(?:req|需求)\s+([\s\S]+)$/i);
  if (reqMatch) {
    if (params.messageId) {
      const msgKey = `feishu-msg:${params.messageId}`;
      const claim = await claimRemoteCommand({
        idempotencyKey: msgKey,
        actionId: params.messageId,
        actionType: 'req_submit',
        actor: params.openId,
        channel: 'feishu_ws',
        targetId: params.chatId ?? params.openId,
        expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      });
      if (!claim.claimed) {
        return { text: 'ℹ️ 该需求消息已处理过，已自动防重忽略。' };
      }
    }
    const content = reqMatch[1].trim();
    const [firstLine, ...restLines] = content.split(/\r?\n/);
    const title = firstLine.trim().slice(0, 120);
    const description = restLines.length > 0 ? content : firstLine.trim();
    const job = await requirementPipeline.submitRequirement({
      title,
      description,
      source: 'feishu',
      requester: params.openId,
      feishuChatId: params.chatId,
      feishuMessageId: params.messageId,
    });
    if (params.messageId) {
      await finalizeRemoteCommand(`feishu-msg:${params.messageId}`, 'succeeded', { requirementId: job.id });
    }
    return { card: buildRequirementApprovalCard(job) };
  }

  // /summary or /汇总 — full iteration progress & rollup across rounds
  if (/^\/(?:summary|汇总|进度)\b/i.test(raw)) {
    const [jobs, focus] = await Promise.all([
      listRequirementJobs({ limit: 15 }),
      getCurrentFocus(),
    ]);
    return { card: buildIterationSummaryCard({ jobs, focus }) };
  }

  // /reqs — list recent requirements
  if (/^\/(?:reqs|需求列表)\b/i.test(raw)) {
    const jobs = await listRequirementJobs({ limit: 8 });
    if (jobs.length === 0) {
      return { text: '📭 当前还没有需求记录。直接发送 `/req 你的需求描述` 即可触发全自动闭环开发。' };
    }
    const lines = [
      '📋 最近需求闭环状态：',
      ...jobs.map(j => `- \`${j.id}\` [${j.status}] ${j.title}${j.githubPrUrl ? ` (${j.githubPrUrl})` : ''}`),
    ];
    return { text: lines.join('\n') };
  }

  // /status — interactive control status card
  if (/^\/(?:status|状态)\b/i.test(raw)) {
    const [snap, focus, recentRequirements] = await Promise.all([
      taskRunner.getSnapshot(),
      getCurrentFocus(),
      listRequirementJobs({ limit: 5 }),
    ]);
    return {
      card: buildStatusControlCard({
        emergencyPaused: snap.emergencyPaused,
        tasks: snap.tasks,
        focus,
        recentRequirements,
      }),
    };
  }

  // /digest — on-demand 3-min morning brief
  if (/^\/(?:digest|早报|汇报)\b/i.test(raw)) {
    const [focus, runs24h, awaiting, emergencyPaused] = await Promise.all([
      getCurrentFocus(),
      listAutomationRuns({ sinceHours: 24, limit: 100 }),
      listRequirementJobs({ status: 'awaiting_approval', limit: 10 }),
      isGlobalEmergencyPaused(),
    ]);
    const digest = buildDailyDigest(cwd, { includeExternalProbe: true });
    return {
      card: buildDailyBriefCard({
        digest,
        focus,
        runs24h,
        awaitingRequirements: awaiting,
        emergencyPaused,
      }),
    };
  }

  // /focus [natural language]
  const focusMatch = raw.match(/^\/(?:focus|方向)(?:\s+([\s\S]+))?$/i);
  if (focusMatch) {
    const current = await getCurrentFocus();
    const arg = (focusMatch[1] ?? '').trim();
    if (!arg) {
      const lines = [
        `🧭 当前方向锁（${current.weekOf} · 模式: ${current.mode}）：`,
        ...current.focuses.map(f => `- ${f.id} (${f.weight}%): ${f.title}`),
        current.nonGoals.length > 0 ? `🚫 禁碰清单：${current.nonGoals.map(n => n.description).join('；')}` : '',
        '',
        '发送 `/focus 本周专注量化回测闭环，别碰新闻正则` 即可生成预览卡一键切换。',
      ].filter(Boolean);
      return { text: lines.join('\n') };
    }
    const parsed = parseNaturalLanguageFocus(arg, current);
    return {
      card: buildFocusPreviewCard({
        rawInput: arg,
        mode: parsed.mode,
        title: parsed.focuses[0].title,
        subsystems: parsed.focuses[0].subsystems,
      }),
    };
  }

  // /pause <taskId> | /resume <taskId> | /run <taskId>
  const pauseMatch = raw.match(/^\/(?:pause|暂停)\s+([a-z0-9_-]+)(?:\s+(.+))?$/i);
  if (pauseMatch) {
    const [, taskId, reason] = pauseMatch;
    try {
      await taskRunner.pauseTask(taskId, params.openId, reason?.trim() || '飞书指令暂停', 'feishu');
      return { text: `⏸️ 已暂停定时任务 \`${taskId}\`。发送 \`/resume ${taskId}\` 可恢复。` };
    } catch (err) {
      return { text: `⛔ 暂停失败：${err instanceof Error ? err.message : String(err)}` };
    }
  }

  const resumeMatch = raw.match(/^\/(?:resume|恢复)\s+([a-z0-9_-]+)$/i);
  if (resumeMatch) {
    const [, taskId] = resumeMatch;
    await taskRunner.resumeTask(taskId, params.openId, 'feishu');
    return { text: `▶️ 已恢复定时任务 \`${taskId}\` 并清零连败熔断状态。` };
  }

  const runMatch = raw.match(/^\/(?:run|trigger|执行)\s+([a-z0-9_-]+)$/i);
  if (runMatch) {
    const [, taskId] = runMatch;
    try {
      const rec = await taskRunner.triggerTask(taskId, params.openId, 'feishu', 'feishu');
      return { text: `⚡ 已触发 \`${taskId}\`：状态 \`${rec.status}\`（${rec.summary ?? '完成'}）` };
    } catch (err) {
      return { text: `❌ 触发失败：${err instanceof Error ? err.message : String(err)}` };
    }
  }

  // /stop — asymmetric emergency pause (protects order-recovery & slTpEngine)
  if (/^\/(?:stop|急停)\b/i.test(raw)) {
    const res = await taskRunner.setEmergencyPause(true, params.openId, '飞书 /stop 紧急指令', 'feishu');
    return {
      text: `🛑 已触发全局非生命线自动化急停！\n受保护核心链路持续运行：${res.protectedCriticalTasks.join(', ') || 'order-recovery, slTpEngine'}。`,
    };
  }

  // /sync-issues — trigger GitHub Issue/PR bidirectional sync
  if (/^\/(?:sync-issues|同步issue)\b/i.test(raw)) {
    const res = await requirementPipeline.syncGithubIssuesAndPrs();
    return {
      text: `🔄 GitHub 双向同步完成：\n- 新接单 Issue：${res.ingestedIssues.length > 0 ? res.ingestedIssues.join(', ') : '无'}\n- 已同步 PR：${res.syncedPrs.length > 0 ? res.syncedPrs.join(', ') : '无'}`,
    };
  }

  // /code <reqId> or /代码 <reqId> — inspect real code diff & per-file summary directly in Feishu
  const codeMatch = raw.match(/^\/(?:code|代码|diff)\s+([a-zA-Z0-9/_-]+)$/i);
  if (codeMatch) {
    const target = codeMatch[1];
    const req = await getRequirementJob(target);
    if (!req) {
      return { text: `❓ 未找到需求：\`${target}\`，可发 \`/reqs\` 查看近期任务 ID。` };
    }
    const diffText = await loadRequirementCodeDiffText(req, cwd);
    const whatChanged = (req.verification as { whatChanged?: RequirementCodeChangeItem[] } | undefined)?.whatChanged;
    return { card: buildRequirementCodeDiffCard(req, diffText, whatChanged) };
  }

  // /detail <id> — zero-VPN detail inspection right inside Feishu
  const detailMatch = raw.match(/^\/(?:detail|详情)\s+([a-zA-Z0-9/_-]+)$/i);
  if (detailMatch) {
    const target = detailMatch[1];
    const req = await getRequirementJob(target);
    if (req) {
      const fullMd = loadRequirementFullReportMarkdown(req, cwd);
      return { card: buildRequirementFullReportCard(req, fullMd) };
    }
    const cards = listChangeCards(cwd);
    const card = cards.find(c => c.id === target || `${c.date}/${c.id}` === target);
    if (card) {
      return {
        text: [
          `📄 Change Card \`${card.date}/${card.id}\` [Tier ${card.tier} · ${card.status}]`,
          `摘要：${card.summary}`,
          `动机：${card.motivation}`,
          `文件 (+${card.linesAdded}/-${card.linesDeleted})：${card.files.join(', ')}`,
          `指标：${card.beforeAfterMetrics.join('；')}`,
          `回滚：${card.rollbackCmd}`,
        ].join('\n'),
      };
    }
    return { text: `❓ 未找到需求或 Change Card：\`${target}\`` };
  }

  return { card: buildHelpControlCard() };
}

function loadRequirementFullReportMarkdown(
  req: { id: string; title: string; resultSummary?: string | null; description: string; verification?: Record<string, unknown> },
  cwd: string,
): string {
  const v = (req.verification ?? {}) as { reportFilePath?: string | null; reportExcerpt?: string | null; beforeAfterMetrics?: string[]; openIssues?: string[] };
  const candidates = [
    v.reportFilePath,
    path.join(cwd, 'reports', 'control-plane', 'requirement-reports', `${req.id}.md`),
  ].filter((p): p is string => Boolean(p));

  for (const filePath of candidates) {
    try {
      if (existsSync(filePath)) {
        const content = readFileSync(filePath, 'utf8').trim();
        if (content) return content;
      }
    } catch {
      // fall through
    }
  }
  if (v.reportExcerpt && v.reportExcerpt.trim()) return v.reportExcerpt.trim();

  const parts = [`**核心结论**：${req.resultSummary || req.description}`];
  if (Array.isArray(v.beforeAfterMetrics) && v.beforeAfterMetrics.length > 0) {
    parts.push('', '**关键指标**', ...v.beforeAfterMetrics.map(m => `- ${m}`));
  }
  if (Array.isArray(v.openIssues) && v.openIssues.length > 0) {
    parts.push('', '**风险与建议**', ...v.openIssues.map(i => `- ${i}`));
  }
  return parts.join('\n');
}

async function loadRequirementCodeDiffText(
  req: { id: string; commitSha?: string | null; verification?: Record<string, unknown> },
  cwd: string,
): Promise<string> {
  const v = (req.verification ?? {}) as { codeDiffPath?: string | null; codeDiffExcerpt?: string | null; files?: string[] };
  const candidates = [
    v.codeDiffPath,
    path.join(cwd, 'reports', 'control-plane', 'requirement-reports', `${req.id}.diff`),
  ].filter((p): p is string => Boolean(p));

  for (const filePath of candidates) {
    try {
      if (existsSync(filePath)) {
        const content = readFileSync(filePath, 'utf8').trim();
        if (content) return content;
      }
    } catch {
      // fall through
    }
  }
  if (v.codeDiffExcerpt && v.codeDiffExcerpt.trim()) return v.codeDiffExcerpt.trim();

  if (req.commitSha && /^[0-9a-f]{7,40}$/i.test(req.commitSha)) {
    const codeFiles = (v.files ?? []).filter(f => /\.(ts|tsx|js|jsx|mjs|cjs|py|html|css|sql|sh)$/i.test(f));
    const args = codeFiles.length > 0
      ? ['show', '--stat', '--patch', req.commitSha, '--', ...codeFiles.slice(0, 6)]
      : ['show', '--stat', req.commitSha];
    const res = await runCommandAsync('git', args, { cwd, timeoutMs: 15_000 });
    if (res.ok && res.stdout.trim()) return res.stdout.trim();
  }
  return '（该轮暂无可展示的代码 Diff）';
}

/** 处理飞书治理控制面卡片按钮回调（HMAC 验签 + TTL + Drop-on-Wake + PG 幂等占坑） */
export async function handleFeishuGovernanceCardAction(
  eventData: FeishuCardActionEvent,
  cwd = process.cwd(),
): Promise<{ toast?: string; card?: Record<string, unknown> }> {
  const openId = eventData.open_id;
  if (!isFeishuAdminOpenId(openId)) {
    return { toast: '⛔ 无权限：仅管理员本人可操作' };
  }

  const verified = verifyGovernanceAction(eventData.action?.value ?? {});
  if (!verified.ok || !verified.payload) {
    if (verified.reason === 'EXPIRED') {
      return { toast: '⏱️ 该卡片按钮已超时失效，请重新触发 /status 或 /digest 获取最新卡片' };
    }
    return { toast: `⛔ 签名校验失败 (${verified.reason ?? 'INVALID'})` };
  }

  const payload = verified.payload;
  const isReadOnlyAction =
    payload.actionType === 'req_view_report' ||
    payload.actionType === 'req_view_code' ||
    payload.actionType === 'show_summary' ||
    payload.actionType === 'show_goals' ||
    payload.actionType === 'show_digest' ||
    payload.actionType === 'show_status';
  const idempotencyKey = `feishu:${payload.actionId}:${payload.actionType}`;

  if (!isReadOnlyAction) {
    const claim = await claimRemoteCommand({
      idempotencyKey,
      actionId: payload.actionId,
      actionType: payload.actionType,
      actor: openId,
      channel: 'feishu_ws',
      targetId: payload.targetId,
      targetHash: payload.targetHash,
      expiresAt: new Date(payload.expiresAt).toISOString(),
    });

    if (!claim.claimed) {
      return { toast: `ℹ️ 该操作已处理过（状态：${claim.existing?.status ?? 'done'}），自动防重忽略` };
    }
  }

  try {
    let resultCard: Record<string, unknown> | undefined;
    let toast = '✅ 操作成功';

    switch (payload.actionType) {
      case 'req_view_report': {
        const currentJob = await getRequirementJob(payload.targetId);
        if (!currentJob) {
          return { toast: `❓ 未找到需求 ${payload.targetId}` };
        }
        const fullMd = loadRequirementFullReportMarkdown(currentJob, cwd);
        const fullCard = buildRequirementFullReportCard(currentJob, fullMd);
        await sendMessageToUser(openId, { card: fullCard });
        return { toast: '📄 已发送完整分析报告到聊天窗口' };
      }
      case 'req_view_code': {
        const currentJob = await getRequirementJob(payload.targetId);
        if (!currentJob) {
          return { toast: `❓ 未找到需求 ${payload.targetId}` };
        }
        const diffText = await loadRequirementCodeDiffText(currentJob, cwd);
        const whatChanged = (currentJob.verification as { whatChanged?: RequirementCodeChangeItem[] } | undefined)?.whatChanged;
        const codeCard = buildRequirementCodeDiffCard(currentJob, diffText, whatChanged);
        await sendMessageToUser(openId, { card: codeCard });
        return { toast: '💻 已发送代码改动明细到聊天窗口' };
      }
      case 'show_goals': {
        const [goals, focus] = await Promise.all([
          listIterationGoals({ limit: 15 }),
          getCurrentFocus(),
        ]);
        await sendMessageToUser(openId, { card: buildGoalListCard({ goals, focus }) });
        return { toast: '🎯 已发送长期目标总进度' };
      }
      case 'goal_run_now': {
        const g = await getIterationGoal(payload.targetId);
        if (!g) {
          await finalizeRemoteCommand(idempotencyKey, 'rejected', undefined, 'NOT_FOUND');
          return { toast: `❓ 未找到目标 ${payload.targetId}` };
        }
        void goalAutopilot.advanceGoalOnce(payload.targetId, 'manual').catch(err => {
          logger.error(`Feishu button goal_run_now failed for ${payload.targetId}:`, err);
        });
        toast = `⚡ 已立即启动 ${payload.targetId} 下一轮迭代`;
        break;
      }
      case 'goal_pause': {
        const g = await goalAutopilot.pauseGoal(payload.targetId, openId, '飞书卡片暂停', 'feishu_ws');
        resultCard = buildGoalProgressCard(g);
        toast = `⏸️ 已暂停目标 ${g.id}`;
        break;
      }
      case 'goal_resume': {
        const g = await goalAutopilot.resumeGoal(payload.targetId, openId, 'feishu_ws', false);
        resultCard = buildGoalProgressCard(g);
        toast = `▶️ 已恢复定时推进 ${g.id}`;
        break;
      }
      case 'goal_stop': {
        const g = await goalAutopilot.stopGoal(payload.targetId, openId, '飞书卡片终止', 'feishu_ws');
        resultCard = buildGoalProgressCard(g);
        toast = `🛑 已终止目标 ${g.id}`;
        break;
      }
      case 'goal_extend': {
        const g = await goalAutopilot.extendGoalQuota(payload.targetId, openId, 3, 5, 'feishu_ws');
        resultCard = buildGoalProgressCard(g);
        toast = `▶️ 已追加 3 轮 / $5 预算并立即继续推进`;
        break;
      }
      case 'show_summary': {
        const [jobs, focus] = await Promise.all([
          listRequirementJobs({ limit: 15 }),
          getCurrentFocus(),
        ]);
        const summaryCard = buildIterationSummaryCard({ jobs, focus });
        await sendMessageToUser(openId, { card: summaryCard });
        return { toast: '📚 已发送累计迭代汇总' };
      }
      case 'show_digest': {
        const [focus, runs24h, awaiting, emergencyPaused] = await Promise.all([
          getCurrentFocus(),
          listAutomationRuns({ sinceHours: 24, limit: 100 }),
          listRequirementJobs({ status: 'awaiting_approval', limit: 10 }),
          isGlobalEmergencyPaused(),
        ]);
        const digest = buildDailyDigest(cwd, { includeExternalProbe: true });
        const briefCard = buildDailyBriefCard({
          digest,
          focus,
          runs24h,
          awaitingRequirements: awaiting,
          emergencyPaused,
        });
        await sendMessageToUser(openId, { card: briefCard });
        return { toast: '📰 已发送今日总控早报' };
      }
      case 'req_next_step': {
        const currentJob = await getRequirementJob(payload.targetId);
        if (!currentJob) {
          await finalizeRemoteCommand(idempotencyKey, 'rejected', undefined, 'NOT_FOUND');
          return { toast: `❓ 未找到上一轮需求 ${payload.targetId}` };
        }
        const idx = Number(payload.extra?.stepIndex ?? '0');
        const nextSteps = (currentJob.verification as { nextSteps?: RequirementNextStepItem[] } | undefined)?.nextSteps ?? [];
        const chosen = nextSteps[idx];
        if (!chosen) {
          await finalizeRemoteCommand(idempotencyKey, 'rejected', undefined, 'STEP_NOT_FOUND');
          return { toast: '⚠️ 未找到对应的下一步推荐方案' };
        }
        const nextJob = await requirementPipeline.submitRequirement({
          title: `${chosen.title}（承接 ${currentJob.id}）`,
          description: [
            `承接上一轮 [${currentJob.id}]「${currentJob.title}」的结论继续迭代。`,
            `上一轮结论：${currentJob.resultSummary ?? ''}`,
            '',
            `本轮执行方向（${chosen.title}）：`,
            chosen.prompt,
          ].join('\n'),
          source: 'feishu',
          requester: openId,
          subsystem: currentJob.subsystem,
          feishuChatId: currentJob.feishuChatId ?? undefined,
        });
        await sendMessageToUser(openId, { card: buildRequirementApprovalCard(nextJob) });
        toast = `🚀 已启动下一轮：${chosen.title}`;
        break;
      }
      case 'req_approve_merge': {
        const currentJob = await getRequirementJob(payload.targetId);
        if (!currentJob) {
          await finalizeRemoteCommand(idempotencyKey, 'rejected', undefined, 'NOT_FOUND');
          return { toast: `❓ 未找到需求 ${payload.targetId}` };
        }
        const expectedHash = currentJob.commitSha ?? currentJob.updatedAt;
        if (!payload.targetHash || payload.targetHash !== expectedHash) {
          await finalizeRemoteCommand(idempotencyKey, 'rejected', undefined, 'STALE_BASE');
          return { toast: '⚠️ 分支或状态已变动，旧审批卡已自动作废，请重新获取最新卡片' };
        }
        const res = await requirementPipeline.approveAndMergeRequirement(
          payload.targetId,
          openId,
          'feishu_ws',
          '飞书卡片一键批准合入',
        );
        resultCard = buildRequirementApprovalCard(res.job);
        toast = `🚀 已批准并合入 ${res.job.id}`;
        break;
      }
      case 'req_reject': {
        const currentJob = await getRequirementJob(payload.targetId);
        if (!currentJob) {
          await finalizeRemoteCommand(idempotencyKey, 'rejected', undefined, 'NOT_FOUND');
          return { toast: `❓ 未找到需求 ${payload.targetId}` };
        }
        const expectedHash = currentJob.commitSha ?? currentJob.updatedAt;
        if (payload.targetHash && payload.targetHash !== expectedHash) {
          await finalizeRemoteCommand(idempotencyKey, 'rejected', undefined, 'STALE_BASE');
          return { toast: '⚠️ 需求状态已变动，旧驳回卡已作废，请刷新 /reqs 后操作' };
        }
        const res = await requirementPipeline.rejectRequirement(
          payload.targetId,
          openId,
          'feishu_ws',
          '飞书卡片一键驳回',
        );
        resultCard = buildRequirementApprovalCard(res.job);
        toast = `⛔ 已驳回 ${res.job.id}`;
        break;
      }
      case 'req_rollback': {
        const currentJob = await getRequirementJob(payload.targetId);
        if (!currentJob) {
          await finalizeRemoteCommand(idempotencyKey, 'rejected', undefined, 'NOT_FOUND');
          return { toast: `❓ 未找到需求 ${payload.targetId}` };
        }
        if (!currentJob.commitSha || !payload.targetHash || payload.targetHash !== currentJob.commitSha) {
          await finalizeRemoteCommand(idempotencyKey, 'rejected', undefined, 'STALE_BASE');
          return { toast: '⚠️ 目标提交已变化，旧回滚卡已自动作废，请重新核对' };
        }
        const res = await requirementPipeline.rollbackRequirement(
          payload.targetId,
          openId,
          'feishu_ws',
          '飞书卡片一键安全回滚',
        );
        resultCard = buildRequirementApprovalCard(res.job);
        toast = `↩️ 已安全回滚至 ${res.rollbackSha.slice(0, 8)}`;
        break;
      }
      case 'task_pause': {
        await taskRunner.pauseTask(payload.targetId, openId, '飞书卡片暂停', 'feishu_ws');
        toast = `⏸️ 已暂停 ${payload.targetId}`;
        break;
      }
      case 'task_resume': {
        await taskRunner.resumeTask(payload.targetId, openId, 'feishu_ws');
        toast = `▶️ 已恢复 ${payload.targetId}`;
        break;
      }
      case 'emergency_pause': {
        await taskRunner.setEmergencyPause(true, openId, '飞书卡片一键急停', 'feishu_ws');
        toast = '🛑 已开启全局非生命线自动化急停';
        break;
      }
      case 'emergency_resume': {
        await taskRunner.setEmergencyPause(false, openId, '飞书卡片解除急停', 'feishu_ws');
        toast = '▶️ 已解除全局自动化急停';
        break;
      }
      case 'focus_apply': {
        const current = await getCurrentFocus();
        const rawInput = payload.extra?.rawInput || payload.targetId;
        const parsed = parseNaturalLanguageFocus(rawInput, current);
        const saved = await updateCurrentFocus(
          {
            mode: parsed.mode,
            focuses: parsed.focuses,
            nonGoals: parsed.nonGoals,
            notes: parsed.notes,
            updatedBy: openId,
            sourceChannel: 'feishu_ws',
          },
          cwd,
        );
        toast = `🧭 方向锁已更新（${saved.weekOf} · ${saved.mode}）`;
        break;
      }
      case 'show_status': {
        const [snap, focus, recentRequirements] = await Promise.all([
          taskRunner.getSnapshot(),
          getCurrentFocus(),
          listRequirementJobs({ limit: 5 }),
        ]);
        resultCard = buildStatusControlCard({
          emergencyPaused: snap.emergencyPaused,
          tasks: snap.tasks,
          focus,
          recentRequirements,
        });
        toast = '🔄 状态已刷新';
        break;
      }
      default:
        toast = `⚠️ 未知控制面动作：${payload.actionType}`;
    }

    if (!isReadOnlyAction) {
      await finalizeRemoteCommand(idempotencyKey, 'succeeded', { toast });
    }
    if (resultCard && eventData.open_message_id) {
      await updateMessage(eventData.open_message_id, resultCard).catch(() => {});
    }
    return { toast, card: resultCard };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!isReadOnlyAction) {
      await finalizeRemoteCommand(idempotencyKey, 'failed', undefined, msg);
    }
    return { toast: `❌ 执行失败：${msg.slice(0, 120)}` };
  }
}

/** 处理 WS 文本事件：带 message_id 去重与秒/毫秒时间戳归一化 */
export async function dispatchFeishuWsTextMessage(data: Record<string, unknown>): Promise<FeishuControlReply | null> {
  const sender = data?.sender as { sender_id?: { open_id?: string } } | undefined;
  const openId = sender?.sender_id?.open_id;
  const message = data?.message as {
    message_id?: string;
    message_type?: string;
    content?: string;
    chat_id?: string;
    create_time?: string | number;
  } | undefined;
  if (!openId || !message || message.message_type !== 'text') return null;
  if (isDuplicateWsMessage(message.message_id)) {
    logger.info(`Ignored duplicate Feishu WS message_id=${message.message_id}`);
    return null;
  }
  let text = '';
  try {
    text = (JSON.parse(message.content || '{}') as { text?: string }).text ?? '';
  } catch {
    text = String(message.content ?? '');
  }
  const createTimeMs = normalizeFeishuTimestampMs(message.create_time);
  const reply = await handleFeishuControlTextMessage({
    openId,
    chatId: message.chat_id,
    messageId: message.message_id,
    text,
    createTimeMs,
  });
  if (reply.card) {
    await sendMessageToUser(openId, { card: reply.card });
  } else if (reply.text) {
    await sendMessageToUser(openId, { text: reply.text });
  }
  return reply;
}

/** 处理 WS 卡片回调：统一经由 handleCardAction 路由（同时兼容治理控制卡与只读交易信号卡，并维持禁止下单红线） */
export async function dispatchFeishuWsCardAction(data: Record<string, unknown>): Promise<{
  toast?: { type: string; content: string };
  card?: { type: string; data: Record<string, unknown> };
}> {
  const operator = data?.operator as { open_id?: string; user_id?: string } | undefined;
  const context = data?.context as { open_message_id?: string } | undefined;
  const action = data?.action as { value?: Record<string, unknown>; tag?: string; option?: string } | undefined;
  const eventData: FeishuCardActionEvent = {
    open_id: operator?.open_id ?? String(data?.open_id ?? ''),
    user_id: operator?.user_id ?? String(data?.user_id ?? ''),
    open_message_id: context?.open_message_id ?? String(data?.open_message_id ?? ''),
    action: {
      value: action?.value ?? {},
      tag: action?.tag ?? 'button',
      option: action?.option,
    },
  };
  const res = await handleCardAction(eventData);
  return {
    toast: res?.toast ? { type: 'info', content: res.toast } : undefined,
    card: res?.card ? { type: 'raw', data: res.card } : undefined,
  };
}

/**
 * 启动飞书开放平台官方 WebSocket 长连接客户端（零公网 IP、国内直连毫秒级）
 * 严格延迟到显式调用时才初始化，确保 import 期零副作用。
 */
export async function startFeishuControlWs(): Promise<boolean> {
  registerGovernanceCardHandler(eventData => handleFeishuGovernanceCardAction(eventData));

  const enabled = process.env.FEISHU_CONTROL_WS_ENABLED === 'true' || config.FEISHU_CONTROL_WS_ENABLED;
  const appId = (process.env.FEISHU_APP_ID ?? config.FEISHU_APP_ID ?? '').trim();
  const appSecret = (process.env.FEISHU_APP_SECRET ?? config.FEISHU_APP_SECRET ?? '').trim();

  if (!enabled || !appId || !appSecret) {
    logger.info('Feishu WS Control Plane not started (set FEISHU_CONTROL_WS_ENABLED=true, FEISHU_APP_ID, FEISHU_APP_SECRET to activate)');
    return false;
  }

  if (wsActive && wsClient) return true;

  const dispatcher = new lark.EventDispatcher({
    encryptKey: (process.env.FEISHU_ENCRYPT_KEY ?? config.FEISHU_ENCRYPT_KEY ?? '') || undefined,
    verificationToken: (process.env.FEISHU_VERIFICATION_TOKEN ?? config.FEISHU_VERIFICATION_TOKEN ?? '') || undefined,
  }).register({
    'im.message.receive_v1': async (data: Record<string, unknown>) => {
      try {
        await dispatchFeishuWsTextMessage(data);
      } catch (err) {
        logger.error('Feishu WS im.message.receive_v1 error:', err);
      }
    },
    'card.action.trigger': async (data: Record<string, unknown>) => {
      return dispatchFeishuWsCardAction(data);
    },
  });

  wsClient = new lark.WSClient({
    appId,
    appSecret,
    loggerLevel: lark.LoggerLevel.warn,
  });
  await wsClient.start({ eventDispatcher: dispatcher });
  wsActive = true;
  logger.info('Feishu WS Control Plane connected (outbound long-connection, zero public port)');
  return true;
}

export async function stopFeishuControlWs(): Promise<void> {
  wsActive = false;
  if (wsClient && typeof (wsClient as unknown as { close?: () => void }).close === 'function') {
    try {
      (wsClient as unknown as { close: () => void }).close();
    } catch {
      // Ignore close error
    }
  }
  wsClient = null;
}

export function isFeishuControlWsActive(): boolean {
  return wsActive;
}
