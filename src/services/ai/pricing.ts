import { config } from '../../config';
import { query, queryOne } from '../../db/postgres';
import { redisClient } from '../../db/redis';
import { logger } from '../../utils/logger';

export interface ModelPricing {
  inputPer1M: number;
  cachedInputPer1M: number;
  outputPer1M: number;
}

const PRICING_TABLE: Array<{ match: RegExp; pricing: ModelPricing }> = [
  { match: /claude-3-5-haiku|claude-haiku/i, pricing: { inputPer1M: 0.8, cachedInputPer1M: 0.08, outputPer1M: 4.0 } },
  { match: /claude-opus/i, pricing: { inputPer1M: 15.0, cachedInputPer1M: 1.5, outputPer1M: 75.0 } },
  { match: /claude/i, pricing: { inputPer1M: 3.0, cachedInputPer1M: 0.3, outputPer1M: 15.0 } },
  { match: /gpt-6|gpt-5|astra|codex/i, pricing: { inputPer1M: 2.5, cachedInputPer1M: 0.25, outputPer1M: 10.0 } },
  { match: /gpt-4o-mini/i, pricing: { inputPer1M: 0.15, cachedInputPer1M: 0.075, outputPer1M: 0.6 } },
  { match: /gpt-4o/i, pricing: { inputPer1M: 2.5, cachedInputPer1M: 1.25, outputPer1M: 10.0 } },
  { match: /gemini.*flash/i, pricing: { inputPer1M: 0.15, cachedInputPer1M: 0.0375, outputPer1M: 0.6 } },
  { match: /gemini/i, pricing: { inputPer1M: 1.25, cachedInputPer1M: 0.3125, outputPer1M: 5.0 } },
  { match: /glm-4-flash|glm-4-air/i, pricing: { inputPer1M: 0.14, cachedInputPer1M: 0.03, outputPer1M: 0.14 } },
  { match: /glm/i, pricing: { inputPer1M: 0.7, cachedInputPer1M: 0.14, outputPer1M: 0.7 } },
  { match: /deepseek/i, pricing: { inputPer1M: 0.27, cachedInputPer1M: 0.07, outputPer1M: 1.1 } },
];

const DEFAULT_PRICING: ModelPricing = { inputPer1M: 3.0, cachedInputPer1M: 0.3, outputPer1M: 15.0 };

export const AI_COST_BRAKE_REDIS_KEY = 'ai:cost:brake';

export type CostAlertCallback = (alert: {
  severity: 'warn' | 'critical';
  hourlyCostUsd: number;
  thresholdUsd: number;
  brakeTriggered: boolean;
  callType: string;
  model: string;
}) => Promise<void> | void;

let costAlertCallback: CostAlertCallback | null = null;

export function registerAICostAlertCallback(cb: CostAlertCallback | null): void {
  costAlertCallback = cb;
}

export function resolveModelPricing(model: string): ModelPricing {
  const normalized = (model || '').trim();
  for (const entry of PRICING_TABLE) {
    if (entry.match.test(normalized)) return entry.pricing;
  }
  return DEFAULT_PRICING;
}

export function estimateModelCostUsd(params: {
  model: string;
  inputTokens: number;
  cachedInputTokens?: number;
  outputTokens: number;
}): number {
  const pricing = resolveModelPricing(params.model);
  const totalInput = Math.max(0, Number(params.inputTokens) || 0);
  const cached = Math.min(totalInput, Math.max(0, Number(params.cachedInputTokens) || 0));
  const uncached = Math.max(0, totalInput - cached);
  const output = Math.max(0, Number(params.outputTokens) || 0);

  return (
    (uncached / 1_000_000) * pricing.inputPer1M +
    (cached / 1_000_000) * pricing.cachedInputPer1M +
    (output / 1_000_000) * pricing.outputPer1M
  );
}

