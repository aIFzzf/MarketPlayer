import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  generateSignalsForFactor,
  indexStock,
  preparePanel,
  type MomPullbackParams,
  type PeadParams,
  type SharedFilters,
  type VcpParams,
} from '../src/services/quant/short-swing-factors';
import {
  deflatedSharpe,
  probabilisticSharpe,
  replaySwing,
  type ReplayConfig,
} from '../src/services/quant/short-swing-replay';
import type { USInstrument, USPanel } from '../src/services/quant/short-us-signals';

function makeDates(n: number, start = '2024-01-02'): { dates: string[]; timestamps: number[] } {
  const dates: string[] = [];
  const timestamps: number[] = [];
  const cur = new Date(start + 'T14:30:00Z');
  while (dates.length < n) {
    const day = cur.getUTCDay();
    if (day !== 0 && day !== 6) {
      dates.push(cur.toISOString().slice(0, 10));
      timestamps.push(Math.floor(cur.getTime() / 1000));
    }
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  return { dates, timestamps };
}

function makePanel(
  dates: string[],
  timestamps: number[],
  stocks: Record<string, USInstrument>,
  spyCloses?: number[]
): USPanel {
  const spy: [number, number][] = dates.map((_, i) => {
    const c = spyCloses ? spyCloses[i] : 100 + i * 0.05;
    return [c, c];
  });
  return {
    period: 'combined',
    dates,
    timestamps,
    spy,
    earliest: dates[0],
    stocks,
  };
}

const SHARED: SharedFilters = { minPriceUsd: 5, minAvgDollarVol20Usd: 1_000_000 };

function baseConfig(overrides: Partial<ReplayConfig> = {}): ReplayConfig {
  return {
    initialCapitalUsd: 100000,
    maxPositions: 5,
    slotTargetWeight: 0.2,
    maxDailyEntries: 3,
    cost: { name: 'standard', feeBps: 1, slipBps: 2, minCommissionUsd: 0 },
    ordering: 'rankDesc',
    ...overrides,
  };
}

describe('Short-Term Track B protocol & anti-overfitting guardrails', () => {
  it('pre-registers <= 36 trials, <= 6 core params each, hold <= 40d, zero SHV dilution', () => {
    const raw = readFileSync(join(__dirname, '../src/scripts/short-swing-protocol.json'), 'utf8');
    const protocol = JSON.parse(raw);
    expect(protocol.researchOnly).toBe(true);
    expect(protocol.trials.length).toBeLessThanOrEqual(36);
    expect(protocol.trialBudget.maxTotalTrials).toBeLessThanOrEqual(36);
    expect(protocol.sharedExecutionRules.shvReservePct).toBe(0);
    expect(protocol.sharedExecutionRules.activeCapitalDenominatorPct).toBe(100);
    const ids = new Set<string>();
    for (const t of protocol.trials) {
      expect(ids.has(t.trialId)).toBe(false);
      ids.add(t.trialId);
      expect(Object.keys(t.params).length).toBeLessThanOrEqual(6);
      expect(t.params.maxHoldDays).toBeGreaterThanOrEqual(10);
      expect(t.params.maxHoldDays).toBeLessThanOrEqual(40);
      expect(t.params.stopPct).toBeLessThanOrEqual(0.1);
    }
  });
});

describe('Short-Term Track B indexing & zero-lookahead tests', () => {
  it('maps session indices accurately when missing bars are omitted', () => {
    const stock: USInstrument = {
      name: 'Test',
      issuer: '1',
      sector: 'Tech',
      segment: 'large',
      first: 2,
      terminal: 5,
      missing: [4],
      bars: [
        [10, 11, 9, 10], // session 2
        [10, 12, 10, 11], // session 3
        // session 4 missing
        [12, 13, 11, 12], // session 5
      ],
      volumes: [1000, 1000, 1000],
      disclosures: [[5, '2024-01-09']],
      halts: [],
    };
    const indexed = indexStock('TST', stock, 8);
    expect(indexed.barAt[0]).toBe(-1);
    expect(indexed.barAt[1]).toBe(-1);
    expect(indexed.barAt[2]).toBe(0);
    expect(indexed.barAt[3]).toBe(1);
    expect(indexed.barAt[4]).toBe(-1);
    expect(indexed.barAt[5]).toBe(2);
    expect(indexed.barAt[6]).toBe(-1);
    expect(indexed.sessionOfBar[2]).toBe(5);
  });

  it('PEAD triggers strictly on PIT disclosure day close -> next open, rejecting red bars', () => {
    const { dates, timestamps } = makeDates(40);
    const bars: [number, number, number, number][] = [];
    const vols: number[] = [];
    for (let i = 0; i < 40; i++) {
      if (i === 25) {
        // Strong gap up + green close near high on disclosure day 25
        bars.push([105, 110, 104.5, 109.5]);
        vols.push(500_000);
      } else if (i === 32) {
        // Gap up + RED fade close on disclosure day 32 (must be rejected)
        bars.push([115, 116, 108, 109]);
        vols.push(500_000);
      } else {
        bars.push([100, 101, 99, 100]);
        vols.push(100_000);
      }
    }
    const stock: USInstrument = {
      name: 'PEAD Corp',
      issuer: '10',
      sector: 'Tech',
      segment: 'large',
      first: 0,
      bars,
      volumes: vols,
      disclosures: [
        [25, dates[25]],
        [32, dates[32]],
      ],
      halts: [],
    };
    const panel = makePanel(dates, timestamps, { PEAD: stock });
    const prepared = preparePanel(panel);
    const params: PeadParams = {
      minGapPct: 0.03,
      minVolRatio: 1.5,
      minCloseLoc: 0.6,
      stopPct: 0.06,
      trailPct: 0.12,
      maxHoldDays: 20,
    };
    const { byExecIdx, totalSignals } = generateSignalsForFactor(prepared, 'pead_gap_go', params, SHARED);
    expect(totalSignals).toBe(1);
    const day26 = byExecIdx.get(26);
    expect(day26).toBeDefined();
    expect(day26![0].signalIdx).toBe(25);
    expect(day26![0].execIdx).toBe(26);
  });

  it('poisoning future bars after t does not change signals generated at <= t (zero lookahead)', () => {
    const n = 260;
    const { dates, timestamps } = makeDates(n);
    const makeBars = (poisonFuture: boolean) => {
      const bars: [number, number, number, number][] = [];
      const vols: number[] = [];
      for (let i = 0; i < n; i++) {
        // Gentle steady uptrend with tight consolidation around 220-239, breakout at 240
        let c = 100 + i * 0.2;
        let o = c - 0.1, h = c + 0.3, l = c - 0.3, v = 100_000;
        if (i >= 220 && i < 240) {
          c = 144;
          o = 144;
          h = 144.2;
          l = 143.8;
        }
        if (i === 240) {
          o = 144.1;
          c = 147.0;
          h = 147.2;
          l = 144.0;
          v = 300_000;
        }
        if (poisonFuture && i > 240) {
          o = 500;
          h = 900;
          l = 1;
          c = 2;
          v = 99_999_999;
        }
        bars.push([o, h, l, c]);
        vols.push(v);
      }
      return { bars, vols };
    };

    const a = makeBars(false);
    const b = makeBars(true);
    const vcpParams: VcpParams = {
      maxBbPctRank: 0.3,
      breakoutLookback: 20,
      minVolRatio: 1.5,
      stopPct: 0.06,
      trailPct: 0.12,
      maxHoldDays: 25,
    };
    const mk = (d: { bars: [number, number, number, number][]; vols: number[] }) =>
      preparePanel(
        makePanel(dates, timestamps, {
          VCP: { name: 'VCP', issuer: '2', sector: 'Ind', segment: 'large', first: 0, bars: d.bars, volumes: d.vols, disclosures: [], halts: [] },
        })
      );
    const sigA = generateSignalsForFactor(mk(a), 'vcp_breakout', vcpParams, SHARED).byExecIdx.get(241) ?? [];
    const sigB = generateSignalsForFactor(mk(b), 'vcp_breakout', vcpParams, SHARED).byExecIdx.get(241) ?? [];
    expect(sigA.length).toBeGreaterThanOrEqual(1);
    expect(sigB).toEqual(sigA);
  });

  it('mom_pullback fires on leader low-volume pullback & turn-up', () => {
    const n = 250;
    const { dates, timestamps } = makeDates(n);
    const bars: [number, number, number, number][] = [];
    const vols: number[] = [];
    const spy: number[] = [];
    for (let i = 0; i < n; i++) {
      spy.push(100 + i * 0.05);
      // Strong uptrend leader (RS63 comfortably > +15% vs SPY)
      let c = 100 + i * 1.1;
      let o = c - 0.2, h = c + 0.5, l = c - 0.5, v = 100_000;
      if (i >= 235 && i <= 239) {
        // Controlled ~6% pullback on quiet volume
        const base = 100 + 234 * 1.1;
        c = base * (1 - 0.012 * (i - 234));
        o = c + 0.3;
        h = c + 0.4;
        l = c - 0.5;
        v = 55_000;
      } else if (i === 240) {
        // Turn-up green bar closing above prior day's high
        const prevH = bars[239][1];
        o = bars[239][3];
        c = prevH + 1.5;
        h = c + 0.3;
        l = o - 0.1;
        v = 110_000;
      }
      bars.push([o, h, l, c]);
      vols.push(v);
    }
    const panel = makePanel(dates, timestamps, {
      MOM: { name: 'MOM', issuer: '3', sector: 'Tech', segment: 'large', first: 0, bars, volumes: vols, disclosures: [], halts: [] },
    }, spy);
    const params: MomPullbackParams = {
      minRs63: 0.08,
      minPullbackPct: 0.04,
      maxPullbackVolRatio: 0.9,
      stopPct: 0.06,
      trailPct: 0.12,
      maxHoldDays: 25,
    };
    const res = generateSignalsForFactor(preparePanel(panel), 'mom_pullback', params, SHARED);
    expect(res.byExecIdx.get(241)?.length).toBe(1);
    expect(res.byExecIdx.get(241)![0].signalIdx).toBe(240);
  });
});

describe('Short-Term Track B replay accounting, gaps, delistings, and DSR', () => {
  it('fills gap-at-open stops at open (worse than stop price) and never makes trailing stops retroactive', () => {
    const { dates, timestamps } = makeDates(10);
    const bars: [number, number, number, number][] = [
      [100, 100, 100, 100],
      [100, 102, 99, 101], // entry day 1 at open=100, stop=94
      [101, 120, 101, 118], // day 2 rallies -> close=118 updates trail to 118*0.9=106.2 for day 3
      [85, 90, 80, 82], // day 3 gaps down to 85 -> must fill at 85 (gap_stop), NOT 106.2!
      [82, 83, 81, 82],
      [82, 83, 81, 82],
      [82, 83, 81, 82],
      [82, 83, 81, 82],
      [82, 83, 81, 82],
      [82, 83, 81, 82],
    ];
    const panel = makePanel(dates, timestamps, {
      GAP: { name: 'GAP', issuer: '4', sector: 'Tech', segment: 'large', first: 0, bars, volumes: Array(10).fill(100000), disclosures: [], halts: [] },
    });
    const prep = preparePanel(panel);
    const byExec = new Map([[1, [{ factor: 'pead_gap_go' as const, symbol: 'GAP', signalIdx: 0, signalDate: dates[0], execIdx: 1, rankScore: 1, meta: {} }]]]);
    const shv = new Float64Array(10);
    const res = replaySwing(prep, 'pead_gap_go', { stopPct: 0.06, trailPct: 0.1, maxHoldDays: 20 }, byExec, baseConfig(), shv);
    expect(res.trades.length).toBe(1);
    const t = res.trades[0];
    expect(t.exitReason).toBe('gap_stop');
    expect(t.gapStop).toBe(true);
    expect(t.exitPrice).toBeLessThan(85); // slippage worse than open
    expect(t.exitDate).toBe(dates[3]);
    expect(res.metrics.reconciliationDiffUsd).toBeLessThan(1e-6);
  });

  it('handles delisting writeOff (-100%) and enforces exact cash reconciliation with min commission', () => {
    const { dates, timestamps } = makeDates(8);
    const bars: [number, number, number, number][] = [
      [50, 51, 49, 50],
      [50, 51, 49, 50], // entry day 1
      [49, 50, 48, 49],
      [48, 49, 47, 48], // terminal writeOff day 3
    ];
    const panel = makePanel(dates, timestamps, {
      DEAD: {
        name: 'DEAD',
        issuer: '5',
        sector: 'Fin',
        segment: 'mid',
        first: 0,
        terminal: 3,
        writeOff: true,
        bars,
        volumes: [100000, 100000, 100000, 100000],
        disclosures: [],
        halts: [],
      },
    });
    const prep = preparePanel(panel);
    const byExec = new Map([[1, [{ factor: 'vcp_breakout' as const, symbol: 'DEAD', signalIdx: 0, signalDate: dates[0], execIdx: 1, rankScore: 1, meta: {} }]]]);
    const shv = new Float64Array(8);
    const res = replaySwing(
      prep,
      'vcp_breakout',
      { stopPct: 0.08, trailPct: 0.15, maxHoldDays: 20 },
      byExec,
      baseConfig({ cost: { name: 'double_min100', feeBps: 2, slipBps: 4, minCommissionUsd: 1.0 } }),
      shv
    );
    expect(res.trades.length).toBe(1);
    expect(res.trades[0].exitReason).toBe('write_off');
    expect(res.trades[0].exitPrice).toBe(0);
    expect(res.trades[0].returnPct).toBeCloseTo(-100, 4);
    expect(res.metrics.writeOffCount).toBe(1);
    expect(res.metrics.reconciliationDiffUsd).toBeLessThan(1e-6);
    // 20% slot wiped out -> active equity DD MUST be ~20%, NOT diluted to ~9%!
    expect(res.metrics.maxCloseDrawdownPct).toBeCloseTo(20, 0);
  });

  it('prevents same-day sell proceeds reuse and strictly enforces DSR monotonicity with trial count', () => {
    const { dates, timestamps } = makeDates(6);
    const makeFlat = (c: number) => Array.from({ length: 6 }, () => [c, c, c, c] as [number, number, number, number]);
    const stockA = { name: 'A', issuer: '1', sector: 'T', segment: 'large' as const, first: 0, bars: makeFlat(100), volumes: Array(6).fill(1e5), disclosures: [], halts: [] };
    const stockB = { name: 'B', issuer: '2', sector: 'T', segment: 'large' as const, first: 0, bars: makeFlat(100), volumes: Array(6).fill(1e5), disclosures: [], halts: [] };
    const stockC = { name: 'C', issuer: '3', sector: 'T', segment: 'large' as const, first: 0, bars: makeFlat(100), volumes: Array(6).fill(1e5), disclosures: [], halts: [] };
    // Force exit of A on day 2 via low stop hit while B tries to buy on day 2 open with maxPositions=1
    stockA.bars[2] = [100, 100, 90, 95];
    const panel = makePanel(dates, timestamps, { A: stockA, B: stockB, C: stockC });
    const prep = preparePanel(panel);
    const byExec = new Map([
      [1, [{ factor: 'pead_gap_go' as const, symbol: 'A', signalIdx: 0, signalDate: dates[0], execIdx: 1, rankScore: 2, meta: {} }]],
      [2, [{ factor: 'pead_gap_go' as const, symbol: 'B', signalIdx: 1, signalDate: dates[1], execIdx: 2, rankScore: 2, meta: {} }]],
      [3, [{ factor: 'pead_gap_go' as const, symbol: 'C', signalIdx: 2, signalDate: dates[2], execIdx: 3, rankScore: 2, meta: {} }]],
    ]);
    const res = replaySwing(prep, 'pead_gap_go', { stopPct: 0.05, trailPct: 0.1, maxHoldDays: 20 }, byExec, baseConfig({ maxPositions: 1, slotTargetWeight: 1.0 }), new Float64Array(6));
    // B cannot buy on day 2 open because A is still open at day 2 open; C buys on day 3 open after A closed at day 2!
    expect(res.trades.map((t) => t.symbol)).toEqual(['A', 'C']);

    // DSR monotonicity check: more trials => strictly lower deflated Sharpe probability.
    const psr = probabilisticSharpe(0.08, 0, 1260, 0, 3);
    const dsr10 = deflatedSharpe(0.08, 1260, 0, 3, 10, 0.5);
    const dsr36 = deflatedSharpe(0.08, 1260, 0, 3, 36, 0.5);
    const dsr40k = deflatedSharpe(0.08, 1260, 0, 3, 40404, 0.5);
    expect(psr).toBeGreaterThan(dsr10);
    expect(dsr10).toBeGreaterThan(dsr36);
    expect(dsr36).toBeGreaterThan(dsr40k);
  });

  it('has ZERO full-sample length leakage when truncating future bars (all 3 factors)', () => {
    const nFull = 260;
    const { dates, timestamps } = makeDates(nFull);
    const mkSeries = (len: number, factor: 'pead' | 'vcp' | 'mom') => {
      const bars: [number, number, number, number][] = [];
      const vols: number[] = [];
      for (let i = 0; i < len; i++) {
        let c = 100 + i * (factor === 'mom' ? 1.1 : 0.2);
        let o = c - 0.1, h = c + 0.3, l = c - 0.3, v = 100_000;
        if (factor === 'pead' && i === 25) {
          o = c + 6; h = c + 9; l = c + 5.5; c = c + 8.5; v = 400_000;
        } else if (factor === 'vcp' && i >= 210 && i < 230) {
          c = 142; o = 142; h = 142.15; l = 141.85;
        } else if (factor === 'vcp' && i === 230) {
          o = 142.1; c = 145.5; h = 145.8; l = 142.0; v = 350_000;
        } else if (factor === 'mom' && i >= 225 && i <= 229) {
          const base = 100 + 224 * 1.1;
          c = base * (1 - 0.012 * (i - 224)); o = c + 0.3; h = c + 0.4; l = c - 0.5; v = 50_000;
        } else if (factor === 'mom' && i === 230) {
          const prevH = bars[229][1];
          o = bars[229][3]; c = prevH + 1.5; h = c + 0.3; l = o - 0.1; v = 110_000;
        }
        bars.push([o, h, l, c]);
        vols.push(v);
      }
      const stock: USInstrument = {
        name: 'LEN', issuer: '9', sector: 'Tech', segment: 'large', first: 0,
        terminal: len - 1, bars, volumes: vols,
        disclosures: factor === 'pead' ? [[25, dates[25]]] : [], halts: [],
      };
      return preparePanel(makePanel(dates, timestamps, { LEN: stock }));
    };

    const peadParams: PeadParams = { minGapPct: 0.03, minVolRatio: 1.5, minCloseLoc: 0.6, stopPct: 0.06, trailPct: 0.12, maxHoldDays: 25 };
    const vcpParams: VcpParams = { maxBbPctRank: 0.3, breakoutLookback: 20, minVolRatio: 1.5, stopPct: 0.06, trailPct: 0.12, maxHoldDays: 25 };
    const momParams: MomPullbackParams = { minRs63: 0.08, minPullbackPct: 0.04, maxPullbackVolRatio: 0.9, stopPct: 0.06, trailPct: 0.12, maxHoldDays: 25 };

    // PEAD truncating to 27 vs 260 (execIdx 26)
    expect(generateSignalsForFactor(mkSeries(27, 'pead'), 'pead_gap_go', peadParams, SHARED).byExecIdx.get(26))
      .toEqual(generateSignalsForFactor(mkSeries(260, 'pead'), 'pead_gap_go', peadParams, SHARED).byExecIdx.get(26));
    // VCP truncating to 232 vs 260 (would fail old nBars < 210? test 208 vs 260 too!)
    expect(generateSignalsForFactor(mkSeries(232, 'vcp'), 'vcp_breakout', vcpParams, SHARED).byExecIdx.get(231))
      .toEqual(generateSignalsForFactor(mkSeries(260, 'vcp'), 'vcp_breakout', vcpParams, SHARED).byExecIdx.get(231));
    // MOM truncating to 232 vs 260
    expect(generateSignalsForFactor(mkSeries(232, 'mom'), 'mom_pullback', momParams, SHARED).byExecIdx.get(231))
      .toEqual(generateSignalsForFactor(mkSeries(260, 'mom'), 'mom_pullback', momParams, SHARED).byExecIdx.get(231));
  });

  it('rejects synthetic disclosure visible before its filedDate and handles corrupt close with valid gap open', () => {
    const { dates, timestamps } = makeDates(8);
    // Synthetic future-dated filing on session 2 (filedDate = session 4 > dates[2]) must be dropped.
    const stockBadDisc: USInstrument = {
      name: 'BAD', issuer: '11', sector: 'T', segment: 'large', first: 0,
      bars: Array.from({ length: 8 }, () => [100, 101, 99, 100] as [number, number, number, number]),
      volumes: Array(8).fill(100_000),
      disclosures: [[2, dates[4]]],
      halts: [],
    };
    const idxBad = indexStock('BAD', stockBadDisc, 8, dates);
    expect(idxBad.disclosureMap.size).toBe(0);

    // Valid open=100 entry with corrupt close=NaN, followed by valid gap open=80 with corrupt close=NaN -> must still fill gap_stop at 80!
    const bars: [number, number, number, number][] = [
      [100, 101, 99, 100],
      [100, 101, 99, Number.NaN], // valid open=100, corrupt close -> MUST still enter at 100!
      [80, 90, 79, Number.NaN],   // valid gap open=80, corrupt close -> MUST still gap_stop at 80!
      [99, 100, 98, 99],
      [99, 100, 98, 99],
      [99, 100, 98, 99],
      [99, 100, 98, 99],
      [99, 100, 98, 99],
    ];
    const panel = makePanel(dates, timestamps, {
      OPENONLY: { name: 'OPENONLY', issuer: '12', sector: 'T', segment: 'large', first: 0, bars, volumes: Array(8).fill(100_000), disclosures: [], halts: [] },
    });
    const prep = preparePanel(panel);
    const byExec = new Map([[1, [{ factor: 'pead_gap_go' as const, symbol: 'OPENONLY', signalIdx: 0, signalDate: dates[0], execIdx: 1, rankScore: 1, meta: {} }]]]);
    const res = replaySwing(prep, 'pead_gap_go', { stopPct: 0.06, trailPct: 0.1, maxHoldDays: 20 }, byExec, baseConfig(), new Float64Array(8));
    expect(res.trades.length).toBe(1);
    expect(res.trades[0].exitReason).toBe('gap_stop');
    expect(res.trades[0].exitDate).toBe(dates[2]);
    expect(res.trades[0].exitPrice).toBeLessThan(80);
    expect(res.metrics.reconciliationDiffUsd).toBeLessThan(1e-6);
  });
});
