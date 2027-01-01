import type { ScheduledTask } from 'node-cron';
import { config } from '../../config';
import { logger } from '../../utils/logger';
import { registerAICostAlertCallback } from '../ai/pricing';
import {
  buildDailyBriefCard,
  buildGoalProgressCard,
  buildRequirementApprovalCard,
} from '../feishu/control-cards';
import { goalAutopilot } from '../governance/goal-autopilot';
import { startFeishuControlWs, stopFeishuControlWs } from '../feishu/control-ws';
import {
  deliverGovernanceCard,
  sendGovernanceAlert,
  startHeartbeatMonitor,
  stopHeartbeatMonitor,
} from '../governance/alerting';
import {
  flushOfflineRunSpool,
  isGlobalEmergencyPaused,
  listAutomationRuns,
  listRequirementJobs,
} from '../governance/control-plane-store';
import {
  buildDailyDigest,
  buildWeeklyRoiReview,
  writeDailyDigest,
} from '../governance/digest';
import { getCurrentFocus } from '../governance/focus-service';
import { requirementPipeline } from '../governance/requirement-pipeline';
import { taskRunner } from '../governance/task-runner';

export interface BusinessTaskHandles {
  orderRecovery?: ScheduledTask[];
  newsFetcher?: ScheduledTask[];
  quantTrainer?: ScheduledTask[];
  preMarketAndReview?: ScheduledTask[];
  stopDualSleevePaper?: () => Promise<void> | void;
  resumeDualSleevePaper?: () => Promise<void> | void;
}

function stopTasks(tasks: ScheduledTask[] | undefined): void {
  for (const t of tasks ?? []) {
    if (typeof t?.stop === 'function') t.stop();
  }
}

function startTasks(tasks: ScheduledTask[] | undefined): void {
  for (const t of tasks ?? []) {
    if (typeof t?.start === 'function') t.start();
  }
}

let initialized = false;

