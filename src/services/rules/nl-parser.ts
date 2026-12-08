import { z } from 'zod';
import { marketFromSymbol } from '../market-data/symbol';
import { TradingMarket } from '../../types/market';
import { parseTradingRule, tradingRuleSchema } from './validation';

type Rule = ReturnType<typeof parseTradingRule>;
export const naturalLanguageRuleSchema = z.object({
  text: z.string().trim().min(1).max(2000),
  defaults: tradingRuleSchema.partial().optional(),
}).strict();

function invalid(message: string): never {
  throw new z.ZodError([{ code: z.ZodIssueCode.custom, path: ['text'], message }]);
}

const aliases: Array<[RegExp, string, TradingMarket]> = [
  [/苹果|\bapple\b/i, 'AAPL', 'us'], [/英伟达|\bnvidia\b/i, 'NVDA', 'us'],
  [/腾讯|\btencent\b/i, '700.HK', 'hk'], [/茅台|\bmoutai\b/i, '600519.SH', 'a'],
  [/特斯拉|\btesla\b/i, 'TSLA', 'us'], [/比特币|\bbitcoin\b/i, 'BTC-USD', 'btc'],
  [/黄金|\bgold\b/i, 'GLD', 'us'],
];

/** Deterministic, local parsing of the single-condition rules supported by the engine. */
export function parseNaturalLanguageRule(text: string, defaults: Partial<Rule> = {}) {
  const input = naturalLanguageRuleSchema.parse({ text, defaults });
  text = input.text.normalize('NFKC');
  const warnings: string[] = [];
  const alias = aliases.find(([pattern]) => pattern.test(text));
  // Exclude prose and indicator names before looking for a ticker.
  const reserved = new Set(('when if then and or at a the is to me for of with price breaks break above below crosses cross over under buy sell long short auto automatic automatically order alert notify signal only position stop loss take profit trailing trail dry run paper live real trade trading rsi macd boll bollinger score technical oversold overbought golden death bullish bearish percent us hk').split(' '));
  const codes = text.match(/(?:\b(?:US|HK|SH|SZ)\.[A-Z0-9]+\b|\b\d{1,6}\.(?:HK|SH|SS|SZ)\b|\b[A-Z][A-Z0-9]*(?:[.-][A-Z]+)?\b)/gi) || [];
  const explicit = codes.find(code => !reserved.has(code.toLowerCase()) &&
    !['sl', 'tp'].includes(code.toLowerCase()) &&
    (code === code.toUpperCase() || /[.\d]|^btc(?:-usd)?$|^(?:aapl|nvda|tsla|msft|gld|amzn|meta|googl)$/i.test(code)) &&
    !aliases.some(([pattern]) => pattern.test(code)));
  const numeric = text.match(/^(?:当|如果|when\s+|if\s+)?\s*(\d{6})(?![\d.%])/i);
  const symbol = explicit || (numeric ? numeric[1] : undefined) || alias?.[1] || defaults.symbol;
  if (!symbol) invalid('未识别标的，请填写股票代码或常用名称。');
  const market: TradingMarket = explicit ? marketFromSymbol(explicit)
    : numeric ? 'a' : alias?.[2] ?? defaults.market ?? marketFromSymbol(symbol);
  if (alias?.[1] === 'GLD' && !explicit) warnings.push('黄金映射为美股黄金 ETF GLD，不是黄金期货或现货。');

  const candidates: Array<{ conditionType: Rule['conditionType']; conditionParams: Rule['conditionParams']; label: string }> = [];
  const add = (conditionType: Rule['conditionType'], conditionParams: Rule['conditionParams'], label: string) => candidates.push({ conditionType, conditionParams, label });
  const number = '(-?\\d+(?:\\.\\d+)?)';
  const below = '(?:低于|小于|跌破|below|under|<=|<|≤)';
  const above = '(?:高于|大于|突破|above|over|>=|>|≥)';
  const rsiLow = text.match(new RegExp(`RSI\\s*(?:\\(14\\)\\s*)?(?:is\\s+)?${below}\\s*${number}`, 'i'));
  const rsiHigh = text.match(new RegExp(`RSI\\s*(?:\\(14\\)\\s*)?(?:is\\s+)?${above}\\s*${number}`, 'i'));
  if (rsiLow || /RSI\s*(?:超卖|oversold)/i.test(text)) add('rsi_oversold', { threshold: rsiLow ? Number(rsiLow[1]) : 30 }, 'RSI 低于或等于');
  if (rsiHigh || /RSI\s*(?:超买|overbought)/i.test(text)) add('rsi_overbought', { threshold: rsiHigh ? Number(rsiHigh[1]) : 70 }, 'RSI 高于或等于');
  if (/(?:MACD\s*(?:金叉|golden\s*cross|bullish\s*cross))|(?:金叉|golden\s*cross)\s*MACD/i.test(text)) add('macd_golden_cross', {}, 'MACD 金叉');
  if (/(?:MACD\s*(?:死叉|death\s*cross|bearish\s*cross))|(?:死叉|death\s*cross)\s*MACD/i.test(text)) add('macd_death_cross', {}, 'MACD 死叉');
  const priceLow = text.match(new RegExp(`(?:价格|股价|price)\\s*(?:(?:breaks?|cross(?:es)?|is)\\s*)?${below}\\s*\\$?${number}`, 'i'));
  const priceHigh = text.match(new RegExp(`(?:价格|股价|price)\\s*(?:(?:breaks?|cross(?:es)?|is)\\s*)?${above}\\s*\\$?${number}`, 'i'));
  if (priceLow) add('price_below', { price: Number(priceLow[1]) }, '价格低于');
  if (priceHigh) add('price_above', { price: Number(priceHigh[1]) }, '价格高于');
  const score = text.match(new RegExp(`(?:技术评分|评分|(?:technical\\s*)?score)\\s*${above}\\s*${number}`, 'i'));
  if (score) add('tech_score_above', { score: Number(score[1]) }, '技术评分高于');
  if (/(?:布林|BOLL(?:INGER)?).*?(?:下轨|lower\s*band)/i.test(text)) add('boll_lower_touch', {}, '触及 BOLL 下轨');
  if (/(?:布林|BOLL(?:INGER)?).*?(?:上轨|upper\s*band)/i.test(text)) add('boll_upper_touch', {}, '触及 BOLL 上轨');
  if (candidates.length > 1) invalid('当前每条规则只支持一个触发条件，请拆分多个条件。');
  if (!candidates.length) invalid('未识别触发条件，请描述 RSI、MACD、价格、技术评分或 BOLL 条件。');
  const condition = candidates[0];

  const pct = (pattern: string): number | undefined => {
    const match = text.match(new RegExp(`(?:${pattern})\\s*(?:为|:|of|at)?\\s*${number}\\s*%`, 'i'));
    return match ? Number(match[1]) : undefined;
  };
  const stopLossPct = pct('(?<!移动)(?<!跟踪)止损|stop[ -]?loss|SL');
  const takeProfitPct = pct('止盈|take[ -]?profit|TP');
  const trailingStopPct = pct('移动止损|跟踪止损|trailing[ -]?stop');
  const positionPct = pct('仓位|position(?:\\s+size)?|(?:自动)?买入|卖出|做多|做空|buy|sell|long|short');
  const sell = /卖出|做空|\b(?:sell|short)\b/i.test(text);
  const buy = /买入|做多|\b(?:buy|long)\b/i.test(text);
  if (buy && sell) invalid('请为每条规则指定一个买卖方向。');
  const alert = /提醒|通知|仅信号|\b(?:alert|notify|signal\s*only)\b/i.test(text);
  const noAuto = /(?:不要|禁止|不)自动|\b(?:do not|don't|never)\s+auto/i.test(text);
  const auto = !noAuto && /自动(?:买入|卖出|下单|交易)|\bauto(?:matic(?:ally)?)?\b/i.test(text);
  const noLive = /(?:不要|禁止|不)实盘|\b(?:no|never)\s+live\b|\bdo not\s+(?:use\s+)?live\b/i.test(text);
  const simulation = noLive || /(?<!关闭)模拟|仿真|\b(?:dry[ -]?run|paper)\b/i.test(text);
  const live = !noLive && /实盘|真实(?:执行|交易|下单)|关闭模拟|\b(?:live|real)\s*(?:trading|trade|orders?)\b/i.test(text);
  if (simulation && live) invalid('模拟与实盘指令冲突，请明确执行模式。');
  if (alert && auto) warnings.push('同时出现提醒和自动执行，已选择仅信号，请在表单中确认。');
  const rule = parseTradingRule({
    ...defaults, name: defaults.name || input.text.slice(0, 100), symbol, market,
    conditionType: condition.conditionType, conditionParams: condition.conditionParams,
    direction: sell ? 'sell' : buy ? 'buy' : defaults.direction ?? 'buy',
    positionPct: positionPct ?? defaults.positionPct ?? 10,
    stopLossPct: stopLossPct ?? defaults.stopLossPct ?? null,
    takeProfitPct: takeProfitPct ?? defaults.takeProfitPct ?? null,
    trailingStopPct: trailingStopPct ?? defaults.trailingStopPct ?? null,
    actionType: alert || noAuto ? 'signal_only' : auto ? 'auto_order' : defaults.actionType ?? 'signal_only',
    dryRun: simulation ? true : live ? false : defaults.dryRun ?? true,
  });
  if (auto) warnings.push('自动下单已禁用；规则仅生成信号，每笔委托需用户手动确认。');
  if (!auto && !alert) warnings.push('默认仅生成信号，每笔委托需用户手动确认。');
  if (positionPct === undefined) warnings.push(`未指定仓位，使用 ${rule.positionPct}%。`);
  if (rule.dryRun) warnings.push('当前为模拟执行；保存后可点击评估。');
  const target = Object.values(condition.conditionParams).join('');
  const protection = [['止损', rule.stopLossPct], ['止盈', rule.takeProfitPct], ['移动止损', rule.trailingStopPct]]
    .filter(([, value]) => value != null).map(([label, value]) => `${label} ${value}%`).join('，');
  const explanation = `${rule.symbol} / ${rule.market.toUpperCase()}：${condition.label}${target ? ' ' + target : ''} 时${rule.direction === 'buy' ? '买入/做多' : '卖出/做空'} ${rule.positionPct}% 仓位；${rule.actionType === 'auto_order' ? '自动下单' : '仅信号提醒'}；${rule.dryRun ? '模拟标记' : '信号提醒，委托需手动确认'}${protection ? '；' + protection : ''}。`;
  return { rule, explanation, warnings };
}
