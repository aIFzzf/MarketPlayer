import crypto from 'crypto';
import cron, { ScheduledTask } from 'node-cron';
import { logger } from '../../utils/logger';
import { config } from '../../config';
import {
  GLOBAL_EMERGENCY_TASK_ID,
  getTaskState,
  isGlobalEmergencyPaused,
  listTaskStates,
  recordAuditDecision,
  setGlobalEmergencyPause,
  upsertAutomationRun,
  upsertTaskState,
} from './control-plane-store';
import type {
  AutomationRunRecord,
  AutomationTaskState,
  MisfirePolicy,
} from './types';

export interface TaskRunResult {
  summary?: string;
  outputCount?: number;
  filesChanged?: number;
  tokenInput?: number;
  tokenCachedInput?: number;
  tokenOutput?: number;
  tokenCostUsd?: number;
  metrics?: Record<string, unknown>;
}

export interface ManagedTaskDefinition {
  id: string;
  name: string;
  subsystem: string;
  schedule: string;
  timezone?: string;
  critical?: boolean;
  coldStartSkip?: boolean;
  misfirePolicy?: MisfirePolicy;
  expectedMaxIntervalMin?: number;
  consecutiveFailureLimit?: number;
  defaultPaused?: boolean;
  run: (ctx: {
    runId: string;
    trigger: AutomationRunRecord['triggerSource'];
  }) => Promise<TaskRunResult | void>;
}

export type TaskAlertEvent = {
  severity: 'P0' | 'P1';
  kind: 'circuit_open' | 'critical_failure' | 'stale_heartbeat' | 'emergency_pause';
  taskId: string;
  taskName: string;
  message: string;
  consecutiveFailures?: number;
};

export type TaskAlertHandler = (event: TaskAlertEvent) => Promise<void> | void;

export interface ExternalTaskGroupDefinition {
  id: string;
  name: string;
  subsystem: string;
  schedule: string;
  critical?: boolean;
  expectedMaxIntervalMin?: number;
  stop: () => void | Promise<void>;
  start: () => void | Promise<void>;
}

interface RegisteredTask {
  def: ManagedTaskDefinition;
  cronTask?: ScheduledTask;
  lastTickAtMs: number;
  inFlight: boolean;
}

export class AutomationTaskRunner {
  private readonly tasks = new Map<string, RegisteredTask>();
  private readonly externalGroups = new Map<string, ExternalTaskGroupDefinition>();
  private alertHandler: TaskAlertHandler | null = null;
  private readonly activeRunPromises = new Set<Promise<unknown>>();

  setAlertHandler(handler: TaskAlertHandler | null): void {
    this.alertHandler = handler;
  }

  register(def: ManagedTaskDefinition): void {
    if (this.tasks.has(def.id) || this.externalGroups.has(def.id)) {
      throw new Error(`Duplicate managed task id: ${def.id}`);
    }
    this.tasks.set(def.id, {
      def,
      lastTickAtMs: Date.now(),
      inFlight: false,
    });
  }

  /** 将业务侧已启动的 node-cron 任务组纳管，使控制台/飞书的启停与全局急停真正生效 */
  registerExternalTaskGroup(def: ExternalTaskGroupDefinition): void {
    if (this.tasks.has(def.id)) {
      throw new Error(`Task id already registered as native managed task: ${def.id}`);
    }
    this.externalGroups.set(def.id, def);
  }

