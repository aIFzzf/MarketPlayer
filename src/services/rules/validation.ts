import { z } from 'zod';
import { normalizeSymbol } from '../market-data/symbol';

export const conditionTypes = ['macd_golden_cross', 'macd_death_cross', 'rsi_oversold', 'rsi_overbought',
  'price_above', 'price_below', 'tech_score_above', 'boll_lower_touch', 'boll_upper_touch'] as const;
const protectionPct = z.number().finite().positive().lt(100).nullable().optional();
export const tradingRuleSchema = z.object({
  name: z.string().trim().min(1).max(100),
  symbol: z.string().trim().min(1).max(32), market: z.enum(['us', 'hk', 'a', 'btc']),
  conditionType: z.enum(conditionTypes),
  conditionParams: z.object({ threshold: z.number().finite().optional(),
    price: z.number().finite().positive().optional(), score: z.number().finite().min(0).max(100).optional(),
  }).strict().default({}),
  actionType: z.enum(['signal_only', 'auto_order']).default('signal_only'),
  direction: z.enum(['buy', 'sell']).default('buy'), positionPct: z.number().finite().positive().max(100).default(10),
  stopLossPct: protectionPct, takeProfitPct: protectionPct, trailingStopPct: protectionPct,
  dryRun: z.boolean().default(true), enabled: z.boolean().default(true),
}).strict();
export const tradingRuleUpdateSchema = tradingRuleSchema.partial().refine(value => Object.keys(value).length > 0);

export function parseTradingRule(value: unknown) {
  const rule = tradingRuleSchema.parse(value);
  const { threshold, price, score } = rule.conditionParams;
  const type = rule.conditionType;
  const priceRule = type === 'price_above' || type === 'price_below';
  const rsiRule = type === 'rsi_oversold' || type === 'rsi_overbought';
  const scoreRule = type === 'tech_score_above';
  const targetPrice = price ?? threshold;
  if ((price !== undefined && !priceRule) || (score !== undefined && !scoreRule) ||
      (threshold !== undefined && !priceRule && !rsiRule && !scoreRule) ||
      (price !== undefined && threshold !== undefined) || (score !== undefined && threshold !== undefined) ||
      (priceRule && (targetPrice === undefined || targetPrice <= 0)) ||
      ((rsiRule || scoreRule) && threshold !== undefined && (threshold < 0 || threshold > 100))) {
    throw new z.ZodError([{ code: z.ZodIssueCode.custom, path: ['conditionParams'], message: 'Invalid condition parameters' }]);
  }
  try { rule.symbol = normalizeSymbol(rule.symbol, rule.market); }
  catch {
    throw new z.ZodError([{ code: z.ZodIssueCode.custom, path: ['symbol'], message: 'Invalid symbol for market' }]);
  }
  rule.actionType = 'signal_only';
  return rule;
}
