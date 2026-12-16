import express from 'express';
import { readFileSync } from 'fs';
import { Server } from 'http';
import jwt from 'jsonwebtoken';
import { AddressInfo } from 'net';
import path from 'path';
import type { Candlestick } from '../src/services/market-data/types';
import type { MacroLeiOverview } from '../src/services/market-data/macro-lei';
import {
  deriveMacroAllocation,
  DualSleevePaperEngine,
  evaluateLongTermTrend,
  evaluateShortTermSwing,
  LONG_TERM_RISK_BANDS,
  SHORT_TERM_RISK_BANDS,
} from '../src/services/quant/dual-sleeve-paper';
import { InMemoryPaperAccountStore, PaperTrader } from '../src/services/quant/paper-trader';

jest.mock('../src/config', () => ({
  config: {
    JWT_SECRET: 'dual-sleeve-paper-test-secret-32-chars!!',
    PREFERRED_BROKER: 'longbridge',
  },
}));
jest.mock('../src/db/queries', () => ({
  getUserById: jest.fn(),
  getUserByDiscordId: jest.fn(),
  getWatchlist: jest.fn(),
  getPositionProtections: jest.fn(),
  getRecentNews: jest.fn(),
}));
jest.mock('../src/db/postgres', () => ({
  query: jest.fn(() => { throw new Error('Live SQL forbidden in dual-sleeve paper test'); }),
  transaction: jest.fn(() => { throw new Error('Live DB transaction forbidden in dual-sleeve paper test'); }),
}));
jest.mock('../src/services/broker', () => ({
  getBrokerAdapter: jest.fn(() => { throw new Error('Live broker forbidden'); }),
}));
jest.mock('../src/services/trading/orders', () => ({
  placeDirectOrder: jest.fn(() => { throw new Error('Live orders forbidden'); }),
  resolveReconciliationOrder: jest.fn(),
}));
jest.mock('../src/utils/logger', () => ({
  logger: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

function makeBars(closes: number[], opts?: { spreadPct?: number; lastBarOverride?: Partial<Candlestick> }): Candlestick[] {
  const spread = opts?.spreadPct ?? 0.01;
  const startTs = 1700000000;
  return closes.map((close, idx) => {
    const prev = idx > 0 ? closes[idx - 1] : close;
    const open = prev;
    const high = Math.max(open, close) * (1 + spread);
    const low = Math.min(open, close) * (1 - spread);
    const bar: Candlestick = {
      timestamp: startTs + idx * 86400,
      open,
      high,
      low,
      close,
      volume: 1_000_000,
    };
    if (idx === closes.length - 1 && opts?.lastBarOverride) {
      return { ...bar, ...opts.lastBarOverride };
    }
    return bar;
  });
}

function makeMacroOverview(score: number, status: 'pos' | 'warn' | 'neg', label = '测试宏观状态'): MacroLeiOverview {
  return {
    fetchedAt: '2026-04-01T00:00:00.000Z',
    source: 'live',
    liveCount: 10,
    totalFredSeries: 14,
    regimeSummary: {
      score,
      label,
      status,
      posCount: status === 'pos' ? 8 : 3,
      warnCount: 3,
      negCount: status === 'neg' ? 8 : 1,
      summaryText: 'Test summary',
      latestSpreadBp: 45,
      latest10Y: 4.2,
      latestFedFunds: 3.75,
      latestNfp: '+180K',
      latestUnrate: '4.1%',
      latestClaims: '21.8 万',
      dot2027Median: 3.125,
    },
    dotPlot: {
      currentFedFunds: 3.75,
      latest: { label: 'latest', years: ['2026'], medians: [3.5], dots: [[3.5]] },
      prev: { label: 'prev', years: ['2026'], medians: [3.75], dots: [[3.75]] },
    },
    spreadSeries: { '1y': [], '3y': [], '5y': [] },
    indicators: [],
    timeline: [],
  };
}

// Steady uptrend: Close > EMA20 > EMA120
function uptrendBars(start = 100, count = 140, step = 0.5): Candlestick[] {
  return makeBars(Array.from({ length: count }, (_, i) => Number((start + i * step).toFixed(2))));
}

// Steady downtrend: Close < EMA20 < EMA120
function downtrendBars(start = 200, count = 140, step = 0.6): Candlestick[] {
  return makeBars(Array.from({ length: count }, (_, i) => Number(Math.max(10, start - i * step).toFixed(2))));
}

// Oversold RSI (<38) turning up + KDJ golden cross
function swingBuyBars(): Candlestick[] {
  // 20 flat/slightly rising bars, then 14 down bars to push RSI < 30 & K < D, then 2 bounce bars
  const closes = [
    ...Array.from({ length: 20 }, (_, i) => 120 + i * 0.2),
    122, 120, 117, 114, 111, 108, 105, 102, 99, 96, 94, 92, 90, 88,
    92, 97,
  ];
  return makeBars(closes, { spreadPct: 0.005 });
}

// Overbought RSI (>70) / KDJ death cross
function swingSellBars(): Candlestick[] {
  const closes = [
    ...Array.from({ length: 20 }, (_, i) => 100 + i * 1.8),
    138, 141, 144, 147, 150, 153, 156, 159, 162, 165, 168, 171, 174, 177,
    176,
  ];
  return makeBars(closes, { spreadPct: 0.005 });
}

describe('DualSleevePaperEngine isolation & logic', () => {
  it('never imports any live broker or execution adapter in dual-sleeve-paper.ts', () => {
    const source = readFileSync(
      path.resolve(__dirname, '../src/services/quant/dual-sleeve-paper.ts'),
      'utf8',
    );
    expect(source).not.toMatch(/from\s+['"][^'"]*(longbridge|futu|binance|trading\/orders|services\/broker)['"]/i);
    expect(source).not.toMatch(/getBrokerAdapter|placeDirectOrder/);
  });

  it('derives macro allocation weights across expansion, neutral, and defensive regimes', () => {
    const exp = deriveMacroAllocation(makeMacroOverview(72, 'pos', '宏观扩张'));
    expect(exp.regime).toBe('expansion');
    expect(exp.defensiveTargetPct).toBe(20);
    expect(exp.sgovWeightPct).toBe(10);
    expect(exp.goldWeightPct).toBe(10);

    const neu = deriveMacroAllocation(makeMacroOverview(52, 'warn', '宏观中性'));
    expect(neu.regime).toBe('neutral');
    expect(neu.defensiveTargetPct).toBe(35);

    const def = deriveMacroAllocation(makeMacroOverview(32, 'neg', '宏观防御'));
    expect(def.regime).toBe('defensive');
    expect(def.defensiveTargetPct).toBe(60);
    expect(def.sgovWeightPct).toBe(40);
    expect(def.goldWeightPct).toBe(20);
  });

  it('evaluates long-term EMA20/EMA120 trend and short-term KDJ/RSI/MACD swing signals accurately', () => {
    const up = evaluateLongTermTrend(uptrendBars());
    expect(up?.trendConfirmed).toBe(true);

    const down = evaluateLongTermTrend(downtrendBars());
    expect(down?.trendConfirmed).toBe(false);

    const buySwing = evaluateShortTermSwing(swingBuyBars());
    expect(buySwing?.action).toBe('buy');
    expect(buySwing?.rsiOversoldTurnUp || buySwing?.kdjGoldenCross).toBe(true);

    const sellSwing = evaluateShortTermSwing(swingSellBars());
    expect(sellSwing?.action).toBe('sell');
    expect(sellSwing?.rsiOverbought || sellSwing?.kdjDeathCross).toBe(true);
  });

  it('executes a full dual-sleeve cycle respecting 60/40 budgets, macro defensive weights, and risk bands', async () => {
    const trader = new PaperTrader(new InMemoryPaperAccountStore());
    const chartMap: Record<string, Candlestick[]> = {
      'us:SPY.US': uptrendBars(500),
      'us:AAPL.US': uptrendBars(200),
      'us:NVDA.US': uptrendBars(120),
      'hk:700.HK': downtrendBars(400), // downtrend -> excluded from long-term core
      'commodity:GC=F': uptrendBars(2400),
      'us:SGOV.US': uptrendBars(100, 140, 0.01),
      'us:TSLA.US': swingBuyBars(),
      'hk:3033.HK': swingBuyBars(),
      'btc:BTC-USD': downtrendBars(80000),
    };

    const engine = new DualSleevePaperEngine({
      trader,
      fetchMacroOverview: async () => makeMacroOverview(70, 'pos', '宏观扩张'),
      fetchCandlesticks: async (symbol, market) => chartMap[`${market}:${symbol}`] ?? [],
      fetchQuote: async () => null,
    });

    const status = await engine.runCycle('user-1');

    expect(status.runCount).toBe(1);
    expect(status.lastRunAt).not.toBeNull();
    expect(status.macroRegime?.regime).toBe('expansion');
    expect(status.sleeves.long_term.budgetPct).toBe(60);
    expect(status.sleeves.short_term.budgetPct).toBe(40);

    // Long-term sleeve should hold SGOV.US, GC=F, and trend-confirmed SPY.US / AAPL.US / NVDA.US, but NOT 700.HK
    const ltSymbols = status.sleeves.long_term.positions.map(p => p.symbol).sort();
    expect(ltSymbols).toEqual(['AAPL.US', 'GC=F', 'NVDA.US', 'SGOV.US', 'SPY.US']);
    expect(status.sleeves.long_term.allocatedUsd).toBeLessThanOrEqual(status.sleeves.long_term.budgetUsd + 50);
    for (const pos of status.sleeves.long_term.positions) {
      expect(pos.stopLossPct).toBe(LONG_TERM_RISK_BANDS.stopLossPct);
      expect(pos.takeProfitPct).toBe(LONG_TERM_RISK_BANDS.takeProfitPct);
    }

    // Short-term sleeve should have opened swing trades on TSLA.US and 3033.HK with tighter 3.5%/7.5% bands
    const stSymbols = status.sleeves.short_term.positions.map(p => p.symbol);
    expect(stSymbols).toEqual(expect.arrayContaining(['TSLA.US', '3033.HK']));
    expect(status.sleeves.short_term.allocatedUsd).toBeLessThanOrEqual(status.sleeves.short_term.budgetUsd + 50);
    for (const pos of status.sleeves.short_term.positions) {
      expect(pos.stopLossPct).toBe(SHORT_TERM_RISK_BANDS.stopLossPct);
      expect(pos.takeProfitPct).toBe(SHORT_TERM_RISK_BANDS.takeProfitPct);
    }
    expect(status.recentActions.length).toBeGreaterThan(0);
    expect(status.accountSummary.cash).toBeGreaterThanOrEqual(0);
  });

  it('exits short-term positions on TP/SL and exit signals without touching overlapping long-term positions', async () => {
    const trader = new PaperTrader(new InMemoryPaperAccountStore());
    let phase: 'entry' | 'exit' = 'entry';

    const engine = new DualSleevePaperEngine({
      trader,
      fetchMacroOverview: async () => makeMacroOverview(70, 'pos', '宏观扩张'),
      fetchCandlesticks: async (symbol, market) => {
        const key = `${market}:${symbol}`;
        if (key === 'us:NVDA.US') {
          if (phase === 'entry') {
            return makeBars([...Array.from({ length: 130 }, (_, i) => 100 + i * 0.4), 150, 148, 145, 142, 139, 136, 134, 132, 135, 139]);
          }
          // Phase 2: NVDA rallies +10% (hits short-term 7.5% TP, stays well inside long-term 22% TP)
          return makeBars(
            [...Array.from({ length: 130 }, (_, i) => 100 + i * 0.4), 139, 145, 152, 155],
            { lastBarOverride: { open: 151, high: 156, low: 150, close: 155 } },
          );
        }
        if (key === 'us:TSLA.US') {
          if (phase === 'entry') return swingBuyBars();
          // Phase 2: TSLA drops -6% (hits short-term 3.5% SL)
          const entryClose = swingBuyBars().at(-1)!.close;
          return makeBars(
            [...swingBuyBars().map(b => b.close), entryClose * 0.94],
            { lastBarOverride: { open: entryClose * 0.99, high: entryClose, low: entryClose * 0.93, close: entryClose * 0.94 } },
          );
        }
        if (key === 'us:SGOV.US') return uptrendBars(100, 140, 0.01);
        return downtrendBars(100);
      },
      fetchQuote: async () => null,
    });

    // Manually open NVDA.US in both sleeves so we verify exact cross-sleeve isolation
    await engine.placeSleeveOrder('user-iso', {
      sleeve: 'long_term',
      symbol: 'NVDA.US',
      market: 'us',
      side: 'buy',
      quantity: 100,
      price: 139,
    });
    await engine.placeSleeveOrder('user-iso', {
      sleeve: 'short_term',
      symbol: 'NVDA.US',
      market: 'us',
      side: 'buy',
      quantity: 20,
      price: 139,
    });
    await engine.placeSleeveOrder('user-iso', {
      sleeve: 'short_term',
      symbol: 'TSLA.US',
      market: 'us',
      side: 'buy',
      quantity: 50,
      price: swingBuyBars().at(-1)!.close,
    });

    phase = 'exit';
    const afterExit = await engine.runCycle('user-iso');

    // Short-term NVDA.US should have taken profit, and TSLA.US should have stopped out
    const stNvdaTrade = afterExit.sleeves.short_term.trades.find(t => t.symbol === 'NVDA.US' && t.side === 'sell');
    expect(stNvdaTrade?.reason).toBe('take_profit');
    expect(stNvdaTrade?.quantity).toBe(20);

    const stTslaTrade = afterExit.sleeves.short_term.trades.find(t => t.symbol === 'TSLA.US' && t.side === 'sell');
    expect(stTslaTrade?.reason).toBe('stop_loss');
    expect(stTslaTrade?.quantity).toBe(50);

    // Long-term NVDA.US must still be intact with at least its original 100 shares!
    const ltNvda = afterExit.sleeves.long_term.positions.find(p => p.symbol === 'NVDA.US');
    expect(ltNvda).toBeDefined();
    expect(ltNvda!.quantity).toBeGreaterThanOrEqual(100);
  });

  it('supports manual sleeve orders by notionalUsd and rejects invalid orders cleanly', async () => {
    const trader = new PaperTrader(new InMemoryPaperAccountStore());
    const engine = new DualSleevePaperEngine({
      trader,
      fetchQuote: async (symbol, market) => ({
        symbol,
        market,
        price: 200,
        timestamp: 1700000000,
        open: 198,
        high: 202,
        low: 197,
        volume: 1000,
      }),
      fetchCandlesticks: async () => [],
      fetchMacroOverview: async () => makeMacroOverview(55, 'warn'),
    });

    const buyRes = await engine.placeSleeveOrder('user-manual', {
      sleeve: 'short_term',
      symbol: 'TSLA',
      market: 'us',
      side: 'buy',
      notionalUsd: 2000,
    });

    expect(buyRes.trade.symbol).toBe('TSLA.US');
    expect(buyRes.trade.sleeve).toBe('short_term');
    expect(buyRes.trade.quantity).toBeCloseTo(10, 4);
    expect(buyRes.status.sleeves.short_term.positions[0].stopLossPct).toBe(3.5);
    expect(buyRes.status.sleeves.short_term.positions[0].takeProfitPct).toBe(7.5);

    // Selling more than sleeve holds should reject
    await expect(
      engine.placeSleeveOrder('user-manual', {
        sleeve: 'short_term',
        symbol: 'TSLA.US',
        market: 'us',
        side: 'sell',
        quantity: 25,
      }),
    ).rejects.toThrow('Insufficient short_term sleeve position');

    // Missing both quantity and notionalUsd should reject via Zod
    await expect(
      engine.placeSleeveOrder('user-manual', {
        sleeve: 'long_term',
        symbol: 'SPY.US',
        market: 'us',
        side: 'buy',
      }),
    ).rejects.toThrow();
  });

  it('starts and stops background auto-trading loop cleanly with fake timers', async () => {
    jest.useFakeTimers();
    try {
      const trader = new PaperTrader(new InMemoryPaperAccountStore());
      const engine = new DualSleevePaperEngine({
        trader,
        fetchMacroOverview: async () => makeMacroOverview(60, 'warn'),
        fetchCandlesticks: async () => uptrendBars(100),
        fetchQuote: async () => null,
      });

      const started = await engine.startAuto('user-auto', 60);
      expect(started.running).toBe(true);
      expect(started.intervalSeconds).toBe(60);
      expect(started.runCount).toBe(0);

      await jest.advanceTimersByTimeAsync(60_000);
      const afterTick = await engine.getStatus('user-auto');
      expect(afterTick.runCount).toBe(1);

      const stopped = await engine.stopAuto('user-auto');
      expect(stopped.running).toBe(false);

      await jest.advanceTimersByTimeAsync(120_000);
      const afterStop = await engine.getStatus('user-auto');
      expect(afterStop.runCount).toBe(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('persists and restores dual-sleeve holdings, overlapping symbol ownership, and exit cooldowns across engine restarts', async () => {
    const trader = new PaperTrader(new InMemoryPaperAccountStore());
    const buyBars = swingBuyBars();
    const entryClose = buyBars.at(-1)!.close;
    const stopDropBars = makeBars(
      [...buyBars.map(b => b.close), entryClose * 0.94],
      { lastBarOverride: { open: entryClose * 0.99, high: entryClose, low: entryClose * 0.93, close: entryClose * 0.94 } },
    );
    const stopBarTs = stopDropBars.at(-1)!.timestamp;
    const nowDate = new Date(stopBarTs * 1000 + 60_000);

    const nvdaHoldCloses = [
      ...Array.from({ length: 120 }, (_, i) => Number((115 + i * 0.2).toFixed(2))),
      ...Array.from({ length: 20 }, (_, i) => Number((138.8 + (i % 2 === 0 ? -0.1 : 0.2)).toFixed(2))),
    ];
    const chartMap: Record<string, Candlestick[]> = {
      'us:NVDA.US': makeBars(nvdaHoldCloses, { spreadPct: 0.002 }),
      'us:SGOV.US': uptrendBars(100, 140, 0.01),
      'us:TSLA.US': stopDropBars,
    };

    const engine1 = new DualSleevePaperEngine({
      trader,
      now: () => nowDate,
      fetchMacroOverview: async () => makeMacroOverview(70, 'pos', '宏观扩张'),
      fetchCandlesticks: async (symbol, market) => chartMap[`${market}:${symbol}`] ?? [],
      fetchQuote: async () => null,
    });

    await engine1.placeSleeveOrder('user-restart', {
      sleeve: 'long_term',
      symbol: 'NVDA.US',
      market: 'us',
      side: 'buy',
      quantity: 100,
      price: 139,
    });
    await engine1.placeSleeveOrder('user-restart', {
      sleeve: 'short_term',
      symbol: 'NVDA.US',
      market: 'us',
      side: 'buy',
      quantity: 20,
      price: 139,
    });
    await engine1.placeSleeveOrder('user-restart', {
      sleeve: 'short_term',
      symbol: 'TSLA.US',
      market: 'us',
      side: 'buy',
      quantity: 50,
      price: entryClose,
    });

    const beforeRestart = await engine1.runCycle('user-restart', { scope: 'short_term' });
    expect(beforeRestart.sleeves.short_term.trades.some(t => t.symbol === 'TSLA.US' && t.reason === 'stop_loss')).toBe(true);
    expect(beforeRestart.sleeves.short_term.positions.some(p => p.symbol === 'TSLA.US')).toBe(false);
    expect(beforeRestart.sleeves.long_term.positions.find(p => p.symbol === 'NVDA.US')?.quantity).toBe(100);
    expect(beforeRestart.sleeves.short_term.positions.find(p => p.symbol === 'NVDA.US')?.quantity).toBe(20);

    // Simulate process restart with a brand-new DualSleevePaperEngine instance sharing the same store
    const engine2 = new DualSleevePaperEngine({
      trader,
      now: () => new Date(nowDate.getTime() + 5 * 60_000),
      fetchMacroOverview: async () => makeMacroOverview(70, 'pos', '宏观扩张'),
      fetchCandlesticks: async (symbol, market) => {
        if (market === 'us' && symbol === 'TSLA.US') {
          // Even if TSLA emits a buy signal on the same bar timestamp, cooldown must block re-entry
          return buyBars.map((bar, idx) =>
            idx === buyBars.length - 1 ? { ...bar, timestamp: stopBarTs } : bar,
          );
        }
        return chartMap[`${market}:${symbol}`] ?? [];
      },
      fetchQuote: async () => null,
    });

    const restored = await engine2.getStatus('user-restart');
    expect(restored.runCount).toBe(1);
    expect(restored.lastRunAt).toBe(nowDate.toISOString());
    expect(restored.macroRegime?.regime).toBe('expansion');
    expect(restored.sleeves.long_term.positions.find(p => p.symbol === 'NVDA.US')?.quantity).toBe(100);
    expect(restored.sleeves.short_term.positions.find(p => p.symbol === 'NVDA.US')?.quantity).toBe(20);
    expect(restored.sleeves.short_term.trades.length).toBe(beforeRestart.sleeves.short_term.trades.length);
    expect(restored.recentActions.length).toBe(beforeRestart.recentActions.length);

    const afterCycle = await engine2.runCycle('user-restart', { scope: 'short_term' });
    expect(afterCycle.sleeves.short_term.positions.some(p => p.symbol === 'TSLA.US')).toBe(false);
    expect(afterCycle.sleeves.short_term.positions.find(p => p.symbol === 'NVDA.US')?.quantity).toBe(20);
  });

  it('recovers legacy unattributed positions and sell-bar cooldowns from PaperAccount after restart', async () => {
    const trader = new PaperTrader(new InMemoryPaperAccountStore());
    const buyBars = swingBuyBars();
    const latestBarTs = buyBars.at(-1)!.timestamp;
    const latestBuyClose = buyBars.at(-1)!.close;

    // Seed legacy PaperAccount directly (no account.dualSleeve metadata)
    await trader.placeOrder('user-legacy', {
      symbol: 'SGOV.US', market: 'us', side: 'buy', quantity: 50, price: 100, stopLossPct: 8, takeProfitPct: 22, timestamp: latestBarTs,
    }, 'signal');
    await trader.placeOrder('user-legacy', {
      symbol: 'AAPL.US', market: 'us', side: 'buy', quantity: 30, price: 200, stopLossPct: 8, takeProfitPct: 22, timestamp: latestBarTs,
    }, 'signal');
    await trader.placeOrder('user-legacy', {
      symbol: 'AMD.US', market: 'us', side: 'buy', quantity: 40, price: 150, stopLossPct: 3.5, takeProfitPct: 7.5, timestamp: latestBarTs,
    }, 'signal');
    await trader.placeOrder('user-legacy', {
      symbol: 'NVDA.US', market: 'us', side: 'buy', quantity: 60, price: latestBuyClose, stopLossPct: 3.5, takeProfitPct: 7.5, timestamp: latestBarTs,
    }, 'signal');
    await trader.placeOrder('user-legacy', {
      symbol: 'TSLA.US', market: 'us', side: 'buy', quantity: 10, price: 250, stopLossPct: 3.5, takeProfitPct: 7.5, timestamp: latestBarTs,
    }, 'signal');
    await trader.placeOrder('user-legacy', {
      symbol: 'TSLA.US', market: 'us', side: 'sell', quantity: 10, price: 240, timestamp: latestBarTs,
    }, 'stop_loss');

    const engine = new DualSleevePaperEngine({
      trader,
      now: () => new Date(latestBarTs * 1000 + 60_000),
      fetchMacroOverview: async () => makeMacroOverview(70, 'pos', '宏观扩张'),
      fetchCandlesticks: async (symbol, market) => {
        if (market === 'us' && (symbol === 'NVDA.US' || symbol === 'TSLA.US')) return buyBars;
        return [];
      },
      fetchQuote: async () => null,
    });

    const recovered = await engine.getStatus('user-legacy');
    expect(recovered.sleeves.long_term.positions.map(p => p.symbol).sort()).toEqual(['AAPL.US', 'SGOV.US']);
    expect(recovered.sleeves.short_term.positions.map(p => p.symbol).sort()).toEqual(['AMD.US', 'NVDA.US']);
    expect(recovered.sleeves.short_term.positions.find(p => p.symbol === 'NVDA.US')?.quantity).toBe(60);

    // Running a short-term cycle must neither duplicate-buy NVDA.US nor re-enter TSLA.US on the same bar
    const afterCycle = await engine.runCycle('user-legacy', { scope: 'short_term' });
    expect(afterCycle.sleeves.short_term.positions.find(p => p.symbol === 'NVDA.US')?.quantity).toBe(60);
    expect(afterCycle.sleeves.short_term.positions.some(p => p.symbol === 'TSLA.US')).toBe(false);
  });

  it('clears persisted dual-sleeve state when the underlying paper account is reset', async () => {
    const trader = new PaperTrader(new InMemoryPaperAccountStore());
    const engine1 = new DualSleevePaperEngine({ trader });
    await engine1.placeSleeveOrder('user-reset', {
      sleeve: 'short_term',
      symbol: 'NVDA.US',
      market: 'us',
      side: 'buy',
      quantity: 10,
      price: 120,
    });

    await trader.reset('user-reset');

    const engine2 = new DualSleevePaperEngine({ trader });
    const status = await engine2.getStatus('user-reset');
    expect(status.sleeves.long_term.positions).toEqual([]);
    expect(status.sleeves.short_term.positions).toEqual([]);
    expect(status.sleeves.short_term.trades).toEqual([]);
    expect(status.recentActions).toEqual([]);
    expect(status.runCount).toBe(0);
  });
});

describe('Dual-sleeve paper HTTP routes (/api/trade/paper/dual-sleeve/*)', () => {
  const secret = 'dual-sleeve-paper-test-secret-32-chars!!';
  const userId = '00000000-0000-4000-8000-000000000099';
  const authToken = jwt.sign({ userId }, secret, { expiresIn: '1h' });

  let server: Server;
  let baseUrl: string;
  let dualSleeveModule: typeof import('../src/services/quant/dual-sleeve-paper');

  beforeAll(async () => {
    const { getUserById } = await import('../src/db/queries');
    jest.mocked(getUserById).mockResolvedValue({ id: userId, isActive: true } as any);

    dualSleeveModule = await import('../src/services/quant/dual-sleeve-paper');
    const tradeRoutes = (await import('../src/api/routes/trade')).default;

    const app = express();
    app.use(express.json());
    app.use('/api', tradeRoutes);
    server = app.listen(0);
    const { port } = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    dualSleeveModule.dualSleevePaperEngine.clearState();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  async function req(routePath: string, method: 'GET' | 'POST' = 'GET', body?: unknown, token: string | null = authToken) {
    const res = await fetch(`${baseUrl}/api${routePath}`, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        'Content-Type': 'application/json',
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  }

  it('enforces trading auth on all dual-sleeve routes', async () => {
    expect((await req('/trade/paper/dual-sleeve/status', 'GET', undefined, null)).status).toBe(401);
    expect((await req('/trade/paper/dual-sleeve/run', 'POST', {}, null)).status).toBe(401);
    expect((await req('/trade/paper/dual-sleeve/order', 'POST', {}, null)).status).toBe(401);
    expect((await req('/trade/paper/dual-sleeve/auto/start', 'POST', {}, null)).status).toBe(401);
    expect((await req('/trade/paper/dual-sleeve/auto/stop', 'POST', {}, null)).status).toBe(401);
  });

  it('serves status, run, manual order, and auto start/stop endpoints', async () => {
    const memoryTrader = new PaperTrader(new InMemoryPaperAccountStore());
    const testEngine = new DualSleevePaperEngine({
      trader: memoryTrader,
      fetchMacroOverview: async () => makeMacroOverview(68, 'pos', '宏观扩张'),
      fetchCandlesticks: async () => uptrendBars(100),
      fetchQuote: async (symbol, market) => ({
        symbol, market, price: 150, timestamp: 1700000000, open: 149, high: 151, low: 148, volume: 1000,
      }),
    });

    jest.spyOn(dualSleeveModule.dualSleevePaperEngine, 'getStatus').mockImplementation(uid => testEngine.getStatus(uid));
    jest.spyOn(dualSleeveModule.dualSleevePaperEngine, 'runCycle').mockImplementation(uid => testEngine.runCycle(uid));
    jest.spyOn(dualSleeveModule.dualSleevePaperEngine, 'placeSleeveOrder').mockImplementation((uid, input) => testEngine.placeSleeveOrder(uid, input));
    jest.spyOn(dualSleeveModule.dualSleevePaperEngine, 'startAuto').mockImplementation((uid, sec) => testEngine.startAuto(uid, sec));
    jest.spyOn(dualSleeveModule.dualSleevePaperEngine, 'stopAuto').mockImplementation(uid => testEngine.stopAuto(uid));

    const statusRes = await req('/trade/paper/dual-sleeve/status', 'GET');
    expect(statusRes.status).toBe(200);
    expect(statusRes.body).toMatchObject({
      running: false,
      runCount: 0,
      sleeves: {
        long_term: { budgetPct: 60 },
        short_term: { budgetPct: 40 },
      },
    });

    const runRes = await req('/trade/paper/dual-sleeve/run', 'POST', {});
    expect(runRes.status).toBe(200);
    expect(runRes.body.runCount).toBe(1);

    const orderRes = await req('/trade/paper/dual-sleeve/order', 'POST', {
      sleeve: 'short_term',
      symbol: 'TSLA.US',
      market: 'us',
      side: 'buy',
      notionalUsd: 1500,
    });
    expect(orderRes.status).toBe(201);
    expect(orderRes.body.trade).toMatchObject({ sleeve: 'short_term', symbol: 'TSLA.US', side: 'buy' });

    const invalidOrder = await req('/trade/paper/dual-sleeve/order', 'POST', {
      sleeve: 'short_term',
      symbol: 'TSLA.US',
      market: 'us',
      side: 'buy',
    });
    expect(invalidOrder.status).toBe(400);

    const startRes = await req('/trade/paper/dual-sleeve/auto/start', 'POST', { intervalSeconds: 300 });
    expect(startRes.status).toBe(200);
    expect(startRes.body).toMatchObject({ running: true, intervalSeconds: 300 });

    const stopRes = await req('/trade/paper/dual-sleeve/auto/stop', 'POST', {});
    expect(stopRes.status).toBe(200);
    expect(stopRes.body).toMatchObject({ running: false });

    testEngine.stopAll();
  });
});
