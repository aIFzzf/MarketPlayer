import { createHash } from 'node:crypto';
import { query, queryOne } from '../../db/postgres';
import { technicalVerdict } from '../indicators/composite-scorer';
import type { getMarketAnalysis } from '../market-data/analysis';
import type { StockAISynthesis } from '../ai/analyzer';
import type { Signal, SignalDelivery } from '../../models/signal';
import type { assess, debate, measure } from './committee';
import type { freeze } from './performance';

type Analysis = Awaited<ReturnType<typeof getMarketAnalysis>>;
type Step = { key: string; title: string; summary: string; facts: unknown;
  vote?: { weight: number; value: number }; barCount?: number };
type Decision = { id: string; symbol: string; market: string; createdAt: Date; action: string; steps: Step[] };
type Report = ReturnType<typeof assess> & { reviews: Awaited<ReturnType<typeof debate>>;
  aiRequested: boolean; forward?: ReturnType<typeof freeze> };
type Comment = { step: string; revision: number; verdict: string; note: string };
export type Kind = 'technical' | 'signal' | 'committee';

export function technicalSteps(a: Analysis, ai: StockAISynthesis): Step[] {
  const s = a.technicalSignal;
  const last = a.candlesticks.at(-1);
  const price = (n: number | null | undefined) => n == null ? '缺失' : Number(n.toPrecision(8));
  const { avgCost, profitRatio, supportLevel, resistanceLevel, unavailableReason } = a.chipDistribution;
  const steps: Step[] = [{ key: 'source', title: '行情与周期', barCount: a.candlesticks.length,
    summary: a.timeframe + ' · ' + a.candlesticks.length + ' 根 K 线 · 末根收盘 ' + price(last?.close),
    facts: { timeframe: a.timeframe, version: 'composite-v1', quote: a.quote, circulatingShares: a.circulatingShares ?? null, bars: a.candlesticks } }];
  const explanation: Record<string, string> = {
    MACD: '金叉或死叉优先，其余取柱值与 DIF 的方向均值',
    RSI: '超卖记正、超买记负，其他按相对 50 的位置计分',
    MA: '比较收盘价与均线及相邻均线的排列',
    Bollinger: '触及下轨记正、上轨记负，带内按中轨位置计分',
    Chips: '比较价格与平均成本、获利占比与 50% 的关系',
  };
  const factors: [string, string, unknown][] = [
    ['MACD', 'MACD 动量', a.macd.latest], ['RSI', 'RSI 强弱', a.rsi.latest],
    ['MA', '均线排列', Object.fromEntries(Object.entries(a.ma).map(([k,v]) => [k, v.latest]))],
    ['Bollinger', '布林带', a.bollinger.latest],
    ['Chips', '筹码分布', { avgCost, profitRatio, supportLevel, resistanceLevel, unavailableReason }],
  ];
  for (const [key, title, facts] of factors) {
    const v = s.votes.find(item => item.key === key);
    steps.push({ key, title, summary: v ? explanation[key] + ' · 对总分贡献 ' + (v.weight * v.value / 2).toFixed(2) : '缺少可用数据，贡献为零',
      facts, ...(v ? { vote: { weight: v.weight, value: v.value } } : {}) });
  }
  steps.push({ key: 'score', title: '评分与方向', summary: s.action + ' · ' + s.score + '/100 · 覆盖 ' + s.coverage +
    '%。基准 50 分，加上各项贡献后四舍五入。至少 26 根且覆盖 ≥60% 时，≥65 买入，≤35 卖出，其他观望。',
    facts: { score: s.score, coverage: s.coverage, reasons: s.reasons, action: s.action } },
  { key: 'prices', title: '入场与止盈止损', summary: s.action === 'hold' ? '观望，未生成价格' :
    '入场 ' + price(s.suggestedEntryPrice) + ' · 止损 ' + price(s.suggestedStopLossPrice) + ' · 止盈 ' + price(s.suggestedTakeProfitPrice) +
    '。取末根收盘，止损幅度取布林带宽度的四分之一，限制在 2% 至 10%，无带宽数据时用 5%。止盈幅度为两倍。',
    facts: { entry: s.suggestedEntryPrice, stop: s.suggestedStopLossPrice, target: s.suggestedTakeProfitPrice,
      stopLossPct: s.stopLossPct, takeProfitPct: s.takeProfitPct } },
  { key: 'ai', title: 'AI 综合解读', summary: ai.status === 'completed' ? ai.summary : '未生成 · ' + ai.reason, facts: ai });
  return steps;
}

