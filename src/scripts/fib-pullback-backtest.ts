/**
 * 周线趋势 + 日线斐波那契回踩 —— 模拟盘回测脚本（结果登记到回测中心）
 *
 * 用法：
 *   npx ts-node --transpile-only src/scripts/fib-pullback-backtest.ts                  # 跑全部预设
 *   npx ts-node --transpile-only src/scripts/fib-pullback-backtest.ts --preset fib-pullback
 *   npx ts-node --transpile-only src/scripts/fib-pullback-backtest.ts --dry-run        # 不写数据库、不登记
 *
 * 每个预设 = 一个策略 = 一个独立模拟盘账户（users.discord_user_id = 'paper-bt-<preset>'），
 * 每次运行会先 reset 该账户，并在 reports/backtests/<preset>/<runId>.json 新增一条运行记录。
 *
 * 日线缓存：data/backtest-bars/raw/<TICKER>.json（Yahoo chart 原始响应）。Yahoo 常拒绝 Node fetch（403），
 * 可先用 curl 下载：curl -A "Mozilla/5.0" -o data/backtest-bars/raw/AAPL.json \
 *   "https://query1.finance.yahoo.com/v8/finance/chart/AAPL?interval=1d&range=10y"
 */
import 'dotenv/config';
import { stats } from '../services/quant/backtest-metrics';
import { mkdir, readFile, writeFile } from 'fs/promises';
import path from 'path';
import type { Candlestick } from '../services/market-data/types';
import { makeRunId, saveBacktestRun, BacktestStats, BacktestSignal } from '../services/quant/backtest-registry';
import { BACKTEST_BARS_DIR } from '../services/quant/backtest-hub';
import { parseYahooChart } from '../services/quant/history-provider';
import { InMemoryPaperAccountStore, PaperTrader, PostgresPaperAccountStore } from '../services/quant/paper-trader';
import { FibReplayInstrument, FibReplayOptions, FibReplayResult, replayFibPullback } from '../services/quant/fib-pullback-replay';
import { DEFAULT_FIB_PULLBACK_CONFIG, FibPullbackConfig } from '../services/quant/fib-pullback-strategy';

export const UNIVERSE = [
  'AAPL', 'MSFT', 'NVDA', 'GOOGL', 'AMZN', 'META', 'TSLA', 'AMD', 'AVGO', 'NFLX',
  'COST', 'JPM', 'V', 'MA', 'UNH', 'LLY', 'XOM', 'CVX', 'HD', 'PG',
  'KO', 'PEP', 'WMT', 'ORCL', 'CRM', 'ADBE', 'INTC', 'QCOM', 'TXN', 'MU',
  'AMAT', 'LRCX', 'BAC', 'GS', 'CAT', 'DE', 'BA', 'DIS', 'NKE', 'MCD',
  'ABBV', 'MRK', 'PFE', 'TMO', 'ISRG', 'NOW', 'UBER', 'SHOP', 'PLTR', 'COIN',
];
const BENCHMARK = 'SPY';
const TRADE_START = Date.parse('2019-01-01T00:00:00Z') / 1000;
const INITIAL_CAPITAL = 100000;

type ReplayBase = Omit<FibReplayOptions, 'userId'>;
const BASE: ReplayBase = {
  initialCapital: INITIAL_CAPITAL, commissionBps: 5, slippageBps: 5, positionPct: 0.1, maxPositions: 10,
  maxHoldDays: 60, startTimestamp: TRADE_START,
};

interface Preset {
  id: string;
  name: string;
  description: string;
  tags: string[];
  options: ReplayBase;
  rules: (cfg: FibPullbackConfig) => string[];
}

const commonExecution = '执行：信号次日开盘买入，单笔 10% 权益，最多 10 只；止损 = 回踩低点下 1%；止盈 = 波段 127.2% 扩展；周线收官趋势破坏或持有满 60 个交易日离场；手续费、滑点各 5bp。';

