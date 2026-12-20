import { z } from 'zod';
import { query } from '../../db/postgres';
import { logger } from '../../utils/logger';
import { TradeError } from '../trading/errors';

export const PRE_MARKET_MARKETS = ['hk', 'us'] as const;
export type PreMarketMarket = typeof PRE_MARKET_MARKETS[number];
export interface PreMarketSettings {
  enabledMarkets: PreMarketMarket[];
  strategyPrompt: string;
  hkPrompt: string;
  usPrompt: string;
  updatedAt?: string;
}

export const DEFAULT_PRE_MARKET_SETTINGS: PreMarketSettings = {
  enabledMarkets: ['hk', 'us'], strategyPrompt: '', hkPrompt: '', usPrompt: '',
};

export const preMarketMarketSchema = z.enum(PRE_MARKET_MARKETS);
const settingsFields = z.object({
  enabledMarkets: z.array(preMarketMarketSchema)
    .refine(items => new Set(items).size === items.length, 'Duplicate markets'),
  strategyPrompt: z.string().trim().max(2000),
  hkPrompt: z.string().trim().max(2000),
  usPrompt: z.string().trim().max(2000),
});

export const preMarketSettingsUpdateSchema = settingsFields.partial().strict()
  .refine(data => Object.values(data).some(value => value !== undefined), 'At least one setting is required');

const storedSettings = settingsFields.extend({
  updatedAt: z.union([z.date(), z.string().datetime({ offset: true })]),
});

// query() already converts SQL column names to camelCase, including RETURNING.
function decodeSettings(row: unknown): PreMarketSettings {
  const result = storedSettings.safeParse(row);
  const updatedAt = result.success ? new Date(result.data.updatedAt) : null;
  if (!result.success || !updatedAt || !Number.isFinite(updatedAt.getTime())) {
    throw new TradeError(503, '盘前设置格式异常，请核实保存结果后重试');
  }
  return { ...result.data, updatedAt: updatedAt.toISOString() };
}

export async function preMarketQuery<T>(sql: string, params: unknown[]): Promise<T[]> {
  try {
    return await query<T>(sql, params);
  } catch (error) {
    logger.warn('Pre-market storage unavailable', { code: (error as { code?: string })?.code });
    throw new TradeError(503, '盘前服务存储暂不可用，请先核实设置或推送记录');
  }
}

export async function getPreMarketSettings(userId: string): Promise<PreMarketSettings> {
  const rows = await preMarketQuery<unknown>(
    `SELECT enabled_markets, strategy_prompt, hk_prompt, us_prompt, updated_at
     FROM pre_market_settings WHERE user_id = $1`, [userId]);
  if (!rows.length) return { ...DEFAULT_PRE_MARKET_SETTINGS, enabledMarkets: [...PRE_MARKET_MARKETS] };
  return decodeSettings(rows[0]);
}

export async function upsertPreMarketSettings(
  userId: string, input: z.infer<typeof preMarketSettingsUpdateSchema>,
): Promise<PreMarketSettings> {
  const patch = preMarketSettingsUpdateSchema.parse(input);
  // PostgreSQL serializes the conflict update. Omitted fields read the latest
  // locked row, not a stale pre-read. Empty arrays and strings are explicit.
  const rows = await preMarketQuery<unknown>(
    `INSERT INTO pre_market_settings (user_id, enabled_markets, strategy_prompt, hk_prompt, us_prompt)
     VALUES ($1, COALESCE($2::text[], ARRAY['hk','us']), COALESCE($3::text, ''), COALESCE($4::text, ''), COALESCE($5::text, ''))
     ON CONFLICT (user_id) DO UPDATE SET
       enabled_markets = COALESCE($2, pre_market_settings.enabled_markets),
       strategy_prompt = COALESCE($3, pre_market_settings.strategy_prompt),
       hk_prompt = COALESCE($4, pre_market_settings.hk_prompt),
       us_prompt = COALESCE($5, pre_market_settings.us_prompt),
       updated_at = clock_timestamp()
     -- Do not commit a partial edit against a malformed row and only then
     -- discover the invalid data when decoding RETURNING.
     WHERE pre_market_settings.enabled_markets IN
       ('{}'::text[], '{hk}', '{us}', '{hk,us}', '{us,hk}')
       AND GREATEST(length(pre_market_settings.strategy_prompt), length(pre_market_settings.hk_prompt),
                    length(pre_market_settings.us_prompt)) <= 2000
       AND isfinite(pre_market_settings.updated_at)
     RETURNING enabled_markets, strategy_prompt, hk_prompt, us_prompt, updated_at`,
    [userId, patch.enabledMarkets, patch.strategyPrompt, patch.hkPrompt, patch.usPrompt]);
  return decodeSettings(rows[0]);
}
