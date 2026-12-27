import { mkdtempSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import htReviewProtocol from '../src/scripts/ht-review-protocol.json';
import {
  applyCashSweepOverlay,
  CashSweepLedger,
  reconstructIdleCashFromRun,
} from '../src/services/quant/cash-sweep';
import {
  BALANCED_TEMPLATE,
  buildBalancedPortfolioCurve,
  buildTrackAReport,
  computePortfolioMetrics,
} from '../src/services/quant/balanced-portfolio';
import {
  appendForwardDailyEntry,
  assertRecordOnlySafety,
  loadForwardLedger,
  saveForwardLedger,
  seedForwardLedgerFromAnchor,
  updateDualSourceCheck,
  type ForwardAnchorSource,
  type ForwardDailyEntry,
} from '../src/services/quant/forward-paper-ledger';
import {
  ALLOW_SWITCH_LEGACY_DEPRECATED,
  allowSwitch,
  assertFrozenBaselineNoSwitch,
  withinSeatVolatilityBudget,
} from '../src/services/quant/momentum-replacement';
import { replayMomentum } from '../src/services/quant/weekly-momentum-replay';
import type { MomentumDay, MomentumRules } from '../src/services/quant/weekly-momentum';
import type { Candlestick } from '../src/services/market-data/types';

function makeBar(date: string, price: number, volume = 10000): Candlestick {
  return {
    timestamp: Date.parse(date + 'T14:30:00Z') / 1000,
    open: price,
    high: price * 1.01,
    low: price * 0.99,
    close: price,
    volume,
  };
}

function makeSimpleDays(dates: string[], symbols: string[], priceAt: (sym: string, i: number) => number, yieldPct = 4): MomentumDay[] {
  return dates.map((date, i) => {
    const spy = makeBar(date, 100 + i * 0.1);
    const bars = new Map<string, Candlestick>();
    for (const sym of symbols) {
      bars.set(sym, makeBar(date, priceAt(sym, i)));
    }
    const prevDate = i > 0 ? dates[i - 1] : undefined;
    const cashRate = i > 0
      ? {
          asOf: prevDate ? new Date(Date.parse(prevDate + 'T00:00:00Z') - 86400000).toISOString().slice(0, 10) : date,
          yieldPct,
          days: Math.max(1, Math.round((Date.parse(date) - Date.parse(prevDate!)) / 86400000)),
        }
      : undefined;
    return {
      date,
      spy,
      bars,
      cashRate,
      distributions: new Map(),
      monthEnd: i === 0,
      funds: symbols.includes('IEF.US')
        ? [
            {
              symbol: 'IEF.US',
              close: priceAt('IEF.US', i),
              sma200: priceAt('IEF.US', i) * 0.95,
              six: 0.05,
              year: 0.08,
              volatility: 0.06,
              adv20: 100000,
            },
          ]
        : [],
    };
  });
}

describe('Long-Term Track A', () => {
  test('frozen HG and H1 protocols do not enable releaseFunds or switch rules', () => {
    const hg = htReviewProtocol.variants.find((v) => v.key === 'G')!;
    const h1 = htReviewProtocol.variants.find((v) => v.key === '1')!;
    expect(() => assertFrozenBaselineNoSwitch(hg.patch as Record<string, unknown>, 'HG')).not.toThrow();
    expect(() => assertFrozenBaselineNoSwitch(h1.patch as Record<string, unknown>, 'H1')).not.toThrow();
    expect(() => assertFrozenBaselineNoSwitch({ releaseFunds: true }, 'H1')).toThrow();
    expect(() => assertFrozenBaselineNoSwitch({ marginalRelease: true }, 'HG')).toThrow();
    expect(() => assertFrozenBaselineNoSwitch({ leaderRelease: true }, 'HG')).toThrow();
  });

  test('allowSwitch legacy pass-through is marked deprecated and matches withinSeatVolatilityBudget', () => {
    expect(ALLOW_SWITCH_LEGACY_DEPRECATED).toBe(true);
    expect(allowSwitch(0.05, 0.05, 0.25, 0.15)).toBe(withinSeatVolatilityBudget(0.05, 0.05, 0.25, 0.15));
    expect(allowSwitch(0.05, 0.05, 0.25, 0.15)).toBe(false);
    expect(allowSwitch(0.025, 0.05, 0.25, 0.15)).toBe(true);
    expect(allowSwitch(0.05, 0.05, undefined, 0.15)).toBe(false);
    expect(allowSwitch(0.05, 0.05, NaN, 0.15)).toBe(false);
  });

  test('lowFrictionCashSweep preserves zero signal drift, zero trade drift, and pure 0% cash curve', async () => {
    const dates = [
      '2024-06-03', '2024-06-04', '2024-06-05', '2024-06-06', '2024-06-07',
    ];
    const days = makeSimpleDays(dates, ['AAPL.US', 'IEF.US'], () => 100, 5.0);
    for (const day of days) day.originalEntries = [];
    // Inject one original daily entry on day 0
    days[0].originalEntries = [
      {
        symbol: 'AAPL.US',
        date: dates[0],
        marker: 'test',
        action: 'pending',
        fields: {},
        levels: [],
      },
    ];

    const baseRules: MomentumRules = {
      entry: 'original',
      volume: 'off',
      exitWeeks: 4,
      marketFilter: false,
      stopLossPct: 18,
      positionPct: 10,
      maxHoldings: 10,
      payoutPct: 100,
    };
    const sweptRules: MomentumRules = {
      ...baseRules,
      lowFrictionCashSweep: { spreadBps: 35 },
    };

    const pure = await replayMomentum(days, baseRules, { commissionBps: 5, slippageBps: 5, minimumCommission: 5 });
    const withSweep = await replayMomentum(days, sweptRules, { commissionBps: 5, slippageBps: 5, minimumCommission: 5 });

    // Zero drift in pure equity curve, trades, and signals
    expect(withSweep.equityCurve).toEqual(pure.equityCurve);
    expect(withSweep.trades).toEqual(pure.trades);
    expect(withSweep.signals).toEqual(pure.signals);

    // Swept curve strictly above pure curve when yield > spread
    expect(withSweep.cashSweepCurve).toBeDefined();
    expect(withSweep.cashSweepLedger).toBeDefined();
    expect(withSweep.cashSweepCurve!.length).toBe(pure.equityCurve.length);
    expect(withSweep.cashSweepCurve!.at(-1)!.equity).toBeGreaterThan(pure.equityCurve.at(-1)!.equity);

    // Reject conflicting cash yield flags
    await expect(
      replayMomentum(days, { ...baseRules, cashSpreadBps: 50, lowFrictionCashSweep: { spreadBps: 35 } }),
    ).rejects.toThrow();
  });

  test('cashSweep compounds daily, floors at 0 when Rf < spread, and is monotonic across 0/35/50bp', () => {
    const ledger = new CashSweepLedger(35);
    // Day 1: 4.35% yield - 0.35% spread = 4.00% net for 1 day on $100,000
    const d1 = ledger.step({ date: '2024-06-04', cashRate: { asOf: '2024-06-02', yieldPct: 4.35, days: 1 } }, 100000);
    expect(d1.dailyAmount).toBeCloseTo(100000 * 4.0 / 36500, 8);
    // Day 2: compounds on (100000 + priorAccrued)
    const d2 = ledger.step({ date: '2024-06-05', cashRate: { asOf: '2024-06-03', yieldPct: 4.35, days: 1 } }, 100000);
    expect(d2.dailyAmount).toBeCloseTo((100000 + d1.dailyAmount) * 4.0 / 36500, 8);
    // Day 3: Rf < spread -> floored at 0
    const d3 = ledger.step({ date: '2024-06-06', cashRate: { asOf: '2024-06-04', yieldPct: 0.2, days: 1 } }, 100000);
    expect(d3.dailyAmount).toBe(0);
    // Reject non-lagged / future cashRate
    expect(() =>
      ledger.step({ date: '2024-06-07', cashRate: { asOf: '2024-06-07', yieldPct: 4.0, days: 1 } }, 100000),
    ).toThrow();
    expect(() =>
      ledger.step({ date: '2024-06-07', cashRate: { asOf: '2024-06-10', yieldPct: 4.0, days: 1 } }, 100000),
    ).toThrow();

    // Sensitivity monotonicity: Rf-0bp > Rf-35bp > Rf-50bp
    const dates = ['2024-06-03', '2024-06-04', '2024-06-05', '2024-06-06', '2024-06-07'];
    const curve = dates.map((date) => ({ date, equity: 100000, positions: 0 }));
    const cash = dates.map(() => 100000);
    const rates = dates.map((date, i) => (i === 0 ? undefined : { asOf: dates[i - 1], yieldPct: 5.0, days: 1 }));
    const s0 = applyCashSweepOverlay(curve, cash, rates, 0);
    const s35 = applyCashSweepOverlay(curve, cash, rates, 35);
    const s50 = applyCashSweepOverlay(curve, cash, rates, 50);
    expect(s0.totalInterest).toBeGreaterThan(s35.totalInterest);
    expect(s35.totalInterest).toBeGreaterThan(s50.totalInterest);
    expect(s50.totalInterest).toBeGreaterThan(0);
  });

  test('reconstructIdleCashFromRun accurately reflects buys, sells, and payable dividends', () => {
    const rec = {
      initialCapital: 100000,
      equityCurve: [
        { date: '2024-06-03', equity: 100000, positions: 0 },
        { date: '2024-06-04', equity: 99990, positions: 1 },
        { date: '2024-06-05', equity: 100090, positions: 1 },
        { date: '2024-06-06', equity: 100090, positions: 0 },
      ],
      trades: [
        {
          id: 1, symbol: 'AAA.US', market: 'us' as const, side: 'buy' as const,
          quantity: 100, referencePrice: 100, fillPrice: 100, commission: 10, realizedPnl: 0,
          timestamp: Date.parse('2024-06-04T14:30:00Z') / 1000, reason: 'signal' as const,
        },
        {
          id: 2, symbol: 'AAA.US', market: 'us' as const, side: 'sell' as const,
          quantity: 100, referencePrice: 100, fillPrice: 100, commission: 10, realizedPnl: -20,
          timestamp: Date.parse('2024-06-06T14:30:00Z') / 1000, reason: 'signal' as const,
        },
      ],
      incomeLedger: [
        { symbol: 'AAA.US', ex: '2024-06-04', payable: '2024-06-05', perShare: 1, quantity: 100, net: 100 },
      ],
    };
    const res = reconstructIdleCashFromRun(rec);
    expect(res.idleCashSeries[0]).toBeCloseTo(100000, 6);
    expect(res.idleCashSeries[1]).toBeCloseTo(89990, 6);
    expect(res.idleCashSeries[2]).toBeCloseTo(90090, 6);
    expect(res.idleCashSeries[3]).toBeCloseTo(100080, 6);
  });

  test('planFunds does NOT skip fundBuys when releaseFunds releases zero funds (HTU->HTV fix)', async () => {
    // 70 sessions so trailingVol(days, end, ...) has 63 sessions of history for marginalRelease
    const dates: string[] = [];
    let d = Date.parse('2024-01-02T00:00:00Z');
    while (dates.length < 70) {
      const dow = new Date(d).getUTCDay();
      if (dow !== 0 && dow !== 6) dates.push(new Date(d).toISOString().slice(0, 10));
      d += 86400000;
    }

    // Create volatile stock (AAA.US) so allowSwitch fails volatility budget vs calm SPY,
    // second calm stock (BBB.US) affordable so cash becomes tight, and two defensive funds.
    const days = makeSimpleDays(
      dates,
      ['AAA.US', 'BBB.US', 'IEF.US', 'GLD.US'],
      (sym, i) => {
        if (sym === 'AAA.US') return i % 2 === 0 ? 100 : 115; // high volatility
        if (sym === 'BBB.US') return 100;
        if (sym === 'IEF.US') return 100;
        return 100;
      },
      0,
    );

    const rules: MomentumRules = {
      entry: 'recovery',
      volume: 'confirm',
      exitWeeks: 4,
      marketFilter: false,
      stopLossPct: 25,
      positionPct: 45,
      maxHoldings: 2,
      wholeShares: true,
      preSizeAtClose: true,
      releaseFunds: true,
      marginalRelease: true,
      correlationLimit: { days: 63, threshold: 0.75, blockAt: 1 },
      orderDiversity: { days: 63, penalty: 20, mode: 'rms' },
      reserve: {
        funds: ['IEF.US', 'GLD.US'],
        stockPct: 100,
        weightPct: 20,
        interval: 'month',
        slots: 2,
        trend: 'both',
        residualPlan: { mode: 'equal', minPct: 2, bufferPct: 5 },
      },
    };

    // Day 0: buy IEF (20k) so live.length === 1 with 80k cash left.
    days[0].monthEnd = true;
    days[0].funds = [
      { symbol: 'IEF.US', close: 100, sma200: 90, six: 0.1, year: 0.15, volatility: 0.06, adv20: 100000 },
      { symbol: 'GLD.US', close: 100, sma200: 120, six: -0.05, year: -0.02, volatility: 0.1, adv20: 100000 },
    ];
    // Day 66: month-end with BBB (45k affordable) + volatile AAA (45k triggers shortfall 90k > 80k cash).
    // allowSwitch rejects volatile AAA -> released === false -> remainingAfterOrders leaves 35k cash -> GLD (20k) MUST still buy!
    days[66].monthEnd = true;
    days[66].funds = [
      { symbol: 'IEF.US', close: 100, sma200: 90, six: 0.1, year: 0.15, volatility: 0.06, adv20: 100000 },
      { symbol: 'GLD.US', close: 100, sma200: 90, six: 0.12, year: 0.18, volatility: 0.08, adv20: 100000 },
    ];
    days[66].week = {
      marketStrong: true,
      stocks: [
        {
          symbol: 'BBB.US', close: 100, ema20: 95, ema120: 80, below: 0, trend: true, histogram: 1,
          mom6: 0.4, mom12: 0.6, annualVolPct: 12, upShare: 0.7, contraction: true, chip: true, recovery: true,
        },
        {
          symbol: 'AAA.US', close: days[66].bars.get('AAA.US')!.close, ema20: 95, ema120: 80, below: 0, trend: true, histogram: 1,
          mom6: 0.3, mom12: 0.5, annualVolPct: 80, upShare: 0.7, contraction: true, chip: true, recovery: true,
        },
      ],
    };

    const res = await replayMomentum(days, rules, 0, () => 0.2);
    const buys = res.trades.filter((t) => t.side === 'buy');
    expect(buys.map((t) => t.symbol)).toEqual(['IEF.US', 'BBB.US', 'GLD.US']);
    const gldBuy = res.signals.find((s) => s.symbol === 'GLD.US' && s.date === dates[66]);
    expect(gldBuy?.action).toBe('entered');
    const aaaSig = res.signals.find((s) => s.symbol === 'AAA.US' && s.date === dates[66]);
    expect(aaaSig?.fields?.替换通过).toBe(0);
    const iefExit = res.signals.find((s) => s.symbol === 'IEF.US' && s.fields?.退出依据 === '释放防守资金');
    expect(iefExit).toBeUndefined();
  });

  test('balanced 20% SPY + 80% H1 rebalance math: strict month-end vs ±5% drift band and fee drag', () => {
    const dates = [
      '2024-01-30', '2024-01-31', '2024-02-01', '2024-02-29', '2024-03-01',
    ];
    // SPY surges 50% on 2024-01-31 -> pushes SPY weight from 20% to ~27.27% (> 25% band!)
    const spyCurve = [
      { date: dates[0], equity: 100 },
      { date: dates[1], equity: 150 },
      { date: dates[2], equity: 150 },
      { date: dates[3], equity: 155 }, // small move -> stays inside ±5% band
      { date: dates[4], equity: 155 },
    ];
    const h1Curve = dates.map((date) => ({ date, equity: 100 }));

    const strict = buildBalancedPortfolioCurve(spyCurve, h1Curve, { mode: 'month_end', rebalanceCostBps: 0 });
    const strictWithFee = buildBalancedPortfolioCurve(spyCurve, h1Curve, { mode: 'month_end', rebalanceCostBps: 5 });
    const band = buildBalancedPortfolioCurve(spyCurve, h1Curve, { mode: 'drift_band', driftBandPct: 5, rebalanceCostBps: 0 });

    // Strict rebalances at both Jan-31 and Feb-29
    expect(strict.rebalanceEvents.map((e) => e.date)).toEqual(['2024-01-31', '2024-02-29']);
    expect(strict.rebalanceEvents[0].preSpyWeightPct).toBeCloseTo(27.2727, 3);
    expect(strict.rebalanceEvents[0].postSpyWeightPct).toBeCloseTo(BALANCED_TEMPLATE.spyWeight * 100, 4);

    // Drift band rebalances on Jan-31 (>25%) but skips Feb-29 (inside [15%, 25%])
    expect(band.rebalanceEvents.map((e) => e.date)).toEqual(['2024-01-31']);

    // Exact 15% and 25% boundaries must NOT trigger drift_band rebalance (IEEE-754 symmetry)
    const exact15 = buildBalancedPortfolioCurve(
      [{ date: '2024-01-30', equity: 100 }, { date: '2024-01-31', equity: 15 }, { date: '2024-02-01', equity: 15 }],
      [{ date: '2024-01-30', equity: 100 }, { date: '2024-01-31', equity: 21.25 }, { date: '2024-02-01', equity: 21.25 }],
      { mode: 'drift_band', driftBandPct: 5, rebalanceCostBps: 0 },
    );
    expect(exact15.rebalanceEvents).toHaveLength(0);
    const exact25 = buildBalancedPortfolioCurve(
      [{ date: '2024-01-30', equity: 100 }, { date: '2024-01-31', equity: 25 }, { date: '2024-02-01', equity: 25 }],
      [{ date: '2024-01-30', equity: 100 }, { date: '2024-01-31', equity: 18.75 }, { date: '2024-02-01', equity: 18.75 }],
      { mode: 'drift_band', driftBandPct: 5, rebalanceCostBps: 0 },
    );
    expect(exact25.rebalanceEvents).toHaveLength(0);

    // Fee drag strictly reduces ending equity
    expect(strictWithFee.totalRebalanceCost).toBeGreaterThan(0);
    expect(strictWithFee.curve.at(-1)!.equity).toBeLessThan(strict.curve.at(-1)!.equity);

    // Verify exact final equity on strict zero-fee:
    // Start: 20k SPY + 80k H1. Jan 31: 30k + 80k = 110k -> rebalance to 22k + 88k.
    // Feb 29: 22k * (155/150) + 88k = 110,733.3333...
    expect(strict.curve.at(-1)!.equity).toBeCloseTo(22000 * (155 / 150) + 88000, 6);
  });

  test('unified report metrics compute excess Sharpe < zero Sharpe when T-bill > 0', () => {
    const dates = ['2024-01-02', '2024-01-03', '2024-01-04', '2024-01-05', '2024-01-08'];
    const curve = [100000, 100500, 100200, 100800, 101100].map((equity, i) => ({ date: dates[i], equity }));
    const rates = dates.map((date, i) =>
      i === 0 ? undefined : { asOf: new Date(Date.parse(dates[i - 1]) - 86400000).toISOString().slice(0, 10), yieldPct: 5, days: 1 },
    );
    const m = computePortfolioMetrics(curve, rates);
    expect(m.excessSharpe).toBeLessThan(m.zeroSharpe);
    expect(m.cagrPct).toBeGreaterThan(0);
    expect(m.maxDrawdownPct).toBeCloseTo(100 * (1 - 100200 / 100500), 6);

    const rDates = ['2024-01-30', '2024-01-31', '2024-02-01', '2024-02-02'];
    const spy = [100000, 200000, 200000, 200000].map((equity, i) => ({ date: rDates[i], equity }));
    const h1 = rDates.map((date) => ({ date, equity: 100000 }));
    const rRates = [
      undefined,
      { asOf: '2024-01-29', yieldPct: 0.35, days: 1 },
      { asOf: '2024-01-30', yieldPct: 0.35, days: 1 },
      { asOf: '2024-01-31', yieldPct: 4.0, days: 1 },
    ];
    const report = buildTrackAReport({
      spyTrCurve: spy,
      sixtyFortyTrCurve: h1,
      hgPureCurve: h1.map((p) => ({ ...p, positions: 0 })),
      hgIdleCash: rDates.map(() => 100000),
      h1PureCurve: h1.map((p) => ({ ...p, positions: 0 })),
      h1IdleCash: rDates.map(() => 100000),
      rates: rRates,
      windows: [{ label: 'test', start: rDates[0] }],
    });
    expect(report.sensitivity.length).toBe(9); // 3 spreads × 3 strategies
    expect(report.strategies['20% SPY + 80% H1 + sweep (month-end)']['test']).toBeDefined();
    // Exact swept-vs-unswept NAV delta after month-end rebalance (9.60, NOT naive 8.00 = 0.8 * 10.00)
    const bal35 = report.sensitivity.find((r) => r.strategy === '20% SPY + 80% H1' && r.spreadBps === 35)!;
    expect(bal35.totalInterest).toBeCloseTo(9.6, 6);
  });

  test('forward paper double-ledger scaffold persists atomically, enforces record-only safety, and blocks duplicate/backdated entries', () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'track-a-forward-'));
    const filePath = path.join(tmpDir, 'forward-ledger.json');
    try {
      const anchor: ForwardAnchorSource = {
        cutoff: '2026-12-24',
        nextSession: '2026-12-28',
        protocolHash: 'abc123',
        accounts: {
          HG: { cash: 563407.58, nav: 563407.58, positions: {}, run: '20261227-235719', sha256: 'hash-hg' },
          H1: { cash: 455469.0, nav: 539925.33, positions: { SHY: { close: 81.13, quantity: 1041 } }, run: '20261227-235831', sha256: 'hash-h1' },
        },
      };

      let ledger = seedForwardLedgerFromAnchor(anchor);
      expect(() => assertRecordOnlySafety(ledger)).not.toThrow();
      expect(ledger.cronEnabled).toBe(false);
      expect(ledger.liveOrdersEnabled).toBe(false);

      // Reject backdated entry before 2026-12-28
      const baseEntry: ForwardDailyEntry = {
        date: '2026-12-24',
        recordedAt: new Date().toISOString(),
        isMonthEnd: false,
        rebalanceTriggeredStrict: false,
        rebalanceTriggeredDriftBand: false,
        signals: [],
        fills: [],
        dividends: [],
        cashSweepAccruals: [],
        dualSourceCheck: {
          primarySource: 'yahoo',
          secondarySource: 'pending_vendor',
          symbolsChecked: ['SPY.US'],
          maxAbsDiffPct: null,
          status: 'pending_secondary',
          checkedAt: null,
        },
        snapshots: ledger.initialSnapshots,
        anomalies: [],
      };
      expect(() => appendForwardDailyEntry(ledger, baseEntry)).toThrow();
      expect(() => appendForwardDailyEntry(ledger, { ...baseEntry, date: 'not-a-date' })).toThrow();

      const validEntry: ForwardDailyEntry = { ...baseEntry, date: '2026-12-28' };
      ledger = appendForwardDailyEntry(ledger, validEntry);
      expect(() => appendForwardDailyEntry(ledger, validEntry)).toThrow(); // duplicate blocked
      expect(() => assertRecordOnlySafety({ ...ledger, entries: [validEntry, validEntry] })).toThrow();

      ledger = updateDualSourceCheck(ledger, '2026-12-28', {
        primarySource: 'yahoo',
        secondarySource: 'stooq',
        symbolsChecked: ['SPY.US', 'SHY.US'],
        maxAbsDiffPct: 0.01,
        status: 'verified',
        checkedAt: new Date().toISOString(),
      });

      saveForwardLedger(ledger, filePath);
      const reloaded = loadForwardLedger(filePath);
      expect(reloaded.entries).toHaveLength(1);
      expect(reloaded.entries[0].dualSourceCheck.status).toBe('verified');
      expect(reloaded.entries[0].dualSourceCheck.secondarySource).toBe('stooq');
      expect(reloaded.cronEnabled).toBe(false);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