const PRESETS: Preset[] = [
  {
    id: 'fib-pullback',
    name: '周线趋势 + 斐波那契回踩（原始规则）',
    description: '周 EMA20>EMA120、周 MACD 能量柱>0、筹码单峰；日线回踩 50%/61.8% 后 MACD 金叉。',
    tags: ['趋势', '回踩', '斐波那契', '美股'],
    options: BASE,
    rules: c => [
      `周线：EMA${c.weeklyFastEma} 在 EMA${c.weeklySlowEma} 之上；周 MACD 能量柱 > 0；筹码单峰（主峰 ±${c.chipPeakBandPct}% 内占比 ≥ ${c.minChipPeakShare * 100}%）且现价在主峰上方。`,
      `日线：${c.swingLookback} 日内上涨波段（≥ ${c.minSwingPct}%）回踩到 50% / 61.8%（容差 ${c.fibTolerancePct}%），收盘不破 78.6%；回踩低点后 ${c.crossWithinDays} 日内日 MACD 金叉。`,
      commonExecution,
    ],
  },
  {
    id: 'fib-pullback-relaxed',
    name: '周线趋势 + 斐波那契回踩（放宽：周 DIF>0、无筹码过滤）',
    description: '把周 MACD 条件放宽为 DIF 在零轴上方，并去掉筹码过滤；用于对比原始规则。',
    tags: ['趋势', '回踩', '斐波那契', '美股', '放宽'],
    options: { ...BASE, strategy: { weeklyMacdMode: 'dif', useChipFilter: false } },
    rules: c => [
      `周线：EMA${c.weeklyFastEma} 在 EMA${c.weeklySlowEma} 之上；周 MACD DIF > 0（零轴上方）；不做筹码过滤。`,
      `日线：${c.swingLookback} 日内上涨波段（≥ ${c.minSwingPct}%）回踩到 50% / 61.8%（容差 ${c.fibTolerancePct}%），收盘不破 78.6%；回踩低点后 ${c.crossWithinDays} 日内日 MACD 金叉。`,
      commonExecution.replace('周线收官趋势破坏', '周线收官 EMA 死叉或 DIF 转负'),
    ],
  },
];

const VARIANTS: Array<{ name: string; options: ReplayBase }> = [
  { name: '原始规则（含筹码过滤）', options: BASE },
  { name: '去掉筹码过滤', options: { ...BASE, strategy: { useChipFilter: false } } },
  { name: '周 MACD 口径改为 DIF>0', options: { ...BASE, strategy: { weeklyMacdMode: 'dif' } } },
  { name: 'DIF>0 且去掉筹码过滤', options: { ...BASE, strategy: { weeklyMacdMode: 'dif', useChipFilter: false } } },
  { name: '回踩容差收紧到 0.5%', options: { ...BASE, strategy: { fibTolerancePct: 0.5 } } },
  { name: '周 MACD 转负不离场', options: { ...BASE, exitOnWeeklyMacdNegative: false } },
];

