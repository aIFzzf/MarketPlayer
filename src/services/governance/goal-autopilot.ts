import crypto from 'crypto';
import { logger } from '../../utils/logger';
import { isAICostBrakeActive } from '../ai/pricing';
import { isGlobalEmergencyPaused, recordAuditDecision } from './control-plane-store';
import { getCurrentFocus } from './focus-service';
import {
  createIterationGoal,
  getIterationGoal,
  listIterationGoals,
  updateIterationGoal,
  type GoalRoundRecord,
  type IterationGoal,
} from './goal-store';
import { classifyRequirementIntent } from './requirement-executor';
import { requirementPipeline, type RequirementPipeline } from './requirement-pipeline';
import type {
  RequirementCodeChangeItem,
  RequirementGoalProgress,
  RequirementMetricItem,
  RequirementNextStepItem,
} from './requirement-report';
import type { RequirementJob, RequirementSource } from './types';

export interface CreateGoalInput {
  title: string;
  description?: string;
  targetCriteria?: string;
  source: RequirementSource;
  requester: string;
  feishuChatId?: string;
  subsystem?: string;
  allowedPaths?: string[];
  intervalMinutes?: number;
  maxRounds?: number;
  budgetUsd?: number;
  maxConsecutiveNoProgress?: number;
  runImmediately?: boolean;
}

export type GoalNotifyCallback = (event: {
  kind: 'created' | 'round_progress' | 'achieved' | 'needs_human' | 'blocked';
  goal: IterationGoal;
  latestJob?: RequirementJob | null;
  message: string;
}) => Promise<void> | void;

const DEFAULT_INTERVAL_MIN = 120;
const DEFAULT_MAX_ROUNDS = 6;
const DEFAULT_BUDGET_USD = 8.0;
const DEFAULT_MAX_NO_PROGRESS = 3;

/**
 * 解析手机端自然语言 `/goal [每30分钟 最多8轮 预算15] 长线量化年化10%` 中的可选调度参数
 */
export function parseGoalCommandText(raw: string): {
  title: string;
  description: string;
  intervalMinutes: number;
  maxRounds: number;
  budgetUsd: number;
} {
  let text = raw.trim();
  let intervalMinutes = DEFAULT_INTERVAL_MIN;
  let maxRounds = DEFAULT_MAX_ROUNDS;
  let budgetUsd = DEFAULT_BUDGET_USD;

  // Support optional bracket header like [每30分钟 最多8轮 预算15] or （每4小时 10轮）
  const bracketMatch = text.match(/^[[\(（]([^\]\)）]{2,80})[\]\)）]\s*([\s\S]+)$/);
  const optRegion = bracketMatch ? bracketMatch[1] : text.slice(0, 80);
  if (bracketMatch) {
    text = bracketMatch[2].trim();
  }

  const minMatch = optRegion.match(/每\s*(\d{1,3})\s*(?:分钟|分|min|m)/i);
  const hourMatch = optRegion.match(/每\s*(\d{1,2})\s*(?:小时|时|h)/i);
  const dayMatch = optRegion.match(/每天|每日/);
  if (minMatch) {
    intervalMinutes = Math.min(Math.max(Number(minMatch[1]), 15), 1440);
  } else if (hourMatch) {
    intervalMinutes = Math.min(Math.max(Number(hourMatch[1]) * 60, 15), 1440);
  } else if (dayMatch) {
    intervalMinutes = 24 * 60;
  }

  const roundsMatch = optRegion.match(/(?:最多|共|上限)?\s*(\d{1,2})\s*轮/);
  if (roundsMatch) {
    maxRounds = Math.min(Math.max(Number(roundsMatch[1]), 1), 20);
  }

  const budgetMatch = optRegion.match(/(?:预算|\$)\s*(\d{1,2}(?:\.\d+)?)/i);
  if (budgetMatch) {
    budgetUsd = Math.min(Math.max(Number(budgetMatch[1]), 1), 50);
  }

  const [firstLine, ...rest] = text.split(/\r?\n/);
  const title = (firstLine || text).trim().slice(0, 120);
  const description = rest.length > 0 ? text : title;
  return { title, description, intervalMinutes, maxRounds, budgetUsd };
}

