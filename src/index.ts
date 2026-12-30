import { startSignalTracking, drainSignalTracking } from './services/scheduler/signal-tracking';
import { startOrderRecovery, drainOrderRecovery } from './services/scheduler/order-recovery';
import { startDailyEquityScheduler, drainDailyEquity } from './services/scheduler/daily-equity';
import { initPostgres, closePostgres } from './db/postgres';
import { initRedis, closeRedis } from './db/redis';
import { runMigrations } from './db/migrations/runner';
import { Server } from 'http';
import { ScheduledTask } from 'node-cron';
import { startDiscordBot, discordClient } from './services/discord/bot';
import { newsWorker, newsQueue } from './queues/news-queue';
import { orderWorker, orderQueue } from './queues/order-queue';
import { remindWorker, remindQueue } from './queues/remind-queue';
import { deliveryWorker, deliveryQueue } from './queues/delivery-queue';
import { startAPIServer, httpServer, webSocketHub } from './api/server';
import { initAllFutuConnections } from './services/futu/connection';
import { startAllFetchers } from './services/scheduler/news-fetcher';
import { startExpiryChecker } from './services/scheduler/expiry-checker';
import { startDailyReviewScheduler, drainDailyReviewScheduler } from './services/scheduler/daily-review-scheduler';
import { startPreMarketSchedulers, drainPreMarketSchedulers } from './services/scheduler/pre-market-scheduler';
import { startWeeklyEventsScheduler, drainWeeklyEventsScheduler } from './services/scheduler/weekly-events';
import { startQuantTrainerScheduler, drainQuantTrainerScheduler } from './services/scheduler/quant-trainer-scheduler';
import { startGovernanceControlPlane, stopGovernanceControlPlane } from './services/scheduler/governance-scheduler';
import { drainLoopJobs } from './services/quant/loop-job-manager';
import { restoreDualSleeveAutoPaper, stopAllDualSleeveAutoPaper } from './services/quant/dual-sleeve-paper';
import { logger } from './utils/logger';
import { config } from './config';
import { slTpEngine } from './services/sl-tp/engine';
import { closeTradingEventBus } from './services/notification/events';

let apiServer: Awaited<ReturnType<typeof startAPIServer>> = { httpServer, webSocketHub };
let mcpServer: Server | undefined;
const scheduledTasks: ScheduledTask[] = [];
let shutdownPromise: Promise<void> | undefined;

