/**
 * 把「周线趋势 + 日线斐波那契回踩」策略逐日回放到 PaperTrader 模拟盘账户。
 *
 * 每个交易日的顺序（避免未来函数）：
 *   1. 开盘：执行前一日收盘产生的离场信号（周线趋势破坏 / 持有超时）
 *   2. 开盘：执行前一日收盘产生的入场信号（按开盘价买入，挂止损/止盈）
 *   3. 盘中：PaperTrader.processBar 处理止损 / 止盈（跳空优先、同根两者都触及时止损优先）
 *   4. 收盘：评估新的入场 / 离场信号，留到下一交易日开盘执行
 */
import type { ChartMarket } from '../../types/market';
import type { Candlestick } from '../market-data/types';
import type { PaperAccount, PaperTrade, PaperTrader } from './paper-trader';
import {
  createSymbolContext,
  DEFAULT_FIB_PULLBACK_CONFIG,
  evaluateFibPullback,
  FibPullbackConfig,
  FibPullbackSignal,
  SymbolContext,
} from './fib-pullback-strategy';

export interface FibReplayOptions {
  userId: string;
  initialCapital?: number;
  commissionBps?: number;
  slippageBps?: number;
  /** 单笔仓位占当前权益比例 */
  positionPct?: number;
  maxPositions?: number;
  maxHoldDays?: number;
  /** 只在该时间戳（秒）之后开始交易，之前作为指标预热 */
  startTimestamp?: number;
  strategy?: Partial<FibPullbackConfig>;
  /** 周 MACD 转负（已完成周，口径与入场一致）时离场 */
  exitOnWeeklyMacdNegative?: boolean;
}

export interface FibReplayInstrument {
  symbol: string;
  market: ChartMarket;
  bars: Candlestick[];
}

export interface FibReplaySignalRecord {
  symbol: string;
  date: string;
  close: number;
  touched: '50' | '61.8';
  swingLow: number;
  swingHigh: number;
  pullbackLow: number;
  stopPrice: number;
  targetPrice: number;
  weeklyHistogram: number;
  chipPeakShare: number | null;
  action: 'entered' | 'skipped_max_positions' | 'skipped_cash' | 'skipped_held';
}

export interface FibReplayResult {
  account: PaperAccount;
  trades: PaperTrade[];
  signals: FibReplaySignalRecord[];
  equityCurve: Array<{ date: string; equity: number; positions: number }>;
}

const dateOf = (ts: number) => new Date(ts * 1000).toISOString().slice(0, 10);

interface Prepared {
  symbol: string;
  market: ChartMarket;
  bars: Candlestick[];
  ctx: SymbolContext;
  byDate: Map<string, number>;
}

