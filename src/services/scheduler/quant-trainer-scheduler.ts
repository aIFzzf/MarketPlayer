import cron from 'node-cron';
import { config } from '../../config';
import { logger } from '../../utils/logger';
import { runContinuousQuantTraining } from '../quant/continuous-trainer';

const pending = new Set<Promise<void>>();
let activeScheduledRun: Promise<void> | null = null;

export function isQuantTrainerEnabled(): boolean {
  const disabled = config.DISABLE_QUANT_TRAINER ?? process.env.DISABLE_QUANT_TRAINER === 'true';
  return !disabled && !config.COLD_START_MODE;
}

export function triggerScheduledQuantTraining(): Promise<void> {
  if (activeScheduledRun) {
    logger.info('Quant trainer scheduler skipped tick: previous run still in progress');
    return activeScheduledRun;
  }

  const running = runContinuousQuantTraining({ rounds: 10, fetchMarketData: true })
    .then(() => undefined)
    .catch(error => {
      logger.error('Quant trainer scheduler run failed', error);
    })
    .finally(() => {
      activeScheduledRun = null;
      pending.delete(running);
    });

  activeScheduledRun = running;
  pending.add(running);
  return running;
}

export function startQuantTrainerScheduler(): cron.ScheduledTask | null {
  if (!isQuantTrainerEnabled()) {
    logger.info('Quant trainer scheduler disabled (DISABLE_QUANT_TRAINER or COLD_START_MODE)');
    return null;
  }

  const cronExpr = config.QUANT_TRAIN_CRON ?? process.env.QUANT_TRAIN_CRON ?? '0 * * * *';
  const task = cron.schedule(
    cronExpr,
    () => {
      void triggerScheduledQuantTraining();
    },
    { timezone: 'Asia/Shanghai' },
  );

  logger.info(`Quant trainer scheduler started (${cronExpr})`);
  return task;
}

export async function drainQuantTrainerScheduler(): Promise<void> {
  await Promise.allSettled([...pending]);
}