  async startAll(): Promise<void> {
    const emergencyPaused = await isGlobalEmergencyPaused();

    for (const entry of this.tasks.values()) {
      const { def } = entry;
      const existing = await getTaskState(def.id);
      if (!existing) {
        await upsertTaskState(def.id, {
          desiredState: def.defaultPaused ? 'paused' : 'active',
          lifecycleStage: def.defaultPaused ? 'paused' : 'active',
          critical: Boolean(def.critical),
          consecutiveFailures: 0,
          circuitOpen: false,
          zeroOutputStreak: 0,
        });
      } else if (existing.critical !== Boolean(def.critical)) {
        await upsertTaskState(def.id, { critical: Boolean(def.critical) });
      }

      const scheduleOptions = def.timezone ? { timezone: def.timezone } : undefined;
      entry.lastTickAtMs = Date.now();
      entry.cronTask = cron.schedule(
        def.schedule,
        () => {
          void this.executeInternal(def.id, 'schedule');
        },
        scheduleOptions,
      );
    }

    for (const ext of this.externalGroups.values()) {
      const existing = await getTaskState(ext.id);
      if (!existing) {
        await upsertTaskState(ext.id, {
          desiredState: 'active',
          lifecycleStage: 'active',
          critical: Boolean(ext.critical),
          consecutiveFailures: 0,
          circuitOpen: false,
          zeroOutputStreak: 0,
          lastSummary: '已纳入统一控制面实时接管',
        });
      } else if (existing.critical !== Boolean(ext.critical)) {
        await upsertTaskState(ext.id, { critical: Boolean(ext.critical) });
      }
      const shouldStop = !ext.critical && (emergencyPaused || existing?.desiredState === 'paused' || existing?.circuitOpen);
      if (shouldStop) {
        try {
          await ext.stop();
        } catch (err) {
          logger.warn(`Failed to honor persisted pause state for ${ext.id}:`, err);
        }
      }
    }

    logger.info(`TaskRunner started ${this.tasks.size} native + ${this.externalGroups.size} business task group(s)`);
  }

  private async emitAlert(event: TaskAlertEvent): Promise<void> {
    if (!this.alertHandler) return;
    try {
      await this.alertHandler(event);
    } catch (err) {
      logger.warn(`TaskRunner alert handler failed for ${event.taskId}:`, err);
    }
  }