export async function startGovernanceControlPlane(
  cwd = process.cwd(),
  options: { businessTasks?: BusinessTaskHandles } = {},
): Promise<void> {
  if (initialized) return;
  initialized = true;

  // 1. Flush any offline runs written while main API server was down
  const flushed = await flushOfflineRunSpool(cwd).catch(() => 0);
  if (flushed > 0) {
    logger.info(`Flushed ${flushed} offline automation run(s) into PG run ledger`);
  }

  // 2. Wire TaskRunner P0/P1 circuit-breaker & stale alerts -> Feishu/Bark/Email
  taskRunner.setAlertHandler(async event => {
    await sendGovernanceAlert({
      dedupKey: `task:${event.kind}:${event.taskId}`,
      severity: event.severity,
      title: `${event.taskName} (${event.kind})`,
      detail: event.message,
      taskId: event.taskId,
      canRetry: event.kind === 'circuit_open',
    });
  });

  // 3. Wire AI hourly cost alert ($5) & hard brake ($10) -> P0/P1 alert
  registerAICostAlertCallback(async alert => {
    await sendGovernanceAlert({
      dedupKey: `ai-cost:${alert.severity}`,
      severity: alert.brakeTriggered ? 'P0' : 'P1',
      title: alert.brakeTriggered
        ? `AI 小时费用硬刹车已触发 ($${alert.hourlyCostUsd.toFixed(2)} >= $${alert.thresholdUsd})`
        : `AI 小时费用预警 ($${alert.hourlyCostUsd.toFixed(2)} >= $${alert.thresholdUsd})`,
      detail: `触发调用：\`${alert.callType}\` (${alert.model})。${
        alert.brakeTriggered
          ? '已自动写入 Redis 1 小时硬刹车，暂停非交易 AI 调用与自动化需求调度。'
          : '请关注近 1 小时自动化消耗情况。'
      }`,
    });
  });

  // 4. Wire Requirement Pipeline lifecycle events -> Feishu interactive approval cards
  requirementPipeline.setNotifyCallback(async event => {
    const card = buildRequirementApprovalCard(event.job, event.card);
    await deliverGovernanceCard({
      title: `[需求闭环] ${event.job.id} · ${event.job.title}`,
      markdownFallback: event.message,
      card,
      severity: event.kind === 'failed' || event.kind === 'preflight_blocked' ? 'P1' : 'info',
    });
  });

  // 4b. Wire Goal Autopilot multi-round progress / achieved / needs_human events -> Feishu cards
  goalAutopilot.setNotifyCallback(async event => {
    const card = buildGoalProgressCard(event.goal, event.latestJob);
    await deliverGovernanceCard({
      title: `[目标自动推进] ${event.goal.id} · ${event.goal.title}`,
      markdownFallback: event.message,
      card,
      severity: event.kind === 'needs_human' || event.kind === 'blocked' ? 'P1' : 'info',
    });
  });

  // 5. Register unified managed governance tasks (opt-out via ENABLE_TASK_RUNNER=false)
  if (config.ENABLE_TASK_RUNNER) {
    try {
      taskRunner.register({
        id: 'gov-daily-digest',
        name: '每日 3 分钟总控早报',
        subsystem: 'governance',
        schedule: config.GOV_DAILY_DIGEST_CRON || '30 8 * * *',
        timezone: 'Asia/Shanghai',
        critical: false,
        misfirePolicy: 'skip',
        expectedMaxIntervalMin: 1500,
        consecutiveFailureLimit: 3,
        run: async () => {
          const [focus, runs24h, awaiting, emergencyPaused] = await Promise.all([
            getCurrentFocus(),
            listAutomationRuns({ sinceHours: 24, limit: 100 }),
            listRequirementJobs({ status: 'awaiting_approval', limit: 10 }),
            isGlobalEmergencyPaused(),
          ]);
          const digest = buildDailyDigest(cwd, { includeExternalProbe: true });
          writeDailyDigest(cwd, digest);
          const card = buildDailyBriefCard({
            digest,
            focus,
            runs24h,
            awaitingRequirements: awaiting,
            emergencyPaused,
          });
          const delivered = await deliverGovernanceCard({
            title: digest.feishuTitle,
            markdownFallback: digest.feishuMarkdown,
            card,
            severity: digest.needsDecision.some(n => n.severity === 'red') ? 'P1' : 'info',
          });
          return {
            summary: `早报已生成并通过 ${delivered.channel} 推送（待拍板 ${digest.needsDecision.length} + 需求 ${awaiting.length}）`,
            outputCount: delivered.delivered ? 1 : 0,
          };
        },
      });

      taskRunner.register({
        id: 'gov-weekly-review',
        name: '每周迭代方向与任务 ROI 复盘',
        subsystem: 'governance',
        schedule: config.GOV_WEEKLY_REVIEW_CRON || '30 20 * * 0',
        timezone: 'Asia/Shanghai',
        critical: false,
        misfirePolicy: 'skip',
        expectedMaxIntervalMin: 10_500,
        consecutiveFailureLimit: 3,
        run: async () => {
          const [focus, runs7d] = await Promise.all([
            getCurrentFocus(),
            listAutomationRuns({ sinceHours: 168, limit: 200 }),
          ]);
          const review = buildWeeklyRoiReview(cwd, runs7d, focus);
          const card = {
            config: { wide_screen_mode: true },
            header: { title: { tag: 'plain_text', content: review.title }, template: 'blue' },
            elements: [{ tag: 'div', text: { tag: 'lark_md', content: review.markdown } }],
          };
          const delivered = await deliverGovernanceCard({
            title: review.title,
            markdownFallback: review.markdown,
            card,
            severity: 'info',
          });
          return {
            summary: `周度 ROI 复盘已推送 (${delivered.channel})，低效任务 ${review.lowRoiTasks.length} 项`,
            outputCount: delivered.delivered ? 1 : 0,
          };
        },
      });

      taskRunner.register({
        id: 'gov-stale-watchdog',
        name: '任务心跳新鲜度巡检（防假绿灯）',
        subsystem: 'governance',
        schedule: '*/10 * * * *',
        critical: true,
        misfirePolicy: 'coalesce',
        expectedMaxIntervalMin: 30,
        consecutiveFailureLimit: 3,
        run: async () => {
          const stale = await taskRunner.checkStaleTasks();
          return {
            summary: stale.length > 0 ? `发现 ${stale.length} 个心跳超时任务: ${stale.join(', ')}` : '全部受管任务心跳正常',
            outputCount: stale.length,
          };
        },
      });

      taskRunner.register({
        id: 'gov-goal-autopilot',
        name: '长期目标定时巡检与持续推进引擎',
        subsystem: 'governance',
        schedule: '*/5 * * * *',
        critical: false,
        misfirePolicy: 'skip',
        expectedMaxIntervalMin: 30,
        consecutiveFailureLimit: 3,
        run: async () => {
          const res = await goalAutopilot.runScheduledTick();
          return {
            summary: res.summary,
            outputCount: res.advancedGoalId ? 1 : 0,
          };
        },
      });

      taskRunner.register({
        id: 'github-issue-sync',
        name: 'GitHub Issue / PR 需求双向同步',
        subsystem: 'governance',
        schedule: config.GITHUB_ISSUE_SYNC_CRON || '*/10 * * * *',
        critical: false,
        defaultPaused: !config.GITHUB_ISSUE_SYNC_ENABLED,
        misfirePolicy: 'skip',
        expectedMaxIntervalMin: 60,
        consecutiveFailureLimit: 3,
        run: async () => {
          const res = await requirementPipeline.syncGithubIssuesAndPrs(config.GITHUB_ISSUE_LABEL);
          return {
            summary: `新接单 ${res.ingestedIssues.length} 个 Issue，同步 ${res.syncedPrs.length} 个 PR`,
            outputCount: res.ingestedIssues.length + res.syncedPrs.length,
          };
        },
      });

      // Register live business cron groups so Feishu/Web pause/resume and emergency-pause truly control them
      const bt = options.businessTasks;
      if (bt) {
        if (bt.orderRecovery && bt.orderRecovery.length > 0) {
          taskRunner.registerExternalTaskGroup({
            id: 'inapp-order-recovery',
            name: '实盘订单恢复与过期检查（核心生命线）',
            subsystem: 'trading',
            schedule: '*/20 * * * * * & * * * * *',
            critical: true,
            stop: () => stopTasks(bt.orderRecovery),
            start: () => startTasks(bt.orderRecovery),
          });
        }
        if (bt.newsFetcher && bt.newsFetcher.length > 0) {
          taskRunner.registerExternalTaskGroup({
            id: 'inapp-news-fetcher',
            name: '应用内新闻、宏观与 VIP 突发采集',
            subsystem: 'news',
            schedule: `${config.NEWS_POLL_CRON} / ${config.MACRO_POLL_CRON}`,
            critical: false,
            stop: () => stopTasks(bt.newsFetcher),
            start: () => startTasks(bt.newsFetcher),
          });
        }
        if ((bt.quantTrainer && bt.quantTrainer.length > 0) || bt.stopDualSleevePaper) {
          taskRunner.registerExternalTaskGroup({
            id: 'inapp-quant-trainer',
            name: '收盘后量化回归训练与双轨模拟盘',
            subsystem: 'quant',
            schedule: config.QUANT_TRAIN_CRON || '30 16 * * 1-5',
            critical: false,
            stop: async () => {
              stopTasks(bt.quantTrainer);
              if (bt.stopDualSleevePaper) await bt.stopDualSleevePaper();
            },
            start: async () => {
              startTasks(bt.quantTrainer);
              if (bt.resumeDualSleevePaper) await bt.resumeDualSleevePaper();
            },
          });
        }
        if (bt.preMarketAndReview && bt.preMarketAndReview.length > 0) {
          taskRunner.registerExternalTaskGroup({
            id: 'inapp-pre-market-and-review',
            name: '盘前简报、每日复盘、净值与周度事件',
            subsystem: 'reporting',
            schedule: 'daily/weekly via src/index.ts',
            critical: false,
            stop: () => stopTasks(bt.preMarketAndReview),
            start: () => startTasks(bt.preMarketAndReview),
          });
        }
      }

      await taskRunner.startAll();
    } catch (err) {
      logger.warn('Governance TaskRunner registration warning:', err);
    }
  }

  // 6. Start External Dead-Man's-Switch Heartbeat & Feishu WS Long-Connection
  startHeartbeatMonitor();
  await startFeishuControlWs().catch(err => {
    logger.warn(`Feishu WS Control Plane failed to start (continuing safely): ${err instanceof Error ? err.message : String(err)}`);
  });
}

export async function stopGovernanceControlPlane(): Promise<void> {
  if (!initialized) return;
  initialized = false;
  stopHeartbeatMonitor();
  await stopFeishuControlWs().catch(() => {});
  await taskRunner.drainAll().catch(() => {});
}