export async function replayFibPullback(
  trader: PaperTrader, instruments: FibReplayInstrument[], options: FibReplayOptions,
): Promise<FibReplayResult> {
  const config: FibPullbackConfig = { ...DEFAULT_FIB_PULLBACK_CONFIG, ...options.strategy };
  const positionPct = options.positionPct ?? 0.1;
  const maxPositions = options.maxPositions ?? 10;
  const maxHoldDays = options.maxHoldDays ?? 60;
  const exitOnWeekly = options.exitOnWeeklyMacdNegative ?? true;
  const start = options.startTimestamp ?? 0;

  await trader.reset(options.userId, {
    initialCapital: options.initialCapital ?? 100000,
    commissionBps: options.commissionBps ?? 5,
    slippageBps: options.slippageBps ?? 5,
  });

  const prepared: Prepared[] = instruments.filter(i => i.bars.length > 0).map(i => ({
    symbol: i.symbol, market: i.market, bars: i.bars, ctx: createSymbolContext(i.bars, config),
    byDate: new Map(i.bars.map((b, idx) => [dateOf(b.timestamp), idx])),
  }));
  const dates = [...new Set(prepared.flatMap(p => [...p.byDate.keys()]))].sort();

  const pendingEntries = new Map<string, { prep: Prepared; signal: FibPullbackSignal }>();
  const pendingExits = new Set<string>();
  const entryDayIndex = new Map<string, number>();
  const signals: FibReplaySignalRecord[] = [];
  const trades: PaperTrade[] = [];
  const equityCurve: FibReplayResult['equityCurve'] = [];
  let account = await trader.summary(options.userId);

  for (const date of dates) {
    const today = prepared.map(p => ({ p, idx: p.byDate.get(date) })).filter((x): x is { p: Prepared; idx: number } => x.idx !== undefined);
    const held = () => new Set(account.positions.map(pos => pos.symbol));

    // 1. 开盘离场
    for (const { p, idx } of today) {
      if (!pendingExits.has(p.symbol) || !held().has(p.symbol)) continue;
      const out = await trader.processBar(options.userId, p.symbol, p.market, p.bars[idx], true);
      trades.push(...out);
      pendingExits.delete(p.symbol);
      entryDayIndex.delete(p.symbol);
      account = await trader.summary(options.userId);
    }

    // 2. 开盘入场
    for (const { p, idx } of today) {
      const pending = pendingEntries.get(p.symbol);
      if (!pending) continue;
      pendingEntries.delete(p.symbol);
      if (held().has(p.symbol) || account.positions.length >= maxPositions) continue;
      const open = p.bars[idx].open;
      const { stopPrice, targetPrice } = pending.signal;
      if (open <= stopPrice || open >= targetPrice) continue; // 跳空已越过止损/止盈，放弃
      const budget = Math.min(account.equity * positionPct, account.cash * 0.995);
      if (budget < 100) continue;
      const quantity = Math.floor((budget / open) * 1e4) / 1e4;
      const trade = await trader.placeOrder(options.userId, {
        symbol: p.symbol, market: p.market, side: 'buy', quantity, price: open,
        stopLossPct: Math.min(99, (1 - stopPrice / open) * 100),
        takeProfitPct: (targetPrice / open - 1) * 100,
        timestamp: p.bars[idx].timestamp,
      }, 'signal');
      trades.push(trade);
      entryDayIndex.set(p.symbol, 0);
      account = await trader.summary(options.userId);
    }

    // 3. 盘中止损 / 止盈 + 按收盘价估值
    for (const { p, idx } of today) {
      if (!held().has(p.symbol)) continue;
      const out = await trader.processBar(options.userId, p.symbol, p.market, p.bars[idx], false);
      if (out.length) { trades.push(...out); entryDayIndex.delete(p.symbol); pendingExits.delete(p.symbol); }
      account = await trader.summary(options.userId);
    }

    // 4. 收盘评估
    const heldNow = held();
    for (const { p, idx } of today) {
      if (heldNow.has(p.symbol)) {
        const days = (entryDayIndex.get(p.symbol) ?? 0) + 1;
        entryDayIndex.set(p.symbol, days);
        // 只在周线收官日判断趋势破坏，避免「入场用当周部分周、离场用上周完成周」造成的次日秒出
        const weekly = p.ctx.weekly.isWeekEnd(idx) ? p.ctx.weekly.stateAt(idx) : null;
        const macd = weekly ? (config.weeklyMacdMode === 'dif' ? weekly.dif : weekly.histogram) : 0;
        const trendBroken = weekly !== null && (weekly.emaFast < weekly.emaSlow || (exitOnWeekly && macd < 0));
        if (trendBroken || days >= maxHoldDays) pendingExits.add(p.symbol);
        continue;
      }
      if (p.bars[idx].timestamp < start) continue;
      const signal = evaluateFibPullback(p.ctx, idx, config);
      if (!signal) continue;
      const free = maxPositions - account.positions.length - pendingEntries.size;
      const action: FibReplaySignalRecord['action'] = free <= 0 ? 'skipped_max_positions'
        : account.cash < 100 ? 'skipped_cash' : 'entered';
      signals.push({
        symbol: p.symbol, date, close: signal.close, touched: signal.swing.touched,
        swingLow: signal.swing.low, swingHigh: signal.swing.high, pullbackLow: signal.swing.pullbackLow,
        stopPrice: signal.stopPrice, targetPrice: signal.targetPrice, weeklyHistogram: signal.weekly.histogram,
        chipPeakShare: signal.chip?.peakShare ?? null, action,
      });
      if (action === 'entered') pendingEntries.set(p.symbol, { prep: p, signal });
    }
    if (today.some(x => x.p.bars[x.idx].timestamp >= start)) equityCurve.push({ date, equity: account.equity, positions: account.positions.length });
  }

  // 数据结束：按最后收盘价平仓，便于统计
  for (const pos of [...account.positions]) {
    const p = prepared.find(x => x.symbol === pos.symbol)!;
    const last = p.bars[p.bars.length - 1];
    trades.push(await trader.placeOrder(options.userId, {
      symbol: pos.symbol, market: pos.market, side: 'sell', quantity: pos.quantity, price: last.close, timestamp: last.timestamp,
    }, 'end_of_data'));
  }
  account = await trader.summary(options.userId);
  return { account, trades, signals, equityCurve };
}