function evaluateRoundProgress(job: RequirementJob): {
  achieved: boolean;
  improved: boolean;
  keyMetric: string;
  whatChangedSummary: string;
  nextStepPlan: string | null;
  costUsd: number;
} {
  const v = (job.verification ?? {}) as {
    passed?: boolean;
    metrics?: RequirementMetricItem[];
    beforeAfterMetrics?: string[];
    whatChanged?: RequirementCodeChangeItem[];
    nextSteps?: RequirementNextStepItem[];
    goalProgress?: RequirementGoalProgress | null;
    tokenCostUsd?: number | null;
  };

  const headline = (job.resultSummary ?? '').trim();
  const isNegative = /^reject|不采用|未达标|未通过|失败/i.test(headline);
  const jobSucceeded = job.status === 'awaiting_approval' && v.passed !== false;

  const gp = v.goalProgress;
  // Safeguard: NEVER mark achieved if tsc/checks failed or headline explicitly rejected
  const achieved = Boolean(jobSucceeded && !isNegative && gp?.achieved === true);
  const improved = Boolean(
    jobSucceeded &&
      !isNegative &&
      (gp ? gp.improved || gp.achieved : true),
  );

  const keyMetric =
    gp?.bestMetricSummary ||
    (v.metrics?.[0] ? `${v.metrics[0].name} ${v.metrics[0].value}` : '') ||
    (v.beforeAfterMetrics?.[0] && !/^requirement_status:/i.test(v.beforeAfterMetrics[0]) ? v.beforeAfterMetrics[0] : '') ||
    '无新增量化指标';

  const whatChangedSummary = Array.isArray(v.whatChanged) && v.whatChanged.length > 0
    ? v.whatChanged.slice(0, 3).map(c => `${c.file}(${c.action})`).join('、')
    : '见本轮代码改动';

  const nextStep = v.nextSteps?.[0];
  const nextStepPlan = nextStep
    ? `${nextStep.title}：${nextStep.rationale} ||PROMPT|| ${nextStep.prompt}`
    : null;

  const costUsd = typeof v.tokenCostUsd === 'number' && Number.isFinite(v.tokenCostUsd) ? v.tokenCostUsd : 0;
  return { achieved, improved, keyMetric, whatChangedSummary, nextStepPlan, costUsd };
}

/**
 * 目标驱动定时巡检持续推进引擎（gov-goal-autopilot）：
 * - 用户下达一次长期目标 `/goal ...` 后，按定时节奏自动检查进度并推进下一轮；
 * - 有效进展自动从 `bestCommitSha` 累加，未达标实验只沉淀教训不污染代码且绝不重复死胡同；
 * - 达标自动停跑并推送最终合入卡；触达轮数/预算/连卡上限或 Tier 3 / 全局急停 / 费用刹车时安全暂停。
 */
export class GoalAutopilot {
  private notifyCb: GoalNotifyCallback | null = null;
  private activeGoalRunId: string | null = null;

  constructor(private readonly pipeline: RequirementPipeline = requirementPipeline) {}

  setNotifyCallback(cb: GoalNotifyCallback | null): void {
    this.notifyCb = cb;
  }

  private async notify(event: Parameters<GoalNotifyCallback>[0]): Promise<void> {
    if (!this.notifyCb) return;
    try {
      await this.notifyCb(event);
    } catch (err) {
      logger.warn(`GoalAutopilot notify(${event.kind}) failed for ${event.goal.id}:`, err);
    }
  }