export async function archiveAnalysis(owner: string, a: Analysis, ai: StockAISynthesis) {
  const [row] = await query<{ id: string }>(`INSERT INTO technical_decisions(user_id,symbol,market,timeframe,action,steps)
    VALUES ($1,$2,$3,$4,$5,$6::jsonb) RETURNING id`,
  [owner, a.symbol, a.market, a.timeframe, a.technicalSignal.action, JSON.stringify(technicalSteps(a, ai))]);
  return row?.id;
}

export async function listDecisions(owner: string, symbol: string, offset: number) {
  return query(`SELECT * FROM (
    SELECT 'technical' AS kind,id,symbol,market,created_at,action,timeframe FROM technical_decisions WHERE user_id=$1
    UNION ALL SELECT 'committee',id,report->>'code',report#>>'{params,market}',created_at,report->>'verdict','1d'
      FROM research_committee WHERE user_id=$1
    UNION ALL SELECT 'signal',s.id,s.symbol,s.market,s.created_at,s.direction,NULL
      FROM signals s JOIN signal_deliveries d ON d.signal_id=s.id WHERE d.user_id=$1
    ) x WHERE strpos(upper(symbol),upper($2))>0 ORDER BY created_at DESC,id DESC LIMIT 31 OFFSET $3`, [owner,symbol,offset]);
}

export async function decision(owner: string, kind: Kind, id: string): Promise<Decision | null> {
  const args = [owner, id];
  if (kind === 'technical') return queryOne<Decision>(`SELECT id,symbol,market,created_at,action,steps
    FROM technical_decisions WHERE user_id=$1 AND id=$2`, args);
  if (kind === 'committee') {
    const row = await queryOne<{ createdAt: Date; report: Report; outcome: ReturnType<typeof measure> | null }>(
      'SELECT created_at, report, outcome FROM research_committee WHERE user_id=$1 AND id=$2', args);
    if (!row) return null;
    const r = row.report;
    const steps: Step[] = [{ key: 'sources', title: '数据来源', summary: '日线截至 ' + r.day + ' · ' + r.policy,
      facts: { params: r.params, runId: r.runId, engine: r.engine, signalDay: r.trace?.signalDay, macroDay: r.trace?.macroDay } }];
    for (const e of r.evidence) steps.push({ key: 'e-' + e.id, title: e.role, summary: e.label + ' · ' + e.detail,
      facts: e.id === 'N' ? r.events : e });
    for (const event of r.events) {
      if (!event.id) continue;
      const impact = event.impact;
      steps.push({ key: 'event-' + event.id, title: '新闻事件 · ' + event.source,
        summary: event.title + (impact ? ' · 事件解读 ' + impact.directionLabel + ' · ' + impact.analysis : ''),
        facts: event });
    }
    for (const [i, stage] of (r.trace?.stages ?? []).entries()) {
      for (const [j,c] of stage.checks.entries()) steps.push({ key: 'rule-' + i + '-' + j, title: stage.name + ' · ' + c.name,
        summary: c.observed + ' · 触发条件 ' + c.condition + (c.triggered ? ' · 已触发' : ' · 未触发'), facts: c });
    }
    steps.push({ key: 'decision', title: '研究结论', summary: r.verdict,
      facts: { blockers: r.blockers, gaps: r.gaps, disagreements: r.disagreements } });
    steps.push({ key: 'debate', title: 'AI 辩论', summary: r.reviews.length ? '正反方独立发言，主席归纳' :
      r.aiRequested ? '未完成' : '未启用', facts: { aiRequested: r.aiRequested } });
    r.reviews.forEach((v,i) => steps.push({ key: 'ai-' + i, title: v.role, summary: v.text, facts: v }));
    if (r.forward) steps.push({ key: 'weights', title: '绩效加权', summary: r.forward.scope +
      (r.forward.long ? ' · 模拟持有' : ' · 模拟空仓'), facts: r.forward });
    steps.push({ key: 'follow', title: '五日复盘', summary: row.outcome ?
      row.outcome.from + ' 至 ' + row.outcome.to + ' · ' + row.outcome.change.toFixed(2) + '%' : '尚未复盘', facts: row.outcome });
    return { id, createdAt: row.createdAt, symbol: r.code, market: r.params.market, action: r.verdict, steps };
  }
  const s = await queryOne<Signal & Pick<SignalDelivery,'riskCheckResult'> & {
    title: string; url: string; source: string; publishedAt: Date; aiSummary: string; outcomes: unknown }>(
    `SELECT s.*,d.risk_check_result,n.title,n.url,n.source,n.published_at,n.ai_summary,
      (SELECT jsonb_agg(to_jsonb(o) ORDER BY o.observed_at) FROM signal_outcomes o WHERE o.signal_id=s.id) AS outcomes
      FROM signals s JOIN signal_deliveries d ON s.id=d.signal_id LEFT JOIN news_items n ON n.id=s.news_item_id
      WHERE d.user_id=$1 AND s.id=$2`, args);
  if (!s) return null;
  const steps: Step[] = [
    { key: 'news', title: '关联新闻', summary: s.title || '无关联新闻', facts: { newsItemId: s.newsItemId,
      title: s.title, url: s.url, source: s.source, publishedAt: s.publishedAt, summary: s.aiSummary } },
    { key: 'model', title: '分析来源与价格', summary: s.research?.model || '未记录模型', facts: s.research ?? null },
    { key: 'decision', title: '原始信号 · ' + s.direction, summary: s.reasoning, facts: { direction: s.direction,
      confidence: s.confidence, positionPct: s.suggestedPositionPct, stopLossPct: s.stopLossPct,
      takeProfitPct: s.takeProfitPct, expiresAt: s.expiresAt } },
    { key: 'risk', title: '推送时风控', summary: s.riskCheckResult?.status || '未记录', facts: s.riskCheckResult },
    { key: 'follow', title: '后续表现', summary: s.outcomes ? '已记录观察窗口' : '尚无观测', facts: s.outcomes },
  ];
  return { id, symbol: s.symbol, market: s.market, createdAt: s.createdAt, action: s.direction, steps };
}