/** Check if the hourly AI cost hard brake is active in Redis. */
export async function isAICostBrakeActive(): Promise<boolean> {
  try {
    const val = await redisClient.get(AI_COST_BRAKE_REDIS_KEY);
    return val === '1' || val === 'true';
  } catch {
    return false;
  }
}

export async function clearAICostBrake(): Promise<void> {
  try {
    if (typeof redisClient.del === 'function') {
      await redisClient.del(AI_COST_BRAKE_REDIS_KEY);
    }
  } catch {
    // Ignore when Redis unavailable in tests
  }
}

export async function getHourlyTotalAICostUsd(): Promise<number> {
  try {
    const row = await queryOne<{ total: string | number | null }>(`
      SELECT
        COALESCE((SELECT SUM(estimated_cost_usd) FROM ai_cost_logs WHERE created_at >= NOW() - INTERVAL '1 hour'), 0)
        + COALESCE((SELECT SUM(token_cost_usd) FROM automation_runs WHERE started_at >= NOW() - INTERVAL '1 hour' AND scheduler_type <> 'in-app-cron'), 0)
        AS total
    `);
    return Number(row?.total ?? 0) || 0;
  } catch {
    // Fallback if automation_runs migration not yet applied in older test DB
    try {
      const row = await queryOne<{ total: string | number | null }>(
        `SELECT COALESCE(SUM(estimated_cost_usd), 0) AS total FROM ai_cost_logs WHERE created_at >= NOW() - INTERVAL '1 hour'`,
      );
      return Number(row?.total ?? 0) || 0;
    } catch {
      return 0;
    }
  }
}

export async function recordAICostAndCheckBrake(params: {
  callType: string;
  model: string;
  inputTokens: number;
  cachedInputTokens?: number;
  outputTokens: number;
  newsItemId?: string;
  userId?: string;
}): Promise<{ estimatedCostUsd: number; hourlyCostUsd: number; brakeTriggered: boolean }> {
  const estimatedCostUsd = estimateModelCostUsd(params);
  try {
    await query(
      `INSERT INTO ai_cost_logs (
        call_type, model, input_tokens, output_tokens,
        estimated_cost_usd, news_item_id, user_id
      ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        params.callType,
        params.model,
        params.inputTokens,
        params.outputTokens,
        estimatedCostUsd,
        params.newsItemId || null,
        params.userId || null,
      ],
    );
  } catch (error) {
    logger.warn(`Failed to insert ai_cost_logs for ${params.callType}: ${error instanceof Error ? error.message : String(error)}`);
  }

  const hourlyCostUsd = await getHourlyTotalAICostUsd();
  const alertLimit = config.AI_HOURLY_COST_ALERT_USD ?? 5.0;
  const brakeLimit = config.AI_HOURLY_COST_BRAKE_USD ?? 10.0;
  let brakeTriggered = false;

  if (hourlyCostUsd >= brakeLimit) {
    brakeTriggered = true;
    try {
      await redisClient.set(AI_COST_BRAKE_REDIS_KEY, '1', { EX: 3600 });
    } catch {
      // Ignore Redis unavailability in unit tests
    }
    logger.error(`AI hourly cost brake triggered: $${hourlyCostUsd.toFixed(4)} >= $${brakeLimit}`);
    if (costAlertCallback) {
      await Promise.resolve(costAlertCallback({
        severity: 'critical',
        hourlyCostUsd,
        thresholdUsd: brakeLimit,
        brakeTriggered: true,
        callType: params.callType,
        model: params.model,
      })).catch(() => {});
    }
  } else if (hourlyCostUsd >= alertLimit) {
    logger.warn(`AI hourly cost alert: $${hourlyCostUsd.toFixed(4)} >= $${alertLimit}`);
    if (costAlertCallback) {
      await Promise.resolve(costAlertCallback({
        severity: 'warn',
        hourlyCostUsd,
        thresholdUsd: alertLimit,
        brakeTriggered: false,
        callType: params.callType,
        model: params.model,
      })).catch(() => {});
    }
  }

  return { estimatedCostUsd, hourlyCostUsd, brakeTriggered };
}