  /** 创建持续推进目标，并可立即启动第 1 轮 */
  async createGoal(input: CreateGoalInput): Promise<IterationGoal> {
    const title = input.title.trim();
    const description = (input.description || input.title).trim();
    if (title.length < 3) {
      throw new RangeError('目标描述至少需要 3 个字符');
    }

    const classified = classifyRequirementIntent({
      title,
      description,
      subsystem: input.subsystem,
      allowedPaths: input.allowedPaths,
    });

    if (classified.estimatedTier === 3) {
      throw new RangeError(`⛔ 目标命中 Tier 3 红线禁止自动持续推进：${classified.tier3Reasons.join('；')}`);
    }

    const dateTag = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const id = `goal-${dateTag}-${crypto.randomBytes(3).toString('hex')}`;
    const now = new Date().toISOString();
    const intervalMinutes = Math.min(Math.max(input.intervalMinutes ?? DEFAULT_INTERVAL_MIN, 15), 1440);
    const maxRounds = Math.min(Math.max(input.maxRounds ?? DEFAULT_MAX_ROUNDS, 1), 20);
    const budgetUsd = Math.min(Math.max(input.budgetUsd ?? DEFAULT_BUDGET_USD, 1), 50);

    const goal: IterationGoal = {
      id,
      title,
      description,
      targetCriteria: (input.targetCriteria || description).trim(),
      source: input.source,
      requester: input.requester,
      feishuChatId: input.feishuChatId ?? null,
      subsystem: classified.subsystem,
      allowedPaths: classified.allowedPaths,
      status: 'active',
      intervalMinutes,
      maxRounds,
      currentRound: 0,
      budgetUsd,
      spentUsd: 0,
      maxConsecutiveNoProgress: Math.min(Math.max(input.maxConsecutiveNoProgress ?? DEFAULT_MAX_NO_PROGRESS, 1), 10),
      consecutiveNoProgress: 0,
      roundHistory: [],
      nextRunAt: input.runImmediately === false
        ? new Date(Date.now() + intervalMinutes * 60_000).toISOString()
        : now,
      lastRunAt: null,
      createdAt: now,
      updatedAt: now,
    };

    await createIterationGoal(goal);
    await recordAuditDecision({
      eventType: 'goal_created',
      actor: input.requester,
      channel: input.source,
      targetType: 'iteration_goal',
      targetId: goal.id,
      decision: 'active',
      note: title,
      payload: { intervalMinutes, maxRounds, budgetUsd, subsystem: goal.subsystem },
    });

    await this.notify({
      kind: 'created',
      goal,
      message: `🎯 已创建持续推进目标 [${goal.id}]「${goal.title}」（每 ${intervalMinutes} 分钟自动巡检，上限 ${maxRounds} 轮 / $${budgetUsd}）`,
    });

    if (input.runImmediately !== false) {
      void this.advanceGoalOnce(goal.id, 'initial').catch(err => {
        logger.error(`GoalAutopilot initial round failed for ${goal.id}:`, err);
      });
    }

    return goal;
  }

  /** 由 TaskRunner 定时任务（每 5 分钟）调用：扫描到期且活跃的目标并推进 1 轮（全局串行防过载） */
  async runScheduledTick(): Promise<{ checked: number; advancedGoalId: string | null; summary: string }> {
    if (this.activeGoalRunId) {
      return {
        checked: 0,
        advancedGoalId: null,
        summary: `目标 ${this.activeGoalRunId} 正在执行中，跳过本轮定时重叠调度`,
      };
    }
    if (await isGlobalEmergencyPaused()) {
      return { checked: 0, advancedGoalId: null, summary: '全局急停已激活，跳过目标自动推进' };
    }
    if (await isAICostBrakeActive()) {
      return { checked: 0, advancedGoalId: null, summary: 'AI 小时费用刹车激活，跳过目标自动推进' };
    }
    const focus = await getCurrentFocus();
    if (focus.mode === 'freeze') {
      return { checked: 0, advancedGoalId: null, summary: `方向锁处于 freeze 模式，跳过目标自动推进` };
    }

    const activeGoals = await listIterationGoals({ status: 'active', limit: 20 });
    const nowMs = Date.now();
    const due = activeGoals
      .filter(g => !g.nextRunAt || Date.parse(g.nextRunAt) <= nowMs)
      .sort((a, b) => Date.parse(a.nextRunAt ?? a.createdAt) - Date.parse(b.nextRunAt ?? b.createdAt));

    if (due.length === 0) {
      return {
        checked: activeGoals.length,
        advancedGoalId: null,
        summary: activeGoals.length > 0 ? `${activeGoals.length} 个活跃目标尚未到下次定时巡检时间` : '当前无活跃自动目标',
      };
    }

    const target = due[0];
    const updated = await this.advanceGoalOnce(target.id, 'schedule');
    return {
      checked: activeGoals.length,
      advancedGoalId: target.id,
      summary: `已自动推进目标 ${target.id} 第 ${updated?.currentRound ?? target.currentRound}/${target.maxRounds} 轮（状态: ${updated?.status ?? 'unknown'}）`,
    };
  }

