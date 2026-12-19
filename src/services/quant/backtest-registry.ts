/**
 * 回测运行登记表：每个策略、每次运行保存为一份标准化 JSON，供「回测中心」页面统一展示。
 *
 *   reports/backtests/<strategyId>/<runId>.json
 *
 * 新策略接入只需在回测结束后调用 saveBacktestRun()，页面无需改动。
 * trades 使用 PaperTrader 账本格式（买入/卖出流水），signals 可携带 levels 在 K 线上画价位。
 */
import { link, mkdir, readdir, readFile, unlink, writeFile } from 'fs/promises';
import { randomUUID } from 'crypto';
import { setTimeout as delay } from 'timers/promises';
import path from 'path';
import type { PaperTrade } from './paper-trader';

export const BACKTEST_REGISTRY_DIR = path.join(process.cwd(), 'reports', 'backtests');
const ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const RUN_ID = /^\d{8}-\d{6}$/;

export interface BacktestWindow {
  start: string;
  end: string;
  cagrPct: number;
  totalReturnPct: number;
  maxDrawdownPct: number;
  benchmarkCagrPct: number;
}

export interface BacktestRegression {
  version: string;
  batch: string;
  kind: 'archive' | 'baseline' | 'control' | 'candidate' | 'stress';
  targetPct: number;
  benchmarkCagrPct: number;
  train?: BacktestWindow;
  holdout?: BacktestWindow;
  avgExposurePct?: number;
  maxWeightPct?: number;
  medianHoldDays?: number;
  held90Pct?: number;
}

export interface BacktestStats {
  totalReturnPct: number;
  cagrPct: number | null;
  maxDrawdownPct: number;
  sharpe: number | null;
  trades: number;
  winRatePct: number;
  profitFactor: number | null;
  avgTradePct: number;
  medianTradePct?: number;
  bestTradePct?: number;
  worstTradePct?: number;
  avgHoldCalendarDays?: number;
  avgOpenPositions?: number;
  exitReasons?: Record<string, number>;
  signals?: number;
  signalsSkipped?: number;
  regression?: BacktestRegression;
}

export interface BacktestPriceLevel {
  label: string;
  price: number;
  color?: string;
  /** 0 实线 1 点线 2 虚线 */
  style?: 0 | 1 | 2;
}

export interface BacktestSignal {
  symbol: string;
  date: string;
  /** entered / skipped_* 等 */
  action: string;
  /** 在信号表中展示的字段（列名 → 值） */
  fields?: Record<string, string | number | null>;
  /** 在交易复盘 K 线上画出的价位 */
  levels?: BacktestPriceLevel[];
  /** 复盘图上的信号标记文字 */
  marker?: string;
}

export interface BacktestRunRecord {
  schemaVersion: 1;
  strategyId: string;
  strategyName: string;
  description?: string;
  tags?: string[];
  /** 规则说明，逐条展示 */
  rules?: string[];
  params?: Record<string, unknown>;
  runId: string;
  generatedAt: string;
  period: { start: string; end: string };
  universe: string[];
  market: string;
  currency?: string;
  initialCapital: number;
  account?: { discordUserId: string; userId: string | null; displayName: string };
  stats: BacktestStats;
  benchmark?: { symbol: string; totalReturnPct: number; curve: Array<{ date: string; equity: number }> };
  equityCurve: Array<{ date: string; equity: number; positions?: number }>;
  trades: PaperTrade[];
  /** 仅当有分批减仓时用于逐笔分析，保留实际成交在 trades 中。 */
  roundTripLedger?: PaperTrade[];
  signals: BacktestSignal[];
  variants?: Array<{ name: string; stats: BacktestStats }>;
  notes?: string[];
}

export type BacktestRunSummary = Pick<BacktestRunRecord,
  'strategyId' | 'strategyName' | 'description' | 'tags' | 'runId' | 'generatedAt' | 'period' | 'universe' | 'market'
  | 'initialCapital' | 'account' | 'stats'> & {
  benchmark?: { symbol: string; totalReturnPct: number };
};

export interface BacktestStrategySummary {
  latest: BacktestRunSummary;
  runCount: number;
  /** 最新运行的权益曲线（按周抽样，归一到 100） */
  curve: Array<{ date: string; value: number }>;
  benchmarkCurve: Array<{ date: string; value: number }>;
}

export function makeRunId(date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}

function assertId(value: string, pattern: RegExp, label: string): void {
  if (!pattern.test(value)) throw new RangeError(`Invalid ${label}`);
}

