import { randomUUID } from 'crypto';
import * as db from '../../db/queries';
import { TradingRule } from '../../models/user';
import { getMarketAnalysis } from '../market-data/analysis';
import { placeDirectOrder, TradeError } from '../trading';
import { validateActiveUser } from '../trading/validation';
import { publishTradingEvent } from '../notification/events';
import { notificationRegistry } from '../notification/registry';
import { createNotificationPayload } from '../notification/payload';
import { logger } from '../../utils/logger';
import { parseTradingRule } from './validation';

type MarketAnalysis = Awaited<ReturnType<typeof getMarketAnalysis>>;
export const RULE_COOLDOWN_MS = 15 * 60 * 1000;

/** Price predicates prefer a live quote; band touches use the analyzed daily close. */
export function matchesRuleCondition(rule: Pick<TradingRule, 'conditionType' | 'conditionParams'>, analysis: MarketAnalysis): boolean {
  const params = rule.conditionParams;
  const threshold = typeof params.threshold === 'number' ? params.threshold : undefined;
  const price = analysis.quote?.price ?? analysis.candlesticks.at(-1)?.close;
  const close = analysis.candlesticks.at(-1)?.close;
  const rsi = analysis.rsi.latest?.value;
  const score = analysis.technicalSignal.score;
  const target = typeof params.price === 'number' ? params.price : threshold;
  const scoreTarget = typeof params.score === 'number' ? params.score : threshold ?? 65;
  const finite = (value: number | undefined): value is number => value !== undefined && Number.isFinite(value);
  switch (rule.conditionType) {
    case 'macd_golden_cross': return analysis.macd.latest?.crossSignal === 'golden';
    case 'macd_death_cross': return analysis.macd.latest?.crossSignal === 'death';
    case 'rsi_oversold': return finite(rsi) && rsi <= (threshold ?? 30);
    case 'rsi_overbought': return finite(rsi) && rsi >= (threshold ?? 70);
    case 'price_above': return finite(price) && finite(target) && price > target;
    case 'price_below': return finite(price) && finite(target) && price < target;
    case 'tech_score_above': return analysis.candlesticks.length > 0 && Number.isFinite(score) && score > scoreTarget;
    case 'boll_lower_touch': return finite(close) && finite(analysis.bollinger.latest?.lower) && close <= analysis.bollinger.latest!.lower;
    case 'boll_upper_touch': return finite(close) && finite(analysis.bollinger.latest?.upper) && close >= analysis.bollinger.latest!.upper;
    default: return false;
  }
}

export interface RuleEvaluation {
  ruleId: string;
  matched: boolean;
  status: 'disabled' | 'cooldown' | 'not_matched' | 'changed' | 'signal_created' | 'order_placed' | 'failed';
  signalId?: string;
  orderId?: string;
  error?: string;
}

export async function evaluateTradingRule(userId: string, id: string): Promise<RuleEvaluation> {
  const rule = await db.getTradingRule(userId, id);
  if (!rule) throw new TradeError(404, 'Trading rule not found');
  const user = await db.getUserById(userId);
  validateActiveUser(user);
  const result = { ruleId: rule.id, matched: false };
  if (!rule.enabled) return { ...result, status: 'disabled' };
  if (rule.lastTriggeredAt && Date.now() - new Date(rule.lastTriggeredAt).getTime() < RULE_COOLDOWN_MS) {
    return { ...result, status: 'cooldown' };
  }
  // Validate persisted rules too: malformed legacy rows must never place orders.
  const parsed = parseTradingRule({ name: rule.name, symbol: rule.symbol, market: rule.market,
    conditionType: rule.conditionType, conditionParams: rule.conditionParams, actionType: rule.actionType,
    direction: rule.direction, positionPct: Number(rule.positionPct),
    stopLossPct: rule.stopLossPct == null ? null : Number(rule.stopLossPct),
    takeProfitPct: rule.takeProfitPct == null ? null : Number(rule.takeProfitPct),
    trailingStopPct: rule.trailingStopPct == null ? null : Number(rule.trailingStopPct),
    dryRun: rule.dryRun, enabled: rule.enabled });
  const analysis = await getMarketAnalysis(rule.symbol, rule.market, '1d');
  if (!matchesRuleCondition(parsed, analysis)) return { ...result, status: 'not_matched' };
  const claimed = await db.claimTradingRule(rule);
  if (!claimed) return { ...result, status: 'changed' };
  const protection = {
    stopLossPct: parsed.stopLossPct ?? (user.defaultStopLossPct == null ? undefined : Number(user.defaultStopLossPct)),
    takeProfitPct: parsed.takeProfitPct ?? (user.defaultTakeProfitPct == null ? undefined : Number(user.defaultTakeProfitPct)),
    trailingStopPct: parsed.trailingStopPct ?? undefined,
  };
  // Retain the claim after any downstream failure, including ambiguous broker responses.
  if (!parsed.dryRun && parsed.actionType === 'auto_order') {
    const order = await placeDirectOrder(userId, { symbol: parsed.symbol, market: parsed.market,
      direction: parsed.direction, positionPct: parsed.positionPct, ...protection });
    return { ...result, matched: true, status: 'order_placed', orderId: order.id };
  }
  const reasoning = `${parsed.dryRun ? '[模拟] ' : ''}交易规则「${rule.name}」触发: ${rule.conditionType}`;
  const signal = await db.createSignal({ symbol: parsed.symbol, market: parsed.market,
    direction: parsed.direction === 'buy' ? 'long' : 'short', confidence: analysis.technicalSignal.confidence,
    suggestedPositionPct: parsed.positionPct, reasoning, expiresAt: new Date(Date.now() + RULE_COOLDOWN_MS), ...protection });
  // Rule alerts are informational: no confirmable delivery or broker call in this path.
  const delivery = await db.createSignalDelivery({ userId, signalId: signal.id, orderToken: randomUUID(),
    status: 'ignored', sentAt: new Date() });
  publishTradingEvent('signal', { signal, delivery, ruleId: rule.id, dryRun: parsed.dryRun }, userId);
  await notificationRegistry.dispatch(user, createNotificationPayload('signal', `MarketPlayer 规则 ${parsed.symbol}`,
    reasoning, { symbol: parsed.symbol, market: parsed.market, signalId: signal.id, deliveryId: delivery.id }))
    .catch(() => { logger.warn(`Trading rule notification failed: rule=${rule.id}`); });
  return { ...result, matched: true, status: 'signal_created', signalId: signal.id };
}

export async function evaluateAllTradingRules(userId: string): Promise<RuleEvaluation[]> {
  const rules = await db.getTradingRules(userId);
  const results: RuleEvaluation[] = [];
  // Orders are sequential so subsequent rules observe the latest account risk state.
  for (const rule of rules) {
    try { results.push(await evaluateTradingRule(userId, rule.id)); }
    catch (error) {
      results.push({ ruleId: rule.id, matched: false, status: 'failed',
        error: error instanceof TradeError ? error.message : 'Rule evaluation failed' });
    }
  }
  return results;
}