  /** 为指定目标推进 1 轮迭代，并根据真实结果自动更新最佳基线、决定继续定时 / 达标收口 / 暂停求助 */
  async advanceGoalOnce(
    goalId: string,
    trigger: 'initial' | 'schedule' | 'manual',
  ): Promise<IterationGoal | null> {
    if (this.activeGoalRunId && this.activeGoalRunId !== goalId) {
      throw new Error(`另一目标 ${this.activeGoalRunId} 正在执行中，请稍后再试`);
    }
    const goal = await getIterationGoal(goalId);
    if (!goal) throw new RangeError(`Goal not found: ${goalId}`);

    if (trigger === 'schedule' && goal.status !== 'active') return goal;
    if (goal.status === 'achieved' || goal.status === 'stopped') {
      throw new RangeError(`目标 ${goal.id} 当前状态为 ${goal.status}，无法继续推进`);
    }

    if (await isGlobalEmergencyPaused()) {
      throw new Error('全局应急急停已开启，暂停目标推进');
    }
    if (await isAICostBrakeActive()) {
      throw new Error('AI 小时费用硬刹车已触发，暂停目标推进');
    }

    if (goal.currentRound >= goal.maxRounds) {
      const paused = (await updateIterationGoal(goal.id, {
        status: 'needs_human',
        nextRunAt: null,
        pausedReason: `已达最大轮数上限 (${goal.currentRound}/${goal.maxRounds} 轮)，等待你决定是否追加额度`,
      }))!;
      await this.notify({ kind: 'needs_human', goal: paused, message: paused.pausedReason! });
      return paused;
    }

    if (goal.spentUsd >= goal.budgetUsd) {
      const paused = (await updateIterationGoal(goal.id, {
        status: 'needs_human',
        nextRunAt: null,
        pausedReason: `已达单目标预算上限 ($${goal.spentUsd.toFixed(2)} / $${goal.budgetUsd.toFixed(2)})，已自动暂停防超支`,
      }))!;
      await this.notify({ kind: 'needs_human', goal: paused, message: paused.pausedReason! });
      return paused;
    }

    this.activeGoalRunId = goal.id;
    const nextRoundNum = goal.currentRound + 1;
    const startedAt = new Date().toISOString();

    try {
      // Reserve nextRunAt far enough ahead while running to prevent concurrent ticks
      await updateIterationGoal(goal.id, {
        status: 'active',
        lastRunAt: startedAt,
        nextRunAt: new Date(Date.now() + Math.max(goal.intervalMinutes, 30) * 60_000).toISOString(),
        pausedReason: null,
      });

      const prompt = this.buildRoundPrompt(goal, nextRoundNum);
      const job = await this.pipeline.submitRequirement({
        title: `[目标 ${goal.id} · 第${nextRoundNum}/${goal.maxRounds}轮] ${goal.title}`,
        description: prompt,
        source: goal.source,
        requester: goal.requester,
        subsystem: goal.subsystem,
        allowedPaths: goal.allowedPaths,
        feishuChatId: goal.feishuChatId ?? undefined,
        autoExecute: false,
        suppressNotify: true,
      });

      const finishedJob = await this.pipeline.executeRequirementJob(job.id, {
        baseRef: goal.bestCommitSha ?? undefined,
        suppressNotify: true,
      });

      const evalRes = evaluateRoundProgress(finishedJob);
      const newSpent = Number((goal.spentUsd + evalRes.costUsd).toFixed(4));
      const newNoProgress = evalRes.improved || evalRes.achieved ? 0 : goal.consecutiveNoProgress + 1;

      const roundRecord: GoalRoundRecord = {
        round: nextRoundNum,
        requirementId: finishedJob.id,
        status: finishedJob.status,
        achieved: evalRes.achieved,
        improved: evalRes.improved,
        headline: finishedJob.resultSummary || finishedJob.errorMessage || '本轮执行结束',
        keyMetric: evalRes.keyMetric,
        whatChangedSummary: evalRes.whatChangedSummary,
        branchName: finishedJob.branchName ?? null,
        commitSha: finishedJob.commitSha ?? null,
        costUsd: evalRes.costUsd,
        finishedAt: new Date().toISOString(),
      };

      const history = [...goal.roundHistory, roundRecord];
      const nextBestReqId = evalRes.improved || evalRes.achieved ? finishedJob.id : goal.bestRequirementId;
      const nextBestSha = (evalRes.improved || evalRes.achieved) && finishedJob.commitSha ? finishedJob.commitSha : goal.bestCommitSha;
      const nextBestBranch = (evalRes.improved || evalRes.achieved) && finishedJob.branchName ? finishedJob.branchName : goal.bestBranchName;
      const nextBestMetric = evalRes.improved || evalRes.achieved || !goal.bestMetricSummary
        ? evalRes.keyMetric
        : goal.bestMetricSummary;

      let nextStatus: IterationGoal['status'] = 'active';
      let nextRunAt: string | null = new Date(Date.now() + goal.intervalMinutes * 60_000).toISOString();
      let pausedReason: string | null = null;
      let notifyKind: Parameters<GoalNotifyCallback>[0]['kind'] = 'round_progress';

      if (evalRes.achieved) {
        nextStatus = 'achieved';
        nextRunAt = null;
        notifyKind = 'achieved';
      } else if (finishedJob.status === 'preflight_blocked') {
        nextStatus = 'needs_human';
        nextRunAt = null;
        pausedReason = `本轮触发治理/红线门禁拦截：${finishedJob.errorMessage ?? '需人工介入'}`;
        notifyKind = 'needs_human';
      } else if (newNoProgress >= goal.maxConsecutiveNoProgress) {
        nextStatus = 'needs_human';
        nextRunAt = null;
        pausedReason = `连续 ${newNoProgress} 轮未取得实质进展，已自动暂停止损；请发 /goal-steer 给新思路或点击追加额度`;
        notifyKind = 'needs_human';
      } else if (nextRoundNum >= goal.maxRounds) {
        nextStatus = 'needs_human';
        nextRunAt = null;
        pausedReason = `已完成预设 ${nextRoundNum}/${goal.maxRounds} 轮迭代（尚未完全达标），可点下方按钮追加 3 轮继续`;
        notifyKind = 'needs_human';
      } else if (newSpent >= goal.budgetUsd) {
        nextStatus = 'needs_human';
        nextRunAt = null;
        pausedReason = `累计 AI 成本达 $${newSpent.toFixed(2)}（上限 $${goal.budgetUsd.toFixed(2)}），已自动暂停防超支`;
        notifyKind = 'needs_human';
      }

      const updatedGoal = (await updateIterationGoal(goal.id, {
        status: nextStatus,
        currentRound: nextRoundNum,
        spentUsd: newSpent,
        consecutiveNoProgress: newNoProgress,
        bestRequirementId: nextBestReqId ?? null,
        bestCommitSha: nextBestSha ?? null,
        bestBranchName: nextBestBranch ?? null,
        bestMetricSummary: nextBestMetric ?? null,
        lastRequirementId: finishedJob.id,
        lastOutcomeSummary: roundRecord.headline,
        nextStepPlan: evalRes.nextStepPlan ?? goal.nextStepPlan ?? null,
        steeringNote: null, // Consumed in this round
        roundHistory: history,
        nextRunAt,
        lastRunAt: new Date().toISOString(),
        pausedReason,
      }))!;

      await this.notify({
        kind: notifyKind,
        goal: updatedGoal,
        latestJob: finishedJob,
        message:
          notifyKind === 'achieved'
            ? `🏆 目标 [${goal.id}] 已达标完成（第 ${nextRoundNum} 轮）：${roundRecord.headline}`
            : notifyKind === 'needs_human'
              ? `⚠️ 目标 [${goal.id}] 已自动暂停需你拍板：${pausedReason}`
              : `🔄 目标 [${goal.id}] 第 ${nextRoundNum}/${goal.maxRounds} 轮完成：${roundRecord.headline}`,
      });

      return updatedGoal;
    } finally {
      if (this.activeGoalRunId === goal.id) {
        this.activeGoalRunId = null;
      }
    }
  }

