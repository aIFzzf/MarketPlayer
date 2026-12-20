import express from 'express';
import { readFileSync } from 'fs';
import { Server } from 'http';
import jwt from 'jsonwebtoken';
import { AddressInfo } from 'net';
import path from 'path';
import type { Candlestick, ChartMarket } from '../src/services/market-data/types';
import type { MacroLeiOverview } from '../src/services/market-data/macro-lei';
import {
  classifyAssetClass,
  deriveMacroAllocation,
  DualSleevePaperEngine,
  DualSleevePaperService,
  evaluateLongTermTrend,
  evaluateShortTermSwing,
  InMemoryDualSleeveStateStore,
  PostgresDualSleeveStateStore,
  LONG_TERM_RISK_BANDS,
  SHORT_TERM_RISK_BANDS,
} from '../src/services/quant/dual-sleeve-paper';
import {
  DISCOVERY_POOL,
  scanOpportunities,
  selectScanBatch,
} from '../src/services/quant/opportunity-scanner';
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
  it('never imports any live broker or execution adapter in dual-sleeve-paper.ts or opportunity-scanner.ts', () => {
    for (const rel of ['../src/services/quant/dual-sleeve-paper.ts', '../src/services/quant/opportunity-scanner.ts']) {
      const source = readFileSync(path.resolve(__dirname, rel), 'utf8');
      expect(source).not.toMatch(/from\s+['"][^'"]*(longbridge|futu|binance|trading\/orders|services\/broker)['"]/i);
      expect(source).not.toMatch(/getBrokerAdapter|placeDirectOrder/);
    }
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

  it('hydrates existing PaperAccount positions & ledger into a fresh DualSleevePaperService instance after restart', async () => {
    const accountStore = new InMemoryPaperAccountStore();
    const trader = new PaperTrader(accountStore);

    // Pre-populate PaperAccount directly (simulating historical trades persisted in PostgreSQL paper_accounts)
    await trader.placeOrder('user-restart', {
      symbol: 'SGOV.US', market: 'us', side: 'buy', quantity: 50, price: 100.5, stopLossPct: 8, takeProfitPct: 22, timestamp: 1710000000,
    }, 'signal');
    await trader.placeOrder('user-restart', {
      symbol: 'GC=F', market: 'commodity', side: 'buy', quantity: 2, price: 2400, stopLossPct: 8, takeProfitPct: 22, timestamp: 1710003600,
    }, 'signal');
    await trader.placeOrder('user-restart', {
      symbol: 'TSLA.US', market: 'us', side: 'buy', quantity: 10, price: 200, stopLossPct: 3.5, takeProfitPct: 7.5, timestamp: 1710007200,
    }, 'signal');
    // Winning sell on TSLA.US
    await trader.placeOrder('user-restart', {
      symbol: 'TSLA.US', market: 'us', side: 'sell', quantity: 10, price: 220, timestamp: 1710010800,
    }, 'take_profit');
    // Losing sell on CL=F
    await trader.placeOrder('user-restart', {
      symbol: 'CL=F', market: 'commodity', side: 'buy', quantity: 20, price: 80, stopLossPct: 3.5, takeProfitPct: 7.5, timestamp: 1710014400,
    }, 'signal');
    await trader.placeOrder('user-restart', {
      symbol: 'CL=F', market: 'commodity', side: 'sell', quantity: 20, price: 76, timestamp: 1710018000,
    }, 'stop_loss');
    // Still-open short-term position on NVDA.US
    await trader.placeOrder('user-restart', {
      symbol: 'NVDA.US', market: 'us', side: 'buy', quantity: 15, price: 120, stopLossPct: 3.5, takeProfitPct: 7.5, timestamp: 1710021600,
    }, 'manual');

    // Fresh instance with empty stateStore (simulating cold server restart before state table existed)
    const freshService = new DualSleevePaperService({
      trader,
      stateStore: new InMemoryDualSleeveStateStore(),
      fetchMacroOverview: async () => makeMacroOverview(60, 'warn'),
      fetchCandlesticks: async () => [],
      fetchQuote: async () => null,
    });

    const status = await freshService.getStatus('user-restart');

    // All 3 open positions must be restored with real quantities, cost basis, SL/TP, and assetClass
    const ltPositions = status.sleeves.long_term.positions;
    const stPositions = status.sleeves.short_term.positions;
    expect(ltPositions.map(p => p.symbol).sort()).toEqual(['GC=F', 'SGOV.US']);
    expect(stPositions.map(p => p.symbol)).toEqual(['NVDA.US']);

    const goldPos = ltPositions.find(p => p.symbol === 'GC=F')!;
    expect(goldPos.quantity).toBe(2);
    expect(goldPos.assetClass).toBe('commodity');
    expect(goldPos.stopLossPct).toBe(8);

    const sgovPos = ltPositions.find(p => p.symbol === 'SGOV.US')!;
    expect(sgovPos.assetClass).toBe('bond_cash');

    const nvdaPos = stPositions.find(p => p.symbol === 'NVDA.US')!;
    expect(nvdaPos.quantity).toBe(15);
    expect(nvdaPos.assetClass).toBe('us_equity');
    expect(nvdaPos.stopLossPct).toBe(3.5);

    // Full 7-trade history must be hydrated newest-first and NEVER reset to 0
    expect(status.tradeHistory).toHaveLength(7);
    expect(status.tradeHistory[0].id).toBe(7);
    expect(status.tradeHistory[6].id).toBe(1);
    expect(status.tradeHistory.every(t => typeof t.executedAt === 'string' && t.executedAt.includes('T'))).toBe(true);

    // Verify historySummary accuracy (5 buys, 2 sells: 1 winner TSLA, 1 loser CL=F => 50% win rate)
    expect(status.historySummary.totalTrades).toBe(7);
    expect(status.historySummary.buyTrades).toBe(5);
    expect(status.historySummary.sellTrades).toBe(2);
    expect(status.historySummary.winningTrades).toBe(1);
    expect(status.historySummary.losingTrades).toBe(1);
    expect(status.historySummary.winRatePct).toBe(50);
    expect(status.historySummary.totalCommission).toBeGreaterThan(0);
    expect(status.historySummary.byAssetClass).toMatchObject({
      bond_cash: 1,
      commodity: 3,
      us_equity: 3,
    });
    // Realized PnL: TSLA (+200 before fees) + CL=F (-80 before fees) > 0
    expect(status.historySummary.totalRealizedPnl).toBeGreaterThan(100);
  });

  it('classifies asset classes and autonomously discovers & trades broad US equities and commodities', async () => {
    expect(classifyAssetClass('GC=F', 'commodity')).toBe('commodity');
    expect(classifyAssetClass('SI=F', 'commodity')).toBe('commodity');
    expect(classifyAssetClass('CL=F', 'commodity')).toBe('commodity');
    expect(classifyAssetClass('HG=F', 'commodity')).toBe('commodity');
    expect(classifyAssetClass('GLD.US', 'us')).toBe('commodity');
    expect(classifyAssetClass('SLV.US', 'us')).toBe('commodity');
    expect(classifyAssetClass('USO.US', 'us')).toBe('commodity');
    expect(classifyAssetClass('CPER.US', 'us')).toBe('commodity');
    expect(classifyAssetClass('URA.US', 'us')).toBe('commodity');
    expect(classifyAssetClass('DBC.US', 'us')).toBe('commodity');
    expect(classifyAssetClass('XLE.US', 'us')).toBe('commodity');
    expect(classifyAssetClass('SGOV.US', 'us')).toBe('bond_cash');
    expect(classifyAssetClass('TLT.US', 'us')).toBe('bond_cash');
    expect(classifyAssetClass('NVDA.US', 'us')).toBe('us_equity');
    expect(classifyAssetClass('700.HK', 'hk')).toBe('hk_equity');
    expect(classifyAssetClass('BTC-USD', 'btc')).toBe('crypto');
    expect(classifyAssetClass('ETH-USD', 'crypto')).toBe('crypto');

    // Pool covers broad US equities + commodities + HK + crypto
    expect(DISCOVERY_POOL.filter(i => i.assetClass === 'us_equity').length).toBeGreaterThanOrEqual(25);
    expect(DISCOVERY_POOL.filter(i => i.assetClass === 'commodity').length).toBeGreaterThanOrEqual(10);

    // Batch rotation covers different equities across cycles
    const batch0 = selectScanBatch({ cycleIndex: 0, macroRegime: 'expansion' }).map(i => i.symbol);
    const batch1 = selectScanBatch({ cycleIndex: 2, macroRegime: 'expansion' }).map(i => i.symbol);
    expect(batch0).toContain('GC=F');
    expect(batch0).toContain('CL=F');
    expect(batch0).toContain('SLV.US');
    expect(batch1.some(sym => !batch0.includes(sym))).toBe(true);

    // Standalone scanner discovers and ranks both US equities and commodities
    const scanChartMap: Record<string, Candlestick[]> = {
      'commodity:GC=F': uptrendBars(2300, 140, 2),
      'commodity:CL=F': swingBuyBars(),
      'us:SLV.US': uptrendBars(25, 140, 0.15),
      'us:NVDA.US': uptrendBars(100, 140, 0.8),
      'us:AVGO.US': uptrendBars(150, 140, 0.9),
      'us:SGOV.US': uptrendBars(100, 140, 0.01),
    };

    const scanRes = await scanOpportunities({
      cycleIndex: 0,
      macroRegime: 'expansion',
      includeNewsCatalysts: false,
      fetchCandlesticks: async (symbol, market) => scanChartMap[`${market}:${symbol}`] ?? [],
    });

    const assetClassesFound = new Set(scanRes.candidates.map(c => c.assetClass));
    expect(assetClassesFound.has('us_equity')).toBe(true);
    expect(assetClassesFound.has('commodity')).toBe(true);
    expect(scanRes.candidates.map(c => c.symbol)).toEqual(
      expect.arrayContaining(['GC=F', 'CL=F', 'SLV.US', 'NVDA.US']),
    );

    // DualSleevePaperEngine autonomously trades discovered US equities + commodities (e.g. SLV.US, CL=F)
    const trader = new PaperTrader(new InMemoryPaperAccountStore());
    const stateStore = new InMemoryDualSleeveStateStore();
    const engine = new DualSleevePaperEngine({
      trader,
      stateStore,
      fetchMacroOverview: async () => makeMacroOverview(72, 'pos', '宏观扩张'),
      fetchCandlesticks: async (symbol, market) => scanChartMap[`${market}:${symbol}`] ?? [],
      fetchQuote: async () => null,
    });

    const status = await engine.runCycle('user-discovery');
    expect(status.discoveredCandidates.length).toBeGreaterThanOrEqual(5);
    expect(status.discoveredCandidates.some(c => c.assetClass === 'commodity')).toBe(true);
    expect(status.discoveredCandidates.some(c => c.assetClass === 'us_equity')).toBe(true);

    const allHeldSymbols = [
      ...status.sleeves.long_term.positions.map(p => p.symbol),
      ...status.sleeves.short_term.positions.map(p => p.symbol),
    ];
    // Autonomous engine opened commodity trend SLV.US + commodity swing CL=F + US equity AVGO.US/NVDA.US
    expect(allHeldSymbols).toEqual(expect.arrayContaining(['SLV.US', 'CL=F', 'NVDA.US', 'AVGO.US']));
    expect(status.discoveredCandidates.some(c => c.symbol === 'SLV.US' && c.held)).toBe(true);
  });

  it('preserves PR #5 whipsaw protection: same-day close-only SL and 24h cross-bar cooldown across restart', async () => {
    const accountStore = new InMemoryPaperAccountStore();
    const stateStore = new InMemoryDualSleeveStateStore();
    const trader = new PaperTrader(accountStore);
    let currentTime = new Date('2026-04-01T15:00:00.000Z');

    const buyBars = swingBuyBars();
    const entryClose = buyBars.at(-1)!.close;
    const entryTs = buyBars.at(-1)!.timestamp;

    let barMode: 'same_day_wick' | 'next_day_stop' | 'cooldown_reentry' = 'same_day_wick';
    const fetchCandlesticks = async (symbol: string, market: string) => {
      if (`${market}:${symbol}` !== 'us:TSLA.US') return [];
      if (barMode === 'same_day_wick') {
        // Same bar timestamp as entry, intraday low is -8% below entry, but close is still above SL
        return [
          ...buyBars.slice(0, -1),
          { ...buyBars.at(-1)!, low: entryClose * 0.92, close: entryClose },
        ];
      }
      if (barMode === 'next_day_stop') {
        // Next daily bar drops -6% -> triggers 3.5% SL
        return [
          ...buyBars,
          {
            timestamp: entryTs + 86400,
            open: entryClose * 0.99,
            high: entryClose,
            low: entryClose * 0.93,
            close: entryClose * 0.94,
            volume: 1_000_000,
          },
        ];
      }
      // Cooldown re-entry attempt: strong buy signal on a newer bar, but still within 24h cooldown
      return buyBars.map(b => ({ ...b, timestamp: b.timestamp + 2 * 86400 }));
    };

    const engine = new DualSleevePaperEngine({
      trader,
      stateStore,
      fetchMacroOverview: async () => makeMacroOverview(60, 'warn'),
      fetchCandlesticks,
      fetchQuote: async () => null,
      now: () => currentTime,
    });

    // Cycle 1: enters TSLA.US on swingBuyBars
    const afterEntry = await engine.runCycle('user-whipsaw', { scope: 'short_term' });
    expect(afterEntry.sleeves.short_term.positions.some(p => p.symbol === 'TSLA.US')).toBe(true);

    // Cycle 2 (same day, pre-entry low wick -8%): MUST NOT whipsaw-stop!
    const afterSameDay = await engine.runCycle('user-whipsaw', { scope: 'short_term' });
    expect(afterSameDay.sleeves.short_term.positions.some(p => p.symbol === 'TSLA.US')).toBe(true);

    // Cycle 3 (next day drop -6%): triggers stop_loss and sets 24h cooldown
    barMode = 'next_day_stop';
    currentTime = new Date('2026-04-02T15:00:00.000Z');
    const afterStop = await engine.runCycle('user-whipsaw', { scope: 'short_term' });
    expect(afterStop.sleeves.short_term.positions.some(p => p.symbol === 'TSLA.US')).toBe(false);
    expect(afterStop.tradeHistory.some(t => t.symbol === 'TSLA.US' && t.reason === 'stop_loss')).toBe(true);

    // Simulate server restart 2 hours later (still within 24h cooldown) with persisted stateStore
    barMode = 'cooldown_reentry';
    currentTime = new Date('2026-04-02T17:00:00.000Z');
    const restartedEngine = new DualSleevePaperEngine({
      trader,
      stateStore,
      fetchMacroOverview: async () => makeMacroOverview(60, 'warn'),
      fetchCandlesticks,
      fetchQuote: async () => null,
      now: () => currentTime,
    });

    const duringCooldown = await restartedEngine.runCycle('user-whipsaw', { scope: 'short_term' });
    expect(duringCooldown.sleeves.short_term.positions.some(p => p.symbol === 'TSLA.US')).toBe(false);
  });

  it('prevents same-bar and 24h re-entry after long-term stop-loss on both core and defensive positions', async () => {
    const trader = new PaperTrader(new InMemoryPaperAccountStore());
    let nowMs = 1_700_000_000_000;
    const baseUptrend = uptrendBars(100, 140, 0.5);
    const lastBar = baseUptrend.at(-1)!;
    let barOffsetDays = 0;

    // Neutral macro regime so GC=F does not require trend confirmation (`requireTrend: false`)
    // and AAPL.US remains trend-confirmed (`close > ema120`) even after an 8% stop-loss drop.
    let stopTriggered = false;
    const engine = new DualSleevePaperEngine({
      trader,
      now: () => new Date(nowMs),
      fetchMacroOverview: async () => makeMacroOverview(52, 'warn', '宏观中性'),
      fetchCandlesticks: async (symbol, market) => {
        if ((market === 'us' && symbol === 'AAPL.US') || (market === 'commodity' && symbol === 'GC=F')) {
          if (!stopTriggered) return baseUptrend;
          const dropPrice = Number((lastBar.close * 0.90).toFixed(2));
          return [
            ...baseUptrend.slice(0, -1),
            {
              ...lastBar,
              timestamp: lastBar.timestamp + barOffsetDays * 86400,
              open: lastBar.close,
              high: lastBar.close,
              low: dropPrice,
              close: Number((lastBar.close * 0.95).toFixed(2)),
            },
          ];
        }
        if (market === 'us' && symbol === 'SGOV.US') {
          return makeBars(Array.from({ length: 140 }, () => 100));
        }
        return downtrendBars(100);
      },
      fetchQuote: async () => null,
    });

    // Cycle 1: long-term opens AAPL.US and GC=F
    const opened = await engine.runCycle('user-lt-cd', { scope: 'long_term' });
    expect(opened.sleeves.long_term.positions.map(p => p.symbol)).toEqual(
      expect.arrayContaining(['AAPL.US', 'GC=F']),
    );

    // Advance 1 day to next bar so intrabar low triggers 8% stop-loss; verify no same-bar re-entry
    nowMs += 25 * 3600_000;
    barOffsetDays = 1;
    stopTriggered = true;
    const afterStop = await engine.runCycle('user-lt-cd', { scope: 'long_term' });

    const ltSymbolsAfterStop = afterStop.sleeves.long_term.positions.map(p => p.symbol);
    expect(ltSymbolsAfterStop).not.toContain('AAPL.US');
    expect(ltSymbolsAfterStop).not.toContain('GC=F');
    expect(afterStop.sleeves.long_term.trades.filter(t => t.symbol === 'AAPL.US' && t.side === 'sell')[0]?.reason).toBe('stop_loss');
    expect(afterStop.sleeves.long_term.trades.filter(t => t.symbol === 'GC=F' && t.side === 'sell')[0]?.reason).toBe('stop_loss');

    // Another run 1 hour later on the same bar must still remain in cooldown
    nowMs += 3600_000;
    const stillCooling = await engine.runCycle('user-lt-cd', { scope: 'long_term' });
    expect(stillCooling.sleeves.long_term.positions.map(p => p.symbol)).not.toContain('AAPL.US');
    expect(stillCooling.sleeves.long_term.positions.map(p => p.symbol)).not.toContain('GC=F');

    // After 24h cooldown expires on a newer bar, trend-confirmed AAPL.US and GC=F may re-enter
    nowMs += 24 * 3600_000;
    barOffsetDays = 2;
    const afterCooldown = await engine.runCycle('user-lt-cd', { scope: 'long_term' });
    expect(afterCooldown.sleeves.long_term.positions.map(p => p.symbol)).toEqual(
      expect.arrayContaining(['AAPL.US', 'GC=F']),
    );
  });

  it('queues and runs overlapping long_term cycle instead of dropping it when short_term is in-flight', async () => {
    const trader = new PaperTrader(new InMemoryPaperAccountStore());
    let releaseMacro!: () => void;
    let markMacroEntered!: () => void;
    const macroEntered = new Promise<void>(resolve => { markMacroEntered = resolve; });
    let macroCalls = 0;

    const engine = new DualSleevePaperEngine({
      trader,
      fetchMacroOverview: async () => {
        macroCalls += 1;
        if (macroCalls === 1) {
          markMacroEntered();
          await new Promise<void>(resolve => { releaseMacro = resolve; });
        }
        return makeMacroOverview(72, 'pos', '宏观扩张');
      },
      fetchCandlesticks: async (symbol, market) => {
        if (symbol === 'TSLA.US' && market === 'us') return swingBuyBars();
        if (symbol === 'SPY.US' && market === 'us') return uptrendBars(500);
        if (symbol === 'SGOV.US' && market === 'us') return uptrendBars(100, 140, 0.01);
        return [];
      },
      fetchQuote: async () => null,
    });

    const shortPromise = engine.runCycle('user-overlap', { scope: 'short_term' });
    // Let short_term enter fetchMacroOverview and set inFlight
    await macroEntered;

    // Overlapping duplicate short_term should coalesce into the active run;
    // overlapping long_term must NOT be dropped and must execute immediately afterward.
    const dupShortPromise = engine.runCycle('user-overlap', { scope: 'short_term' });
    const longPromise = engine.runCycle('user-overlap', { scope: 'long_term' });

    releaseMacro();

    const [shortRes, dupShortRes, longRes] = await Promise.all([shortPromise, dupShortPromise, longPromise]);
    expect(macroCalls).toBe(2);
    expect(longRes.runCount).toBe(2);
    expect(shortRes.runCount).toBe(2);
    expect(dupShortRes.runCount).toBe(2);
    expect(longRes.sleeves.short_term.positions.some(p => p.symbol === 'TSLA.US')).toBe(true);
    expect(longRes.sleeves.long_term.positions.some(p => p.symbol === 'SGOV.US')).toBe(true);
  });

  it('does not starve hourly long_term rebalance when 5m and 60m timers align at 3600s', async () => {
    jest.useFakeTimers();
    try {
      const trader = new PaperTrader(new InMemoryPaperAccountStore());
      const engine = new DualSleevePaperEngine({
        trader,
        fetchMacroOverview: async () => makeMacroOverview(70, 'pos', '宏观扩张'),
        fetchCandlesticks: async (symbol, market) => {
          if (symbol === 'SPY.US' && market === 'us') return uptrendBars(500);
          if (symbol === 'SGOV.US' && market === 'us') return uptrendBars(100, 140, 0.01);
          if (symbol === 'TSLA.US' && market === 'us') return swingBuyBars();
          return [];
        },
        fetchQuote: async () => null,
      });

      await engine.startAuto('user-aligned', {
        shortTermIntervalSeconds: 300,
        longTermIntervalSeconds: 3600,
      });

      // Advance 11 short-term intervals (3300s): only short_term should have run
      await jest.advanceTimersByTimeAsync(3_300_000);
      const beforeHour = await engine.getStatus('user-aligned');
      expect(beforeHour.runCount).toBe(11);
      expect(beforeHour.sleeves.long_term.positions).toHaveLength(0);

      // Advance final 300s to 3600s where both 5m short_term and 60m long_term timers fire together
      await jest.advanceTimersByTimeAsync(300_000);
      const atHour = await engine.getStatus('user-aligned');
      expect(atHour.runCount).toBe(13);
      expect(atHour.sleeves.long_term.positions.some(p => p.symbol === 'SPY.US')).toBe(true);

      await engine.stopAuto('user-aligned');
    } finally {
      jest.useRealTimers();
    }
  });

  it('rejects cross-sleeve sell orders when the requested sleeve holds zero shares', async () => {
    const trader = new PaperTrader(new InMemoryPaperAccountStore());
    const engine = new DualSleevePaperEngine({
      trader,
      fetchQuote: async () => null,
      fetchCandlesticks: async () => [],
      fetchMacroOverview: async () => makeMacroOverview(60, 'warn'),
    });

    await engine.placeSleeveOrder('user-cross-sell', {
      sleeve: 'long_term',
      symbol: 'AAPL.US',
      market: 'us',
      side: 'buy',
      quantity: 20,
      price: 200,
    });

    await expect(
      engine.placeSleeveOrder('user-cross-sell', {
        sleeve: 'short_term',
        symbol: 'AAPL.US',
        market: 'us',
        side: 'sell',
        quantity: 5,
        price: 210,
      }),
    ).rejects.toThrow('Insufficient short_term sleeve position for AAPL.US');

    const status = await engine.getStatus('user-cross-sell');
    expect(status.sleeves.long_term.positions[0]?.quantity).toBe(20);
    expect(status.sleeves.short_term.positions).toHaveLength(0);
  });

  it('isolates sleeve realizedPnl from cross-sleeve blended cost basis on overlapping symbols', async () => {
    const trader = new PaperTrader(new InMemoryPaperAccountStore());
    const engine = new DualSleevePaperEngine({
      trader,
      fetchQuote: async () => null,
      fetchCandlesticks: async () => [],
      fetchMacroOverview: async () => makeMacroOverview(60, 'warn'),
    });

    await engine.placeSleeveOrder('user-pnl-iso', {
      sleeve: 'long_term',
      symbol: 'NVDA.US',
      market: 'us',
      side: 'buy',
      quantity: 100,
      price: 100,
    });
    await engine.placeSleeveOrder('user-pnl-iso', {
      sleeve: 'short_term',
      symbol: 'NVDA.US',
      market: 'us',
      side: 'buy',
      quantity: 50,
      price: 140,
    });

    // Short-term exits flat at 140; without sleeve-isolated cost basis, blended PaperAccount cost (~113.33)
    // would falsely attribute +$1,300+ realized profit to the short-term trade.
    const exitRes = await engine.placeSleeveOrder('user-pnl-iso', {
      sleeve: 'short_term',
      symbol: 'NVDA.US',
      market: 'us',
      side: 'sell',
      quantity: 50,
      price: 140,
    });

    expect(exitRes.trade.realizedPnl).toBeLessThan(0);
    expect(exitRes.trade.realizedPnl).toBeGreaterThan(-25);
    expect(exitRes.status.recentActions[0]?.realizedPnl).toBeLessThan(0);
    expect(exitRes.status.sleeves.long_term.positions[0]?.quantity).toBe(100);
    expect(exitRes.status.sleeves.short_term.positions).toHaveLength(0);
  });

  it('reconciles combined sleeve quantities proportionally after an external partial sell', async () => {
    const trader = new PaperTrader(new InMemoryPaperAccountStore());
    const engine = new DualSleevePaperEngine({
      trader,
      fetchQuote: async () => null,
      fetchCandlesticks: async () => [],
      fetchMacroOverview: async () => makeMacroOverview(60, 'warn'),
    });

    await engine.placeSleeveOrder('user-partial-ext', {
      sleeve: 'long_term',
      symbol: 'NVDA.US',
      market: 'us',
      side: 'buy',
      quantity: 100,
      price: 100,
    });
    await engine.placeSleeveOrder('user-partial-ext', {
      sleeve: 'short_term',
      symbol: 'NVDA.US',
      market: 'us',
      side: 'buy',
      quantity: 50,
      price: 120,
    });

    // Simulate external manual sell reducing total NVDA.US from 150 to 75 shares.
    await trader.placeOrder('user-partial-ext', {
      symbol: 'NVDA.US',
      market: 'us',
      side: 'sell',
      quantity: 75,
      price: 125,
      timestamp: 1700001000,
    }, 'manual');

    const reconciled = await engine.getStatus('user-partial-ext');
    const ltQty = reconciled.sleeves.long_term.positions[0]?.quantity ?? 0;
    const stQty = reconciled.sleeves.short_term.positions[0]?.quantity ?? 0;
    expect(ltQty).toBeCloseTo(50, 6);
    expect(stQty).toBeCloseTo(25, 6);
    expect(ltQty + stQty).toBeCloseTo(75, 6);

    // Both sleeves can now close cleanly without hitting Insufficient paper position.
    await expect(
      engine.placeSleeveOrder('user-partial-ext', {
        sleeve: 'short_term',
        symbol: 'NVDA.US',
        market: 'us',
        side: 'sell',
        quantity: stQty,
        price: 125,
      }),
    ).resolves.toBeDefined();
    await expect(
      engine.placeSleeveOrder('user-partial-ext', {
        sleeve: 'long_term',
        symbol: 'NVDA.US',
        market: 'us',
        side: 'sell',
        quantity: ltQty,
        price: 125,
      }),
    ).resolves.toBeDefined();
  });

  it('prevents getStatus from mis-attributing or double-counting an in-flight short_term buy on AMZN.US', async () => {
    const accountStore = new InMemoryPaperAccountStore();
    const trader = new PaperTrader(accountStore);
    let releaseSummaryAfterBuy!: () => void;
    let markBuyCommitted!: () => void;
    const buyCommitted = new Promise<void>(resolve => { markBuyCommitted = resolve; });

    const origPlaceOrder = trader.placeOrder.bind(trader);
    jest.spyOn(trader, 'placeOrder').mockImplementation(async (uid, input, reason) => {
      const trade = await origPlaceOrder(uid, input, reason);
      if (input.symbol === 'AMZN.US' && input.side === 'buy') {
        markBuyCommitted();
        await new Promise<void>(resolve => { releaseSummaryAfterBuy = resolve; });
      }
      return trade;
    });

    const engine = new DualSleevePaperEngine({
      trader,
      fetchMacroOverview: async () => makeMacroOverview(60, 'warn'),
      fetchCandlesticks: async (symbol, market) => {
        if (market === 'us' && symbol === 'AMZN.US') return swingBuyBars();
        return [];
      },
      fetchQuote: async () => null,
    });

    const cyclePromise = engine.runCycle('user-race-buy', { scope: 'short_term' });
    await buyCommitted;

    // Concurrent getStatus while PaperAccount already has AMZN.US but recordFill has not yet run
    const statusPromise = engine.getStatus('user-race-buy');
    releaseSummaryAfterBuy();

    const [cycleStatus, concurrentStatus] = await Promise.all([cyclePromise, statusPromise]);
    for (const status of [cycleStatus, concurrentStatus]) {
      expect(status.sleeves.long_term.positions.some(p => p.symbol === 'AMZN.US')).toBe(false);
      const stAmzn = status.sleeves.short_term.positions.find(p => p.symbol === 'AMZN.US');
      expect(stAmzn).toBeDefined();
      expect(stAmzn?.lastSignalReason).not.toBe('从持久化模拟账户自动恢复持仓');
      const acctAmzn = status.accountSummary.positions.find(p => p.symbol === 'AMZN.US');
      expect(stAmzn?.quantity).toBeCloseTo(acctAmzn?.quantity ?? -1, 6);
    }
  });

  it('prevents getStatus from dropping an in-flight sell before recordFill sets realizedPnl and cooldown', async () => {
    const trader = new PaperTrader(new InMemoryPaperAccountStore());
    let currentTime = new Date('2026-04-01T15:00:00.000Z');
    const buyBars = swingBuyBars();
    const entryClose = buyBars.at(-1)!.close;
    const entryTs = buyBars.at(-1)!.timestamp;

    let releaseSell!: () => void;
    let markSellCommitted!: () => void;
    const sellCommitted = new Promise<void>(resolve => { markSellCommitted = resolve; });
    let barMode: 'entry' | 'stop' | 'reentry' = 'entry';

    const origPlaceOrder = trader.placeOrder.bind(trader);
    jest.spyOn(trader, 'placeOrder').mockImplementation(async (uid, input, reason) => {
      const trade = await origPlaceOrder(uid, input, reason);
      if (input.symbol === 'TSLA.US' && input.side === 'sell') {
        markSellCommitted();
        await new Promise<void>(resolve => { releaseSell = resolve; });
      }
      return trade;
    });

    const engine = new DualSleevePaperEngine({
      trader,
      fetchMacroOverview: async () => makeMacroOverview(60, 'warn'),
      fetchCandlesticks: async (symbol, market) => {
        if (`${market}:${symbol}` !== 'us:TSLA.US') return [];
        if (barMode === 'entry') return buyBars;
        if (barMode === 'stop') {
          return [
            ...buyBars,
            {
              timestamp: entryTs + 86400,
              open: entryClose * 0.99,
              high: entryClose,
              low: entryClose * 0.93,
              close: entryClose * 0.94,
              volume: 1_000_000,
            },
          ];
        }
        return buyBars.map(b => ({ ...b, timestamp: b.timestamp + 2 * 86400 }));
      },
      fetchQuote: async () => null,
      now: () => currentTime,
    });

    await engine.runCycle('user-race-sell', { scope: 'short_term' });

    barMode = 'stop';
    currentTime = new Date('2026-04-02T15:00:00.000Z');
    const stopPromise = engine.runCycle('user-race-sell', { scope: 'short_term' });
    await sellCommitted;

    const statusPromise = engine.getStatus('user-race-sell');
    releaseSell();
    const [afterStop] = await Promise.all([stopPromise, statusPromise]);

    const sellTrade = afterStop.sleeves.short_term.trades.find(t => t.symbol === 'TSLA.US' && t.side === 'sell');
    expect(sellTrade?.reason).toBe('stop_loss');
    expect(sellTrade?.realizedPnl).toBeLessThan(0);

    // Cooldown must still block re-entry 2 hours later
    barMode = 'reentry';
    currentTime = new Date('2026-04-02T17:00:00.000Z');
    const duringCooldown = await engine.runCycle('user-race-sell', { scope: 'short_term' });
    expect(duringCooldown.sleeves.short_term.positions.some(p => p.symbol === 'TSLA.US')).toBe(false);
  });

  it('serializes concurrent placeSleeveOrder and runCycle without losing manual orders or cash consistency', async () => {
    const trader = new PaperTrader(new InMemoryPaperAccountStore());
    let releaseQuote!: () => void;
    let markQuoteEntered!: () => void;
    const quoteEntered = new Promise<void>(resolve => { markQuoteEntered = resolve; });

    const engine = new DualSleevePaperEngine({
      trader,
      fetchMacroOverview: async () => makeMacroOverview(70, 'pos', '宏观扩张'),
      fetchCandlesticks: async (symbol, market) => {
        if (market === 'us' && symbol === 'SPY.US') return uptrendBars(500);
        if (market === 'us' && symbol === 'SGOV.US') return uptrendBars(100, 140, 0.01);
        return [];
      },
      fetchQuote: async (symbol, market) => {
        markQuoteEntered();
        await new Promise<void>(resolve => { releaseQuote = resolve; });
        return { symbol, market, price: 200, timestamp: 1700000000, open: 199, high: 201, low: 198, volume: 1000 };
      },
    });

    const manualOrderPromise = engine.placeSleeveOrder('user-manual-cycle-race', {
      sleeve: 'short_term',
      symbol: 'TSLA.US',
      market: 'us',
      side: 'buy',
      quantity: 20,
    });
    await quoteEntered;

    // runCycle starts while manualOrderPromise is awaiting fetchQuote
    const cyclePromise = engine.runCycle('user-manual-cycle-race', { scope: 'long_term' });
    releaseQuote();

    const [manualRes, cycleRes] = await Promise.all([manualOrderPromise, cyclePromise]);
    expect(manualRes.trade.symbol).toBe('TSLA.US');
    expect(cycleRes.runCount).toBe(1);
    expect(cycleRes.sleeves.short_term.positions.some(p => p.symbol === 'TSLA.US' && p.quantity === 20)).toBe(true);
    expect(cycleRes.sleeves.long_term.positions.some(p => p.symbol === 'SPY.US')).toBe(true);
    expect(cycleRes.warnings.some(w => w.includes('跳过'))).toBe(false);
    expect(cycleRes.tradeHistory).toHaveLength(3); // TSLA.US + SGOV.US + SPY.US
  });

  it('reconstructs overlapping multi-sleeve holdings and closed-trade attribution from recentActions after restart', async () => {
    const accountStore = new InMemoryPaperAccountStore();
    const stateStore = new InMemoryDualSleeveStateStore();
    const trader = new PaperTrader(accountStore);
    let nowMs = new Date('2026-12-16T15:00:00.000Z').getTime();

    const engine = new DualSleevePaperEngine({
      trader,
      stateStore,
      now: () => new Date(nowMs),
      fetchQuote: async () => null,
      fetchCandlesticks: async () => [],
      fetchMacroOverview: async () => makeMacroOverview(60, 'warn'),
    });

    // Long-term buys AMZN.US (60 shares @ 250)
    await engine.placeSleeveOrder('user-overlap-restart', {
      sleeve: 'long_term',
      symbol: 'AMZN.US',
      market: 'us',
      side: 'buy',
      quantity: 60,
      price: 250,
    });
    // Short-term buys and exits NVDA.US (in DEFAULT_LONG_TERM_SYMBOLS), then buys AMZN.US (40 shares @ 260, overwriting PaperAccount SL to 3.5%)
    await engine.placeSleeveOrder('user-overlap-restart', {
      sleeve: 'short_term',
      symbol: 'NVDA.US',
      market: 'us',
      side: 'buy',
      quantity: 50,
      price: 120,
    });
    nowMs += 3600_000;
    await engine.placeSleeveOrder('user-overlap-restart', {
      sleeve: 'short_term',
      symbol: 'NVDA.US',
      market: 'us',
      side: 'sell',
      quantity: 50,
      price: 130,
    });
    await engine.placeSleeveOrder('user-overlap-restart', {
      sleeve: 'short_term',
      symbol: 'AMZN.US',
      market: 'us',
      side: 'buy',
      quantity: 40,
      price: 260,
    });

    // Simulate a legacy/corrupted persisted state where holdings collapsed onto short_term,
    // trades were misattributed by single-sleeve inference, and cooldowns used legacy shortTerm: prefix.
    const saved = (await stateStore.load('user-overlap-restart'))!;
    const corruptedState = {
      ...saved,
      holdings: {
        long_term: [],
        short_term: [
          {
            sleeve: 'short_term' as const,
            symbol: 'AMZN.US',
            market: 'us' as const,
            quantity: 100,
            averageCost: 254,
            costBasis: 25412.7,
            markPrice: 260,
            stopLossPct: 3.5,
            takeProfitPct: 7.5,
            openedAt: '2026-12-16T16:00:00.000Z',
            lastSignalReason: '从持久化模拟账户自动恢复持仓',
          },
        ],
      },
      trades: {
        long_term: saved.trades.short_term
          .filter(t => t.symbol === 'NVDA.US')
          .map(t => ({
            ...t,
            sleeve: 'long_term' as const,
            signalReason: '手动模拟下单 (长线核心仓)',
          })),
        short_term: [
          ...saved.trades.long_term.map(t => ({
            ...t,
            sleeve: 'short_term' as const,
            signalReason: '手动模拟下单 (短线波段仓)',
          })),
          ...saved.trades.short_term.filter(t => t.symbol === 'AMZN.US'),
        ],
      },
      cooldownUntil: { 'shortTerm:us:NVDA.US': nowMs + 86_400_000 },
      lastExitBarTimestamp: { 'shortTerm:us:NVDA.US': Math.floor(nowMs / 1000) },
    };
    await stateStore.save('user-overlap-restart', corruptedState);

    const restarted = new DualSleevePaperEngine({
      trader,
      stateStore,
      now: () => new Date(nowMs + 1000),
      fetchQuote: async () => null,
      fetchCandlesticks: async () => [],
      fetchMacroOverview: async () => makeMacroOverview(60, 'warn'),
    });

    const status = await restarted.getStatus('user-overlap-restart');
    const ltAmzn = status.sleeves.long_term.positions.find(p => p.symbol === 'AMZN.US');
    const stAmzn = status.sleeves.short_term.positions.find(p => p.symbol === 'AMZN.US');

    expect(ltAmzn?.quantity).toBeCloseTo(60, 6);
    expect(ltAmzn?.stopLossPct).toBe(LONG_TERM_RISK_BANDS.stopLossPct);
    expect(ltAmzn?.takeProfitPct).toBe(LONG_TERM_RISK_BANDS.takeProfitPct);
    expect(stAmzn?.quantity).toBeCloseTo(40, 6);
    expect(stAmzn?.stopLossPct).toBe(SHORT_TERM_RISK_BANDS.stopLossPct);
    expect(stAmzn?.takeProfitPct).toBe(SHORT_TERM_RISK_BANDS.takeProfitPct);

    // Closed NVDA.US trades must stay in short_term, and AMZN.US buy id=1 must be restored to long_term
    expect(status.sleeves.long_term.trades.map(t => t.symbol)).toEqual(['AMZN.US']);
    expect(status.sleeves.short_term.trades.filter(t => t.symbol === 'NVDA.US')).toHaveLength(2);
    expect(status.sleeves.short_term.trades.filter(t => t.symbol === 'AMZN.US')).toHaveLength(1);

    // Persisted state should now hold normalized cooldown keys & repaired split
    const repaired = (await stateStore.load('user-overlap-restart'))!;
    expect(repaired.cooldownUntil['short_term:us:NVDA.US']).toBe(nowMs + 86_400_000);
    expect(repaired.cooldownUntil['shortTerm:us:NVDA.US']).toBeUndefined();
    expect(repaired.lastExitBarTimestamp['short_term:us:NVDA.US']).toBe(Math.floor(nowMs / 1000));
  });

  it('coalesces concurrent cold-start hydrateUserState / getStatus calls to a single stateStore load', async () => {
    const trader = new PaperTrader(new InMemoryPaperAccountStore());
    const stateStore = new InMemoryDualSleeveStateStore();
    const loadSpy = jest.spyOn(stateStore, 'load');

    const engine = new DualSleevePaperEngine({
      trader,
      stateStore,
      fetchMacroOverview: async () => makeMacroOverview(60, 'warn'),
      fetchCandlesticks: async () => [],
      fetchQuote: async () => null,
    });

    await Promise.all([
      engine.getStatus('user-cold-concurrent'),
      engine.getStatus('user-cold-concurrent'),
      engine.getStatus('user-cold-concurrent'),
    ]);

    expect(loadSpy).toHaveBeenCalledTimes(1);
  });

  it('never triggers stop-loss or exit signals on a stale bar older than openedBarTimestamp', async () => {
    const trader = new PaperTrader(new InMemoryPaperAccountStore());
    const t0 = 1797431400; // Dec 16
    const t1 = 1797517800; // Dec 17
    const staleBars: Candlestick[] = [];
    for (let i = 0; i < 130; i += 1) {
      const ts = t0 - (129 - i) * 86400;
      const close = i === 129 ? 182.96 : 195;
      staleBars.push({ timestamp: ts, open: close, high: close + 1, low: close - 1, close, volume: 1000 });
    }
    const freshBars: Candlestick[] = [
      ...staleBars.slice(0, -1),
      { timestamp: t0, open: 180, high: 184, low: 178, close: 182.96, volume: 1000 },
      { timestamp: t1, open: 186.9, high: 195.94, low: 186.75, close: 191.33, volume: 1000 },
    ];

    let returnStale = false;
    const engine = new DualSleevePaperEngine({
      trader,
      fetchQuote: async () => null,
      fetchCandlesticks: async symbol => {
        if (symbol === 'PLTR.US') return returnStale ? staleBars : freshBars;
        return [];
      },
      fetchMacroOverview: async () => makeMacroOverview(60, 'warn'),
      includeNewsCatalysts: false,
      now: () => new Date(t1 * 1000),
    });

    await trader.placeOrder('user-stale-bar', {
      symbol: 'PLTR.US',
      market: 'us',
      side: 'buy',
      quantity: 50,
      price: 191.33,
      stopLossPct: 3.5,
      takeProfitPct: 7.5,
      timestamp: t1,
    }, 'signal');

    // Hydrate position on fresh bar t1, then simulate upstream dropping t1 and returning stale bar t0 (182.96 <= 191.33 * 0.965)
    const before = await engine.getStatus('user-stale-bar');
    expect(before.sleeves.short_term.positions).toHaveLength(1);
    expect(before.sleeves.short_term.positions[0]?.quantity).toBe(50);

    returnStale = true;
    const after = await engine.runCycle('user-stale-bar', { scope: 'short_term' });
    expect(after.sleeves.short_term.positions).toHaveLength(1);
    expect(after.sleeves.short_term.positions[0]?.quantity).toBe(50);
    expect(after.sleeves.short_term.trades.filter(t => t.side === 'sell')).toHaveLength(0);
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

  it('computes portfolio allocation weights, US equity P&L degree, and realized P&L% on trade history', async () => {
    const memoryTrader = new PaperTrader(new InMemoryPaperAccountStore());
    await memoryTrader.reset('alloc-user', { initialCapital: 100000, commissionBps: 0, slippageBps: 0 });
    const engine = new DualSleevePaperEngine({
      trader: memoryTrader,
      fetchMacroOverview: async () => makeMacroOverview(65, 'pos', '宏观扩张'),
      fetchCandlesticks: async () => uptrendBars(100),
      fetchQuote: async (symbol, market) => ({
        symbol, market, price: 100, timestamp: 1700000000, open: 100, high: 100, low: 100, volume: 1000,
      }),
    });

    // Buy $20,000 AAPL.US (long_term), $10,000 NVDA.US (short_term), $10,000 GC=F (long_term)
    await engine.placeSleeveOrder('alloc-user', {
      sleeve: 'long_term', symbol: 'AAPL.US', market: 'us', side: 'buy', quantity: 200, price: 100,
    });
    await engine.placeSleeveOrder('alloc-user', {
      sleeve: 'short_term', symbol: 'NVDA.US', market: 'us', side: 'buy', quantity: 100, price: 100,
    });
    await engine.placeSleeveOrder('alloc-user', {
      sleeve: 'long_term', symbol: 'GC=F', market: 'commodity', side: 'buy', quantity: 5, price: 2000,
    });

    // Mark AAPL.US up +10% (to 110), NVDA.US down -5% (to 95), GC=F flat (2000)
    // Total US cost = 30,000; US market value = 22,000 + 9,500 = 31,500 -> US PnL = +1,500 (+5.0%)
    // Total equity = 60,000 cash + 22,000 + 9,500 + 10,000 = 101,500
    await memoryTrader.markToMarket('alloc-user', [
      { symbol: 'AAPL.US', market: 'us', price: 110 },
      { symbol: 'NVDA.US', market: 'us', price: 95 },
      { symbol: 'GC=F', market: 'commodity', price: 2000 },
    ]);

    const status = await engine.getStatus('alloc-user');
    expect(status.portfolioAllocation.totalEquity).toBeCloseTo(101500, 2);
    expect(status.portfolioAllocation.totalPositionValue).toBeCloseTo(41500, 2);
    expect(status.portfolioAllocation.totalPositionPct).toBeCloseTo((41500 / 101500) * 100, 1);
    expect(status.portfolioAllocation.cashPct).toBeCloseTo((60000 / 101500) * 100, 1);
    expect(status.portfolioAllocation.usEquitySummary).toMatchObject({
      positionCount: 2,
      marketValue: 31500,
      costBasis: 30000,
      unrealizedPnl: 1500,
      unrealizedPnlPct: 5,
    });
    expect(status.portfolioAllocation.usEquitySummary.weightPct).toBeCloseTo((31500 / 101500) * 100, 1);

    const aaplPos = status.sleeves.long_term.positions.find(p => p.symbol === 'AAPL.US');
    expect(aaplPos).toBeDefined();
    expect(aaplPos!.weightPct).toBeCloseTo((22000 / 101500) * 100, 1);
    expect(aaplPos!.unrealizedPnlPct).toBeCloseTo(10, 2);
    expect(status.sleeves.long_term.portfolioWeightPct).toBeCloseTo((32000 / 101500) * 100, 1);
    expect(status.sleeves.short_term.portfolioWeightPct).toBeCloseTo((9500 / 101500) * 100, 1);

    // Sell half of AAPL.US at $115 -> costBasis $10,000, proceeds $11,500 -> realizedPnl +$1,500 (+15.0%)
    const sellRes = await engine.placeSleeveOrder('alloc-user', {
      sleeve: 'long_term', symbol: 'AAPL.US', market: 'us', side: 'sell', quantity: 100, price: 115,
    });
    expect(sellRes.trade.realizedPnl).toBeCloseTo(1500, 2);
    expect(sellRes.trade.realizedPnlPct).toBeCloseTo(15, 2);
    expect(sellRes.status.tradeHistory[0].realizedPnlPct).toBeCloseTo(15, 2);
    expect(sellRes.status.historySummary.totalRealizedPnlPct).toBeCloseTo(15, 2);
    expect(sellRes.status.recentActions[0].realizedPnlPct).toBeCloseTo(15, 2);

    engine.stopAll();
  });

  it('persists auto-paper config across shutdown/restart and clears it on explicit stopAuto', async () => {
    const stateStore = new InMemoryDualSleeveStateStore();
    const accountStore = new InMemoryPaperAccountStore();
    const depsFor = () => ({
      trader: new PaperTrader(accountStore),
      stateStore,
      fetchMacroOverview: async () => makeMacroOverview(65, 'pos', '宏观扩张'),
      fetchCandlesticks: async () => uptrendBars(100),
      fetchQuote: async (symbol: string, market: ChartMarket) => ({
        symbol, market, price: 100, timestamp: 1700000000, open: 100, high: 100, low: 100, volume: 1000,
      }),
    });

    const engine1 = new DualSleevePaperEngine(depsFor());
    const started = await engine1.startAuto('auto-restart-user', {
      shortTermIntervalSeconds: 180,
      longTermIntervalSeconds: 1800,
    });
    expect(started).toMatchObject({
      running: true,
      intervalSeconds: 180,
      shortTermIntervalSeconds: 180,
      longTermIntervalSeconds: 1800,
    });
    expect((await stateStore.load('auto-restart-user'))?.auto).toEqual({
      running: true,
      shortTermIntervalSeconds: 180,
      longTermIntervalSeconds: 1800,
    });

    // Server shutdown stops in-memory timers without erasing the user's persisted auto intent.
    await engine1.drainAll();
    expect((await engine1.getStatus('auto-restart-user')).running).toBe(false);
    expect((await stateStore.load('auto-restart-user'))?.auto?.running).toBe(true);

    // A fresh engine instance restores active auto-paper scheduling after restart.
    const engine2 = new DualSleevePaperEngine(depsFor());
    const beforeRestore = await engine2.getStatus('auto-restart-user');
    expect(beforeRestore.running).toBe(false);
    expect(beforeRestore.shortTermIntervalSeconds).toBe(180);
    expect(beforeRestore.longTermIntervalSeconds).toBe(1800);

    const restoredUsers = await engine2.restoreAutoUsers();
    expect(restoredUsers).toEqual(['auto-restart-user']);
    const afterRestore = await engine2.getStatus('auto-restart-user');
    expect(afterRestore).toMatchObject({
      running: true,
      intervalSeconds: 180,
      shortTermIntervalSeconds: 180,
      longTermIntervalSeconds: 1800,
    });
    expect(afterRestore.nextShortTermRunAt).not.toBeNull();
    expect(afterRestore.nextLongTermRunAt).not.toBeNull();

    // Explicit stopAuto persists running=false so future restarts do not re-enable it.
    const stopped = await engine2.stopAuto('auto-restart-user');
    expect(stopped.running).toBe(false);
    expect((await stateStore.load('auto-restart-user'))?.auto?.running).toBe(false);

    const engine3 = new DualSleevePaperEngine(depsFor());
    expect(await engine3.restoreAutoUsers()).toEqual([]);
    expect((await engine3.getStatus('auto-restart-user')).running).toBe(false);
  });

  it('drainAll stops timers and waits for any in-flight cycle to finish', async () => {
    let releaseMacro!: () => void;
    const macroGate = new Promise<void>(resolve => {
      releaseMacro = resolve;
    });
    const engine = new DualSleevePaperEngine({
      trader: new PaperTrader(new InMemoryPaperAccountStore()),
      stateStore: new InMemoryDualSleeveStateStore(),
      fetchMacroOverview: async () => {
        await macroGate;
        return makeMacroOverview(65, 'pos', '宏观扩张');
      },
      fetchCandlesticks: async () => uptrendBars(100),
      fetchQuote: async (symbol, market) => ({
        symbol, market, price: 100, timestamp: 1700000000, open: 100, high: 100, low: 100, volume: 1000,
      }),
    });

    await engine.startAuto('drain-user', { shortTermIntervalSeconds: 180, longTermIntervalSeconds: 1800 });
    const cyclePromise = engine.runCycle('drain-user', { scope: 'short_term' });
    await new Promise(resolve => setImmediate(resolve));

    let drained = false;
    const drainPromise = engine.drainAll().then(() => {
      drained = true;
    });
    await new Promise(resolve => setImmediate(resolve));
    expect(drained).toBe(false);
    expect((await engine.getStatus('drain-user')).running).toBe(false);

    releaseMacro();
    await cyclePromise;
    await drainPromise;
    expect(drained).toBe(true);
  });

  it('PostgresDualSleeveStateStore.listAutoEnabledUsers queries active users and normalizes intervals', async () => {
    const postgres = await import('../src/db/postgres');
    const queryMock = jest.mocked(postgres.query);
    const defaultImpl = queryMock.getMockImplementation();
    queryMock
      .mockResolvedValueOnce([]) // CREATE TABLE IF NOT EXISTS
      .mockResolvedValueOnce([
        {
          userId: 'user-valid',
          auto: { running: true, shortTermIntervalSeconds: 180, longTermIntervalSeconds: 1800 },
        },
        {
          userId: 'user-clamp',
          auto: { running: true, shortTermIntervalSeconds: 2, longTermIntervalSeconds: Number.NaN },
        },
        {
          userId: 'user-off',
          auto: { running: false, shortTermIntervalSeconds: 300, longTermIntervalSeconds: 3600 },
        },
      ]);

    try {
      const store = new PostgresDualSleeveStateStore();
      const entries = await store.listAutoEnabledUsers();
      expect(entries).toEqual([
        {
          userId: 'user-valid',
          auto: { running: true, shortTermIntervalSeconds: 180, longTermIntervalSeconds: 1800 },
        },
        {
          userId: 'user-clamp',
          auto: { running: true, shortTermIntervalSeconds: 300, longTermIntervalSeconds: 3600 },
        },
      ]);
      expect(queryMock).toHaveBeenNthCalledWith(
        2,
        expect.stringContaining(`state->'auto'->>'running'`),
      );
    } finally {
      if (defaultImpl) queryMock.mockImplementation(defaultImpl);
    }
  });
});
