/**
 * 回测中心只读视图：策略列表、单策略运行历史与详情、复盘 K 线。
 */
import { readFile } from 'fs/promises';
import path from 'path';
import type { Candlestick } from '../market-data/types';
import {
  BacktestRunRecord, BacktestRunSummary, BacktestStrategySummary,
  getBacktestRun, listBacktestRuns, listBacktestStrategies,
} from './backtest-registry';
import { parseYahooChart } from './history-provider';

/** 回测脚本共用的日线缓存（Yahoo chart 原始 JSON，按 ticker 命名） */
export const BACKTEST_BARS_DIR = path.join(process.cwd(), 'data', 'backtest-bars', 'raw');

export interface BacktestAccountSnapshot {
  equity: number;
  cash: number;
  maxDrawdownPct: number;
  ledgerCount: number;
  openPositions: number;
  updatedAt: string;
}

export interface BacktestStrategyDetail {
  runs: BacktestRunSummary[];
  run: BacktestRunRecord | null;
  /** 仅最新一次运行：独立模拟盘账户的当前状态 */
  account: BacktestAccountSnapshot | null;
}

export async function getBacktestHub(): Promise<{ strategies: BacktestStrategySummary[] }> {
  return { strategies: await listBacktestStrategies() };
}

async function loadAccount(userId: string): Promise<BacktestAccountSnapshot | null> {
  try {
    const { query } = await import('../../db/postgres');
    const rows = await query<{ state: { equity: number; cash: number; maxDrawdownPct: number; ledger: unknown[]; positions: unknown[] }; updatedAt: Date }>(
      'SELECT state, updated_at FROM paper_accounts WHERE user_id = $1', [userId]);
    const row = rows[0];
    if (!row) return null;
    return {
      equity: row.state.equity, cash: row.state.cash, maxDrawdownPct: row.state.maxDrawdownPct,
      ledgerCount: row.state.ledger?.length ?? 0, openPositions: row.state.positions?.length ?? 0,
      updatedAt: new Date(row.updatedAt).toISOString(),
    };
  } catch {
    return null;
  }
}

export async function getBacktestStrategyDetail(strategyId: string, runId?: string): Promise<BacktestStrategyDetail> {
  const runs = await listBacktestRuns(strategyId);
  const run = await getBacktestRun(strategyId, runId);
  const isLatest = run !== null && runs[0]?.runId === run.runId;
  const account = isLatest && run.account?.userId ? await loadAccount(run.account.userId) : null;
  return { runs, run, account };
}

export async function getBacktestBars(symbol: string): Promise<Candlestick[]> {
  const ticker = symbol.toUpperCase().replace(/\.US$/, '');
  if (!/^[A-Z0-9][A-Z0-9.=^-]{0,15}$/.test(ticker)) throw new RangeError('Invalid symbol');
  try {
    return parseYahooChart(JSON.parse(await readFile(path.join(BACKTEST_BARS_DIR, `${ticker}.json`), 'utf8')));
  } catch {
    throw new RangeError('No cached bars for symbol');
  }
}