  private async executeInternal(
    taskId: string,
    trigger: AutomationRunRecord['triggerSource'],
  ): Promise<AutomationRunRecord> {
    const entry = this.tasks.get(taskId);
    if (!entry) {
      throw new RangeError(`Unknown managed task: ${taskId}`);
    }
    const { def } = entry;
    const now = Date.now();
    const runId = `run-${taskId}-${now}-${crypto.randomBytes(3).toString('hex')}`;
    const startedAt = new Date(now).toISOString();

    const makeSkipped = async (reason: string, errorClass: string): Promise<AutomationRunRecord> => {
      const rec: AutomationRunRecord = {
        runId,
        taskId,
        schedulerType: 'in-app-cron',
        triggerSource: trigger,
        status: 'skipped',
        startedAt,
        finishedAt: new Date().toISOString(),
        durationMs: 0,
        summary: reason,
        errorClass,
      };
      await upsertAutomationRun(rec);
      return rec;
    };

    if (entry.inFlight) {
      return makeSkipped('上一轮任务尚未结束，跳过重叠触发', 'OVERLAP_SKIP');
    }

    if (trigger === 'schedule' && def.coldStartSkip && config.COLD_START_MODE) {
      return makeSkipped('COLD_START_MODE 启用，跳过非核心调度', 'COLD_START_SKIP');
    }

    // Check wake-from-sleep storm misfire policy only for high-frequency tasks (<= 60m interval);
    // daily/weekly cron ticks are never backfilled by node-cron and must not be skipped after a weekend sleep.
    if (
      trigger === 'schedule' &&
      def.misfirePolicy === 'skip' &&
      def.expectedMaxIntervalMin &&
      def.expectedMaxIntervalMin <= 60
    ) {
      const gapMs = now - entry.lastTickAtMs;
      const stormThresholdMs = def.expectedMaxIntervalMin * 60_000 * 2.5;
      entry.lastTickAtMs = now;
      if (gapMs > stormThresholdMs) {
        logger.warn(`TaskRunner misfire skip for ${taskId}: gap=${Math.round(gapMs / 60_000)}m`);
        return makeSkipped(
          `系统休眠/唤醒间隔 ${Math.round(gapMs / 60_000)} 分钟，按 misfirePolicy=skip 跳过防补跑风暴`,
          'WAKE_MISFIRE_SKIP',
        );
      }
    } else {
      entry.lastTickAtMs = now;
    }

    // Check global emergency pause (critical lifeline tasks stay protected)
    if (trigger === 'schedule' && !def.critical && (await isGlobalEmergencyPaused())) {
      return makeSkipped('全局应急急停已激活，跳过非生命线任务', 'EMERGENCY_PAUSE');
    }

    // Check per-task desired state / circuit breaker on scheduled ticks
    const state = await getTaskState(taskId);
    if (trigger === 'schedule') {
      if (state?.desiredState === 'paused' || state?.desiredState === 'retired') {
        return makeSkipped(`任务状态为 ${state.desiredState}，跳过调度`, 'TASK_PAUSED');
      }
      if (state?.circuitOpen && !def.critical) {
        return makeSkipped('任务连续失败已触发自动熔断', 'CIRCUIT_OPEN');
      }
    }

    entry.inFlight = true;
    const runningRec: AutomationRunRecord = {
      runId,
      taskId,
      schedulerType: 'in-app-cron',
      triggerSource: trigger,
      status: 'running',
      startedAt,
    };
    await upsertAutomationRun(runningRec);

    const work = (async (): Promise<AutomationRunRecord> => {
      try {
        const res = (await def.run({ runId, trigger })) ?? {};
        const finishedAt = new Date().toISOString();
        const durationMs = Date.now() - now;
        const outputCount = res.outputCount ?? 1;
        const isZeroOutput = outputCount === 0 && (res.filesChanged ?? 0) === 0;
        const nextZeroStreak = isZeroOutput ? (state?.zeroOutputStreak ?? 0) + 1 : 0;

        const completed: AutomationRunRecord = {
          ...runningRec,
          status: 'success',
          finishedAt,
          durationMs,
          outputCount,
          filesChanged: res.filesChanged ?? 0,
          isZeroOutput,
          tokenInput: res.tokenInput ?? 0,
          tokenCachedInput: res.tokenCachedInput ?? 0,
          tokenOutput: res.tokenOutput ?? 0,
          tokenCostUsd: res.tokenCostUsd ?? 0,
          summary: res.summary ?? `${def.name} 执行成功`,
          metrics: res.metrics ?? {},
        };
        await upsertAutomationRun(completed);
        await upsertTaskState(taskId, {
          consecutiveFailures: 0,
          circuitOpen: false,
          circuitOpenedAt: null,
          lastRunId: runId,
          lastRunAt: finishedAt,
          lastStatus: 'success',
          lastError: null,
          lastSummary: completed.summary ?? null,
          zeroOutputStreak: nextZeroStreak,
        });
        return completed;
      } catch (err) {
        const finishedAt = new Date().toISOString();
        const durationMs = Date.now() - now;
        const errorMessage = err instanceof Error ? err.message : String(err);
        const failures = (state?.consecutiveFailures ?? 0) + 1;
        const limit = def.consecutiveFailureLimit ?? 3;
        const shouldTrip = failures >= limit;

        const failed: AutomationRunRecord = {
          ...runningRec,
          status: 'failed',
          finishedAt,
          durationMs,
          errorClass: err instanceof Error ? err.name : 'TaskError',
          errorMessage,
          summary: `${def.name} 失败: ${errorMessage.slice(0, 160)}`,
        };
        await upsertAutomationRun(failed);

        if (def.critical) {
          // Critical lifeline tasks NEVER silently disable; keep active and raise P0 alert
          await upsertTaskState(taskId, {
            consecutiveFailures: failures,
            circuitOpen: false,
            lastRunId: runId,
            lastRunAt: finishedAt,
            lastStatus: 'failed',
            lastError: errorMessage,
            lastSummary: failed.summary ?? null,
          });
          if (shouldTrip) {
            await this.emitAlert({
              severity: 'P0',
              kind: 'critical_failure',
              taskId,
              taskName: def.name,
              message: `关键生命线任务连续失败 ${failures} 次（禁止静默停用，保持重试中）：${errorMessage}`,
              consecutiveFailures: failures,
            });
          }
        } else {
          await upsertTaskState(taskId, {
            desiredState: shouldTrip ? 'paused' : (state?.desiredState ?? 'active'),
            lifecycleStage: shouldTrip ? 'review' : (state?.lifecycleStage ?? 'active'),
            pausedReason: shouldTrip ? `连续失败 ${failures} 次自动熔断: ${errorMessage.slice(0, 120)}` : state?.pausedReason,
            pausedBy: shouldTrip ? 'circuit-breaker' : state?.pausedBy,
            pausedAt: shouldTrip ? finishedAt : state?.pausedAt,
            consecutiveFailures: failures,
            circuitOpen: shouldTrip,
            circuitOpenedAt: shouldTrip ? finishedAt : state?.circuitOpenedAt,
            lastRunId: runId,
            lastRunAt: finishedAt,
            lastStatus: 'failed',
            lastError: errorMessage,
            lastSummary: failed.summary ?? null,
          });
          if (shouldTrip) {
            await this.emitAlert({
              severity: 'P0',
              kind: 'circuit_open',
              taskId,
              taskName: def.name,
              message: `任务连续失败 ${failures} 次，已自动熔断暂停（不影响实盘交易与风控）：${errorMessage}`,
              consecutiveFailures: failures,
            });
          }
        }
        return failed;
      } finally {
        entry.inFlight = false;
      }
    })();

    this.activeRunPromises.add(work);
    void work.finally(() => this.activeRunPromises.delete(work));
    return work;
  }