export async function saveBacktestRun(record: BacktestRunRecord, dir = BACKTEST_REGISTRY_DIR): Promise<string> {
  assertId(record.strategyId, ID, 'strategyId');
  assertId(record.runId, RUN_ID, 'runId');
  const folder = path.join(dir, record.strategyId);
  await mkdir(folder, { recursive: true });
  const file = path.join(folder, `${record.runId}.json`);
  // Only publish complete files. Concurrent runs must never replace an earlier ledger.
  const temp = path.join(folder, '.' + randomUUID() + '.tmp');
  try {
    await writeFile(temp, JSON.stringify(record), { flag: 'wx' });
    await link(temp, file);
  } finally {
    await unlink(temp).catch(() => undefined);
  }
  return file;
}

/** Keep timestamp IDs compatible with existing bookmarks and running servers. */
export async function appendBacktestRun(input: Omit<BacktestRunRecord, 'generatedAt' | 'runId'>,
  dir = BACKTEST_REGISTRY_DIR): Promise<BacktestRunRecord> {
  for (;;) {
    const now = new Date();
    const record = { ...input, runId: makeRunId(now), generatedAt: now.toISOString() };
    try {
      await saveBacktestRun(record, dir);
      return record;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      await delay(1000 - now.getMilliseconds());
    }
  }
}

async function listRunIds(strategyId: string, dir: string): Promise<string[]> {
  assertId(strategyId, ID, 'strategyId');
  try {
    return (await readdir(path.join(dir, strategyId)))
      .filter(f => f.endsWith('.json')).map(f => f.slice(0, -5)).filter(id => RUN_ID.test(id)).sort().reverse();
  } catch { return []; }
}

export async function getBacktestRun(strategyId: string, runId?: string, dir = BACKTEST_REGISTRY_DIR): Promise<BacktestRunRecord | null> {
  assertId(strategyId, ID, 'strategyId');
  const ids = await listRunIds(strategyId, dir);
  const chosen = runId ?? ids[0];
  if (!chosen) return null;
  assertId(chosen, RUN_ID, 'runId');
  if (!ids.includes(chosen)) return null;
  return JSON.parse(await readFile(path.join(dir, strategyId, `${chosen}.json`), 'utf8')) as BacktestRunRecord;
}

export function summarizeRun(run: BacktestRunRecord): BacktestRunSummary {
  return {
    strategyId: run.strategyId, strategyName: run.strategyName, description: run.description, tags: run.tags,
    runId: run.runId, generatedAt: run.generatedAt, period: run.period, universe: run.universe, market: run.market,
    initialCapital: run.initialCapital, account: run.account, stats: run.stats,
    benchmark: run.benchmark ? { symbol: run.benchmark.symbol, totalReturnPct: run.benchmark.totalReturnPct } : undefined,
  };
}

/** 每周最后一个点，归一化到 100 */
function weeklyNormalized(curve: Array<{ date: string; equity: number }>): Array<{ date: string; value: number }> {
  if (!curve.length) return [];
  const base = curve[0].equity;
  const out: Array<{ date: string; value: number }> = [];
  let lastWeek = '';
  for (const p of curve) {
    const d = new Date(`${p.date}T00:00:00Z`);
    const week = String(Math.floor((d.getTime() / 86400000 + 3) / 7));
    const point = { date: p.date, value: +(p.equity / base * 100).toFixed(3) };
    if (week === lastWeek) out[out.length - 1] = point; else out.push(point);
    lastWeek = week;
  }
  return out;
}

export async function listBacktestStrategies(dir = BACKTEST_REGISTRY_DIR): Promise<BacktestStrategySummary[]> {
  let folders: string[];
  try { folders = (await readdir(dir, { withFileTypes: true })).filter(d => d.isDirectory() && ID.test(d.name)).map(d => d.name); }
  catch { return []; }
  const out: BacktestStrategySummary[] = [];
  for (const id of folders) {
    const ids = await listRunIds(id, dir);
    if (!ids.length) continue;
    const run = await getBacktestRun(id, ids[0], dir);
    if (!run) continue;
    out.push({
      latest: summarizeRun(run), runCount: ids.length,
      curve: weeklyNormalized(run.equityCurve), benchmarkCurve: weeklyNormalized(run.benchmark?.curve ?? []),
    });
  }
  return out.sort((a, b) => b.latest.generatedAt.localeCompare(a.latest.generatedAt));
}

export async function listBacktestRuns(strategyId: string, dir = BACKTEST_REGISTRY_DIR): Promise<BacktestRunSummary[]> {
  const ids = await listRunIds(strategyId, dir);
  const runs: BacktestRunSummary[] = [];
  for (const id of ids) {
    const run = await getBacktestRun(strategyId, id, dir);
    if (run) runs.push(summarizeRun(run));
  }
  return runs;
}