  private buildRoundPrompt(goal: IterationGoal, roundNum: number): string {
    const historyLines =
      goal.roundHistory.length > 0
        ? goal.roundHistory.map(
            r =>
              `- 第 ${r.round} 轮 [${r.achieved ? '已达标' : r.improved ? '有提升' : '未达标/放弃'}]：${r.headline}（关键指标：${r.keyMetric ?? '-'}；改动：${r.whatChangedSummary ?? '-'}）`,
          )
        : ['- 本轮为第 1 轮：请先基于仓库现状建立清晰可复现基线并验证首个高胜率改进假设。'];

    const plannedPrompt = goal.nextStepPlan?.includes('||PROMPT||')
      ? goal.nextStepPlan.split('||PROMPT||')[1].trim()
      : goal.nextStepPlan;

    return [
      `【长期持续迭代目标】${goal.title}`,
      `【当前轮次】第 ${roundNum} / ${goal.maxRounds} 轮（基线提交：${goal.bestCommitSha ? goal.bestCommitSha.slice(0, 8) : 'main 最新'}）`,
      `【达标验收标准】${goal.targetCriteria}`,
      goal.bestMetricSummary ? `【目前最佳成绩】${goal.bestMetricSummary}` : '',
      '',
      '【历史轮次账本（严禁重复已失败或未提升的旧方案！）】',
      ...historyLines,
      '',
      goal.steeringNote ? `【用户最新纠偏指令（最高优先级，本轮务必按此执行）】\n${goal.steeringNote}\n` : '',
      !goal.steeringNote && plannedPrompt ? `【本轮承接的推荐执行方向】\n${plannedPrompt}\n` : '',
      '【本轮强制要求】',
      '1. 如果历史轮次已有有效进展，直接在当前工作树（已基于最佳提交切出）基础上增量优化；不要推倒重来，也绝不要重复历史已否决方案。',
      '2. 必须独立跑完回测/测试/验证，用真实数字回答是否达成【达标验收标准】，并在 JSON `goal_progress` 中如实填 `achieved` / `improved` / `best_metric_summary` / `reason`。',
      '3. 严格按三段式输出 `summary`（先说结果）、`what_changed`（逐文件改了什么代码）与 `next_steps`（若未达标，给出下一轮定时任务应自动尝试的 2~3 个新方向）。',
    ]
      .filter(Boolean)
      .join('\n');
  }