export async function bootstrap() {
  try {
    logger.info('Starting MarketPlayer...');
    logger.info(`Environment: ${config.NODE_ENV}`);
    logger.info(`Cold Start Mode: ${config.COLD_START_MODE}`);
    
    // 1. 初始化数据库连接
    logger.info('Initializing database connections...');
    await initPostgres();
    await initRedis();
    
    // 2. 运行数据库迁移
    logger.info('Running database migrations...');
    await runMigrations();
    await slTpEngine.start();
    
    // 3. 启动 Discord Bot（若未配置 Token 则跳过，允许纯飞书模式启动）
    if (config.DISCORD_BOT_TOKEN?.trim() || config.NODE_ENV === 'test') {
      logger.info('Starting Discord Bot...');
      try {
        await startDiscordBot();
      } catch (error: any) {
        logger.warn('Discord Bot failed to start, continuing without Discord...');
        logger.warn(`Discord error: ${error.message}`);
      }
    } else {
      logger.info('Discord Bot token not configured; skipping Discord startup');
    }
    
    // 4. 启动 BullMQ Workers（使用 autorun: false，确保在 Postgres/Redis/迁移就绪后再开始消费）
    logger.info('Starting BullMQ workers...');
    for (const worker of [newsWorker, orderWorker, remindWorker, deliveryWorker]) {
      if (typeof worker.run === 'function' && !worker.isRunning?.()) {
        void worker.run().catch((error: unknown) => {
          logger.error('BullMQ worker run loop failed:', error);
        });
      }
    }

    // 5. 启动定时任务
    logger.info('Starting scheduled tasks...');
    const newsFetcherTasks = startAllFetchers();
    const expiryTask = startExpiryChecker();
    const dailyReviewTask = startDailyReviewScheduler();
    const preMarketTasks = startPreMarketSchedulers();
    const weeklyEventsTask = startWeeklyEventsScheduler();
    const trackingTask = startSignalTracking();
    const recoveryTask = startOrderRecovery();
    const equityTask = startDailyEquityScheduler();
    const quantTrainerTask = startQuantTrainerScheduler();

    scheduledTasks.push(
      ...newsFetcherTasks,
      expiryTask,
      dailyReviewTask,
      ...preMarketTasks,
      weeklyEventsTask,
    );
    if (trackingTask) scheduledTasks.push(trackingTask);
    if (recoveryTask) scheduledTasks.push(recoveryTask);
    if (equityTask) scheduledTasks.push(equityTask);
    if (quantTrainerTask) scheduledTasks.push(quantTrainerTask);

    // 6. 启动富途连接
    if (config.PREFERRED_BROKER === 'futu' && !config.COLD_START_MODE) {
      logger.info('Initializing Futu connections...');
      await initAllFutuConnections();
    }

    // 7. 启动 Express API
    logger.info('Starting API server...');
    apiServer = await startAPIServer();

    // 8. 启动 MCP 工具服务器（Agent 调用层，可选）
    const mcpPort = process.env.MCP_SERVER_PORT ? parseInt(process.env.MCP_SERVER_PORT, 10) : null;
    if (mcpPort) {
      const { startMCPServer } = await import('./mcp/server');
      mcpServer = await startMCPServer(mcpPort);
    }

    // 9. 恢复持久化开启的双轨模拟盘自动运行任务
    const restoredDualSleeveUsers = await restoreDualSleeveAutoPaper().catch((error: unknown) => {
      logger.warn(`Failed to restore dual-sleeve auto paper users: ${error instanceof Error ? error.message : String(error)}`);
      return [] as string[];
    });
    if (restoredDualSleeveUsers.length > 0) {
      logger.info(`Restored dual-sleeve auto paper for ${restoredDualSleeveUsers.length} user(s)`);
    }

    // 10. 启动统一治理控制面（TaskRunner 纳管治理+业务定时任务 + 飞书 WS 长连接 + 需求闭环）
    await startGovernanceControlPlane(process.cwd(), {
      businessTasks: {
        orderRecovery: [recoveryTask, expiryTask].filter((t): t is ScheduledTask => Boolean(t)),
        newsFetcher: newsFetcherTasks,
        quantTrainer: quantTrainerTask ? [quantTrainerTask] : [],
        preMarketAndReview: [
          dailyReviewTask,
          ...preMarketTasks,
          weeklyEventsTask,
          trackingTask,
          equityTask,
        ].filter((t): t is ScheduledTask => Boolean(t)),
        stopDualSleevePaper: () => stopAllDualSleeveAutoPaper(),
        resumeDualSleevePaper: async () => {
          await restoreDualSleeveAutoPaper();
        },
      },
    }).catch((error: unknown) => {
      logger.warn(`Governance control plane startup warning: ${error instanceof Error ? error.message : String(error)}`);
    });

    logger.info('MarketPlayer started successfully');
    
    // 优雅关闭
    process.on('SIGTERM', async () => {
      logger.info('SIGTERM received, shutting down gracefully...');
      await shutdown().catch(error => { logger.error('Shutdown failed', error); process.exitCode = 1; });
    });
    
    process.on('SIGINT', async () => {
      logger.info('SIGINT received, shutting down gracefully...');
      await shutdown().catch(error => { logger.error('Shutdown failed', error); process.exitCode = 1; });
    });
    
  } catch (error) {
    logger.error('Failed to start MarketPlayer:', error);
    process.exitCode = 1;
    await shutdown();
  }
}

function closeServer(server?: Server): Promise<void> {
  if (!server?.listening) return Promise.resolve();
  return new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeIdleConnections();
  });
}