  async pauseTask(taskId: string, actor: string, reason: string, channel = 'api'): Promise<AutomationTaskState> {
    const entry = this.tasks.get(taskId);
    const ext = this.externalGroups.get(taskId);
    if (entry?.def.critical || ext?.critical) {
      throw new RangeError(`任务 ${taskId} 属于关键生产生命线，禁止一键暂停`);
    }
    const updated = await upsertTaskState(taskId, {
      desiredState: 'paused',
      lifecycleStage: 'paused',
      pausedReason: reason,
      pausedBy: actor,
      pausedAt: new Date().toISOString(),
    });
    if (ext) {
      await ext.stop();
    }
    await recordAuditDecision({
      eventType: 'task_paused',
      actor,
      channel,
      targetType: 'automation',
      targetId: taskId,
      decision: 'paused',
      note: reason,
    });
    return updated;
  }

  async resumeTask(taskId: string, actor: string, channel = 'api'): Promise<AutomationTaskState> {
    const updated = await upsertTaskState(taskId, {
      desiredState: 'active',
      lifecycleStage: 'active',
      pausedReason: null,
      pausedBy: null,
      pausedAt: null,
      consecutiveFailures: 0,
      circuitOpen: false,
      circuitOpenedAt: null,
    });
    const ext = this.externalGroups.get(taskId);
    if (ext && !(await isGlobalEmergencyPaused())) {
      await ext.start();
    }
    await recordAuditDecision({
      eventType: 'task_resumed',
      actor,
      channel,
      targetType: 'automation',
      targetId: taskId,
      decision: 'active',
    });
    return updated;
  }

  async triggerTask(
    taskId: string,
    actor: string,
    trigger: AutomationRunRecord['triggerSource'] = 'manual',
    channel = 'api',
  ): Promise<AutomationRunRecord> {
    if (!this.tasks.has(taskId) && this.externalGroups.has(taskId)) {
      throw new RangeError(`业务定时任务组 ${taskId} 仅支持暂停/恢复控制，不支持手动单次直跑`);
    }
    await recordAuditDecision({
      eventType: 'task_triggered',
      actor,
      channel,
      targetType: 'automation',
      targetId: taskId,
      decision: 'triggered',
    });
    return this.executeInternal(taskId, trigger);
  }

  async setEmergencyPause(
    paused: boolean,
    actor: string,
    reason: string,
    channel = 'api',
  ): Promise<{ emergencyPaused: boolean; protectedCriticalTasks: string[] }> {
    await setGlobalEmergencyPause(paused, actor, reason);
    await recordAuditDecision({
      eventType: paused ? 'emergency_pause_on' : 'emergency_pause_off',
      actor,
      channel,
      targetType: 'control_plane',
      targetId: GLOBAL_EMERGENCY_TASK_ID,
      decision: paused ? 'paused' : 'active',
      note: reason,
    });

    const states = await listTaskStates();
    const stateMap = new Map(states.map(s => [s.taskId, s]));

    for (const ext of this.externalGroups.values()) {
      if (ext.critical) continue;
      if (paused) {
        try {
          await ext.stop();
        } catch (err) {
          logger.warn(`Failed to stop business task group ${ext.id} on emergency pause:`, err);
        }
      } else {
        const st = stateMap.get(ext.id);
        if (st?.desiredState !== 'paused' && !st?.circuitOpen) {
          try {
            await ext.start();
          } catch (err) {
            logger.warn(`Failed to restart business task group ${ext.id} on emergency resume:`, err);
          }
        }
      }
    }

    const protectedCriticalTasks = [
      ...[...this.tasks.values()].filter(t => t.def.critical).map(t => t.def.id),
      ...[...this.externalGroups.values()].filter(e => e.critical).map(e => e.id),
    ];
    if (paused) {
      await this.emitAlert({
        severity: 'P0',
        kind: 'emergency_pause',
        taskId: GLOBAL_EMERGENCY_TASK_ID,
        taskName: '全局自动化急停',
        message: `由 ${actor}（${channel}）触发全局非生命线自动化急停：${reason}；受保护生命线持续运行：${protectedCriticalTasks.join(', ') || 'none'}`,
      });
    }
    return { emergencyPaused: paused, protectedCriticalTasks };
  }