  async pauseGoal(goalId: string, actor: string, reason = '手动暂停', channel = 'feishu_ws'): Promise<IterationGoal> {
    const goal = await getIterationGoal(goalId);
    if (!goal) throw new RangeError(`Goal not found: ${goalId}`);
    const updated = (await updateIterationGoal(goalId, {
      status: 'paused',
      nextRunAt: null,
      pausedReason: reason,
    }))!;
    await recordAuditDecision({
      eventType: 'goal_paused',
      actor,
      channel,
      targetType: 'iteration_goal',
      targetId: goalId,
      decision: 'paused',
      note: reason,
    });
    return updated;
  }

  async resumeGoal(goalId: string, actor: string, channel = 'feishu_ws', runImmediately = false): Promise<IterationGoal> {
    const goal = await getIterationGoal(goalId);
    if (!goal) throw new RangeError(`Goal not found: ${goalId}`);
    const nextRunAt = runImmediately
      ? new Date().toISOString()
      : new Date(Date.now() + goal.intervalMinutes * 60_000).toISOString();
    const updated = (await updateIterationGoal(goalId, {
      status: 'active',
      consecutiveNoProgress: 0,
      pausedReason: null,
      nextRunAt,
    }))!;
    await recordAuditDecision({
      eventType: 'goal_resumed',
      actor,
      channel,
      targetType: 'iteration_goal',
      targetId: goalId,
      decision: 'active',
    });
    if (runImmediately) {
      void this.advanceGoalOnce(goalId, 'manual').catch(err => {
        logger.error(`GoalAutopilot manual resume run failed for ${goalId}:`, err);
      });
    }
    return updated;
  }