/** Idempotent shutdown drains producers/consumers while their dependencies remain available. */
export function shutdown(): Promise<void> {
  if (shutdownPromise) return shutdownPromise;
  shutdownPromise = (async () => {
    const failures: unknown[] = [];
    const close = async (name: string, work: () => Promise<unknown> | void): Promise<void> => {
      try { await work(); }
      catch (error) { failures.push(error); logger.error(`Failed to close ${name}`, error); }
    };
    await close('governance control plane', () => stopGovernanceControlPlane());
    for (const task of scheduledTasks.splice(0)) await close('scheduled task', () => task.stop());
    await close('signal tracking', drainSignalTracking);
    await close('order recovery', drainOrderRecovery);
    await close('daily equity scheduler', drainDailyEquity);
    await close('daily review scheduler', () => drainDailyReviewScheduler());
    await close('pre-market schedulers', () => drainPreMarketSchedulers());
    await close('weekly events scheduler', () => drainWeeklyEventsScheduler());
    await close('quant trainer scheduler', () => drainQuantTrainerScheduler());
    await close('quant background loop jobs', () => drainLoopJobs());
    await close('dual-sleeve auto paper', () => stopAllDualSleeveAutoPaper());
    const closingHttp = close('HTTP server', () => closeServer(apiServer.httpServer));
    const closingMcp = close('MCP server', () => closeServer(mcpServer));
    await close('WebSocket hub', () => apiServer.webSocketHub.shutdown());
    await Promise.all([closingHttp, closingMcp]);
    logger.info('Closing workers...');
    await Promise.all([newsWorker, orderWorker, remindWorker, deliveryWorker]
      .map(worker => close('worker', () => worker.close())));
    await close('SL/TP engine', () => slTpEngine.stop());
    await close('Discord client', () => discordClient.destroy());
    await Promise.all([newsQueue, orderQueue, remindQueue, deliveryQueue]
      .map(queue => close('queue', () => queue.close())));
    await close('trading events', () => closeTradingEventBus());
    logger.info('Closing database connections...');
    await close('Postgres', () => closePostgres());
    await close('Redis', () => closeRedis());
    if (failures.length) throw new AggregateError(failures, 'Shutdown completed with errors');
    logger.info('Shutdown complete');
  })();
  return shutdownPromise;
}

const TRANSIENT_SOCKET_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNABORTED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
]);

const TRANSIENT_NETWORK_MESSAGE_RE =
  /socket disconnected before secure TLS|ECONNRESET|socket hang up|Opening handshake has timed out|WebSocket was closed before the connection was established|Unexpected server response: 5\d\d/i;

/** Returns true for recoverable socket, TLS, or WebSocket handshake errors. */
export function isTransientNetworkError(error: unknown, seen = new Set<unknown>()): boolean {
  if (!error || typeof error !== 'object' || seen.has(error)) return false;
  seen.add(error);

  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string' && TRANSIENT_SOCKET_CODES.has(code)) return true;

  const message = (error as { message?: unknown }).message;
  if (typeof message === 'string' && TRANSIENT_NETWORK_MESSAGE_RE.test(message)) return true;

  const cause = (error as { cause?: unknown }).cause;
  if (cause !== undefined && isTransientNetworkError(cause, seen)) return true;

  const nestedErrors = (error as { errors?: unknown }).errors;
  if (
    Array.isArray(nestedErrors)
    && nestedErrors.length > 0
    && nestedErrors.every(item => isTransientNetworkError(item, seen))
  ) {
    return true;
  }

  return false;
}

/** Handles process-level uncaught exceptions, keeping the server alive on transient network faults. */
export function handleUncaughtException(error: Error): boolean {
  if (isTransientNetworkError(error)) {
    logger.warn(`Recovered from transient uncaught network error: ${error.message}`, {
      code: (error as { code?: unknown }).code,
      host: (error as { host?: unknown }).host,
    });
    return true;
  }
  logger.error('Fatal uncaughtException, shutting down:', error);
  process.exit(1);
  return false;
}

if (require.main === module) {
  process.on('uncaughtException', (error) => {
    handleUncaughtException(error);
  });
  process.on('unhandledRejection', (reason) => {
    logger.warn(`Unhandled promise rejection: ${reason instanceof Error ? reason.message : String(reason)}`);
  });
  bootstrap().catch((error) => {
    logger.error('Unhandled error in bootstrap:', error);
    process.exitCode = 1;
  });
}