  async getSnapshot(): Promise<{
    emergencyPaused: boolean;
    tasks: Array<{
      id: string;
      name: string;
      subsystem: string;
      schedule: string;
      critical: boolean;
      canTrigger: boolean;
      inFlight: boolean;
      expectedMaxIntervalMin?: number;
      state: AutomationTaskState | null;
      stale: boolean;
    }>;
  }> {
    const states = await listTaskStates();
    const stateMap = new Map(states.map(s => [s.taskId, s]));
    const emergencyPaused = stateMap.get(GLOBAL_EMERGENCY_TASK_ID)?.desiredState === 'paused';
    const now = Date.now();

    const nativeTasks = [...this.tasks.values()].map(({ def, inFlight }) => {
      const st = stateMap.get(def.id) ?? null;
      let stale = false;
      if (
        def.expectedMaxIntervalMin &&
        st?.desiredState === 'active' &&
        !st.circuitOpen &&
        st.lastRunAt
      ) {
        const ageMin = (now - Date.parse(st.lastRunAt)) / 60_000;
        stale = ageMin > def.expectedMaxIntervalMin;
      }
      return {
        id: def.id,
        name: def.name,
        subsystem: def.subsystem,
        schedule: def.schedule,
        critical: Boolean(def.critical),
        canTrigger: true,
        inFlight,
        expectedMaxIntervalMin: def.expectedMaxIntervalMin,
        state: st,
        stale,
      };
    });

    const externalTasks = [...this.externalGroups.values()].map(ext => {
      const st = stateMap.get(ext.id) ?? null;
      return {
        id: ext.id,
        name: ext.name,
        subsystem: ext.subsystem,
        schedule: ext.schedule,
        critical: Boolean(ext.critical),
        canTrigger: false,
        inFlight: false,
        expectedMaxIntervalMin: ext.expectedMaxIntervalMin,
        state: st,
        stale: false,
      };
    });

    return { emergencyPaused, tasks: [...nativeTasks, ...externalTasks] };
  }

  /** 检查活跃任务心跳新鲜度，防止“静默停跑 96 天却显示健康”的假绿灯盲区 */
  async checkStaleTasks(): Promise<string[]> {
    const snap = await this.getSnapshot();
    const staleIds: string[] = [];
    for (const t of snap.tasks) {
      if (t.stale) {
        staleIds.push(t.id);
        await this.emitAlert({
          severity: t.critical ? 'P0' : 'P1',
          kind: 'stale_heartbeat',
          taskId: t.id,
          taskName: t.name,
          message: `任务 ${t.name} 超过预期最大间隔（${t.expectedMaxIntervalMin} 分钟）未上报运行记录（上次：${t.state?.lastRunAt ?? '从未'}）`,
        });
      }
    }
    return staleIds;
  }

  async drainAll(): Promise<void> {
    for (const entry of this.tasks.values()) {
      try {
        entry.cronTask?.stop();
      } catch (err) {
        logger.warn(`Failed to stop cron for ${entry.def.id}:`, err);
      }
    }
    if (this.activeRunPromises.size > 0) {
      await Promise.allSettled([...this.activeRunPromises]);
    }
  }

  clearForTests(): void {
    for (const entry of this.tasks.values()) {
      try {
        entry.cronTask?.stop();
      } catch {
        // ignore
      }
    }
    this.tasks.clear();
    this.externalGroups.clear();
  }
}

export const taskRunner = new AutomationTaskRunner();