  async stopGoal(goalId: string, actor: string, reason = '手动终止目标', channel = 'feishu_ws'): Promise<IterationGoal> {
    const goal = await getIterationGoal(goalId);
    if (!goal) throw new RangeError(`Goal not found: ${goalId}`);
    const updated = (await updateIterationGoal(goalId, {
      status: 'stopped',
      nextRunAt: null,
      pausedReason: reason,
    }))!;
    await recordAuditDecision({
      eventType: 'goal_stopped',
      actor,
      channel,
      targetType: 'iteration_goal',
      targetId: goalId,
      decision: 'stopped',
      note: reason,
    });
    return updated;
  }

  async steerGoal(goalId: string, note: string, actor: string, channel = 'feishu_ws', runNow = false): Promise<IterationGoal> {
    const goal = await getIterationGoal(goalId);
    if (!goal) throw new RangeError(`Goal not found: ${goalId}`);
    const updated = (await updateIterationGoal(goalId, {
      steeringNote: note.trim(),
      status: goal.status === 'needs_human' || goal.status === 'paused' ? 'active' : goal.status,
      consecutiveNoProgress: 0,
      pausedReason: null,
      nextRunAt: runNow ? new Date().toISOString() : (goal.nextRunAt ?? new Date(Date.now() + goal.intervalMinutes * 60_000).toISOString()),
    }))!;
    await recordAuditDecision({
      eventType: 'goal_steered',
      actor,
      channel,
      targetType: 'iteration_goal',
      targetId: goalId,
      decision: 'steered',
      note: note.trim(),
    });
    if (runNow) {
      void this.advanceGoalOnce(goalId, 'manual').catch(err => {
        logger.error(`GoalAutopilot steer run failed for ${goalId}:`, err);
      });
    }
    return updated;
  }

  async extendGoalQuota(
    goalId: string,
    actor: string,
    extraRounds = 3,
    extraBudgetUsd = 5,
    channel = 'feishu_ws',
  ): Promise<IterationGoal> {
    const goal = await getIterationGoal(goalId);
    if (!goal) throw new RangeError(`Goal not found: ${goalId}`);
    const updated = (await updateIterationGoal(goalId, {
      status: 'active',
      maxRounds: Math.min(goal.maxRounds + extraRounds, 30),
      budgetUsd: Math.min(Number((goal.budgetUsd + extraBudgetUsd).toFixed(2)), 100),
      consecutiveNoProgress: 0,
      pausedReason: null,
      nextRunAt: new Date().toISOString(),
    }))!;
    await recordAuditDecision({
      eventType: 'goal_extended',
      actor,
      channel,
      targetType: 'iteration_goal',
      targetId: goalId,
      decision: 'extended',
      note: `+${extraRounds} rounds / +$${extraBudgetUsd}`,
    });
    void this.advanceGoalOnce(goalId, 'manual').catch(err => {
      logger.error(`GoalAutopilot extend run failed for ${goalId}:`, err);
    });
    return updated;
  }
}

export const goalAutopilot = new GoalAutopilot();