export function fingerprint(step: Step) {
  return createHash('sha256').update(JSON.stringify(step)).digest('hex');
}

export function trial(steps: Step[], comments: Comment[]) {
  const latest = new Map<string, Comment>();
  for (const c of comments) if ((latest.get(c.step)?.revision ?? 0) < c.revision) latest.set(c.step, c);
  const excluded = steps.filter(s => s.vote && latest.get(s.key)?.verdict === 'exclude').map(s => s.key);
  if (!excluded.length) return null;
  let coverage = 0, delta = 0;
  for (const s of steps) if (s.vote && !excluded.includes(s.key)) {
    coverage += s.vote.weight;
    delta += s.vote.weight * s.vote.value;
  }
  return { excluded, coverage, ...technicalVerdict(delta, coverage, steps[0].barCount ?? 0) };
}

export function comments(owner: string, kind: Kind, id: string) {
  return query<Comment & { createdAt: Date }>(`SELECT id,step,revision,verdict,note,created_at,snapshot,review
    FROM decision_comments WHERE user_id=$1 AND kind=$2 AND decision_id=$3 ORDER BY revision DESC, created_at DESC`, [owner,kind,id]);
}

// Only surface feedback that existed when the selected decision was created.
export function earlierFeedback(owner: string, kind: Kind, id: string) {
  const scope = {
    technical: 'SELECT id,user_id,symbol,market,timeframe,created_at FROM technical_decisions WHERE user_id=$1',
    committee: `SELECT id,user_id,report->>'code' AS symbol,report#>>'{params,market}' AS market,
      '1d' AS timeframe,created_at FROM research_committee WHERE user_id=$1`,
    signal: `SELECT s.id,d.user_id,s.symbol,s.market,'signal' AS timeframe,s.created_at FROM signals s
      JOIN signal_deliveries d ON d.signal_id=s.id WHERE d.user_id=$1`,
  }[kind];
  return query(`WITH history AS (${scope})
    SELECT DISTINCT ON (c.step) c.step,c.revision,c.note,c.verdict,c.created_at,c.decision_id
    FROM decision_comments c JOIN history h ON c.decision_id=h.id AND c.user_id=h.user_id
    JOIN history current_row ON current_row.id=$2 AND current_row.symbol=h.symbol
      AND current_row.market=h.market AND current_row.timeframe=h.timeframe
    WHERE c.user_id=$1 AND c.kind=$3 AND c.created_at < current_row.created_at AND h.id<>$2
    ORDER BY c.step,c.created_at DESC,c.revision DESC`, [owner,id,kind]);
}