async function loadBars(ticker: string): Promise<Candlestick[]> {
  const file = path.join(BACKTEST_BARS_DIR, `${ticker}.json`);
  try {
    const bars = parseYahooChart(JSON.parse(await readFile(file, 'utf8')));
    if (bars.length) return bars;
  } catch { /* 无缓存 */ }
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${ticker}?interval=1d&range=10y`;
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error(`${ticker}: HTTP ${res.status}`);
  const raw = await res.text();
  const bars = parseYahooChart(JSON.parse(raw));
  await mkdir(BACKTEST_BARS_DIR, { recursive: true });
  await writeFile(file, raw);
  return bars;
}

export function toSignals(result: Pick<FibReplayResult, 'signals'>): BacktestSignal[] {
  return result.signals.map(s => {
    const range = s.swingHigh - s.swingLow;
    return {
      symbol: s.symbol, date: s.date, action: s.action, marker: 'MACD 金叉',
      fields: {
        收盘: +s.close.toFixed(2), 回踩节点: `${s.touched}%`, 波段低: +s.swingLow.toFixed(2), 波段高: +s.swingHigh.toFixed(2),
        回踩低点: +s.pullbackLow.toFixed(2), 止损: +s.stopPrice.toFixed(2), 止盈: +s.targetPrice.toFixed(2),
        '周 MACD 柱': +s.weeklyHistogram.toFixed(3), 筹码主峰占比: s.chipPeakShare === null ? null : `${(s.chipPeakShare * 100).toFixed(1)}%`,
      },
      levels: [
        { label: '波段高', price: s.swingHigh, color: '#9aabc1', style: 0 },
        { label: '50%', price: s.swingHigh - range * 0.5, color: '#f5c368', style: 2 },
        { label: '61.8%', price: s.swingHigh - range * 0.618, color: '#f5a368', style: 2 },
        { label: '78.6%', price: s.swingHigh - range * 0.786, color: '#b07a5a', style: 2 },
        { label: '波段低', price: s.swingLow, color: '#9aabc1', style: 0 },
        { label: '止损', price: s.stopPrice, color: '#ff7c8b', style: 1 },
        { label: '止盈', price: s.targetPrice, color: '#4bd9ac', style: 1 },
      ],
    };
  });
}

async function ensureBacktestUser(discordId: string, name: string): Promise<string> {
  const { query } = await import('../db/postgres');
  const rows = await query<{ id: string }>(
    `INSERT INTO users (discord_user_id, discord_username) VALUES ($1, $2)
     ON CONFLICT (discord_user_id) DO UPDATE SET discord_username = EXCLUDED.discord_username
     RETURNING id`, [discordId, name.slice(0, 100)]);
  return rows[0].id;
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const only = arg('--preset');
  const presets = only ? PRESETS.filter(p => p.id === only) : PRESETS;
  if (!presets.length) throw new Error(`Unknown preset ${only}; available: ${PRESETS.map(p => p.id).join(', ')}`);

  const instruments: FibReplayInstrument[] = [];
  const failed: string[] = [];
  for (const ticker of UNIVERSE) {
    try { instruments.push({ symbol: `${ticker}.US`, market: 'us', bars: await loadBars(ticker) }); }
    catch (e) { failed.push(`${ticker}: ${(e as Error).message}`); }
  }
  const spy = (await loadBars(BENCHMARK)).filter(b => b.timestamp >= TRADE_START);
  const benchmarkCurve = spy.map(b => ({
    date: new Date(b.timestamp * 1000).toISOString().slice(0, 10), equity: +(INITIAL_CAPITAL * b.close / spy[0].close).toFixed(2),
  }));
  const benchmarkPct = +((spy[spy.length - 1].close / spy[0].close - 1) * 100).toFixed(2);
  console.log(`Loaded ${instruments.length} symbols; failed: ${failed.join(', ') || 'none'}`);

  const variants: Array<{ name: string; stats: BacktestStats }> = [];
  for (const v of VARIANTS) {
    const r = await replayFibPullback(new PaperTrader(new InMemoryPaperAccountStore()), instruments, { ...v.options, userId: 'memory' });
    variants.push({ name: v.name, stats: stats(r, INITIAL_CAPITAL) });
  }

  if (!dryRun) { const { initPostgres } = await import('../db/postgres'); await initPostgres(); }
  for (const preset of presets) {
    const discordUserId = `paper-bt-${preset.id}`.slice(0, 32);
    const displayName = `Backtest · ${preset.name}`;
    const userId = dryRun ? null : await ensureBacktestUser(discordUserId, displayName);
    const trader = new PaperTrader(dryRun ? new InMemoryPaperAccountStore() : new PostgresPaperAccountStore());
    const result = await replayFibPullback(trader, instruments, { ...preset.options, userId: userId ?? 'memory' });
    const cfg = { ...DEFAULT_FIB_PULLBACK_CONFIG, ...preset.options.strategy };
    const execution: Partial<ReplayBase> = { ...preset.options };
    delete execution.strategy;
    delete execution.startTimestamp;
    const runStats = stats(result, INITIAL_CAPITAL);
    const record = {
      schemaVersion: 1 as const,
      strategyId: preset.id, strategyName: preset.name, description: preset.description, tags: preset.tags,
      rules: preset.rules(cfg),
      params: { ...cfg, ...execution },
      runId: makeRunId(), generatedAt: new Date().toISOString(),
      period: { start: result.equityCurve[0]?.date ?? '', end: result.equityCurve.at(-1)?.date ?? '' },
      universe: instruments.map(i => i.symbol), market: 'us', currency: 'USD', initialCapital: INITIAL_CAPITAL,
      account: { discordUserId, userId, displayName },
      stats: runStats,
      benchmark: { symbol: BENCHMARK, totalReturnPct: benchmarkPct, curve: benchmarkCurve },
      equityCurve: result.equityCurve, trades: result.trades, signals: toSignals(result), variants,
      notes: [
        '期末仍持有的仓位按最后收盘价平仓（end_of_data），便于统计。',
        '筹码分布使用成交量估算（无换手率数据），仅供参考。',
        ...(failed.length ? [`数据缺失：${failed.join('; ')}`] : []),
      ],
    };
    if (dryRun) { console.log(preset.id, JSON.stringify(runStats)); continue; }
    const file = await saveBacktestRun(record);
    console.log(`${preset.id}: ${JSON.stringify(runStats)} → ${file}`);
    await new Promise(r => setTimeout(r, 1100)); // runId 精确到秒，避免同秒覆盖
  }
  if (!dryRun) { const { closePostgres } = await import('../db/postgres'); await closePostgres(); }
}

if (require.main === module) main().catch(err => { console.error(err); process.exit(1); });
