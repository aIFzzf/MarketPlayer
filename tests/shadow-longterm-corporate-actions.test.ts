import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { readFileSync, statSync } from 'fs';
import { gunzipSync } from 'zlib';
import {
  auditDividendLedger, detectCorporateActionGap, eventExposure, eventKey, indexDividends,
  measureIncomeScenario, metricChange, reconcileLegacyJson, repriceFrozenIncome, screenForwardBar,
  type ActionBar, type DividendSource, type FrozenRun, type Split,
} from '../src/services/quant/shadow-longterm-corporate-actions';
import type { buildCorporateActionAudit } from '../src/scripts/shadow-longterm-corporate-actions-audit';

const read = (file: string) => readFileSync(file, 'utf8');
const output = 'reports/shadow-longterm/corporate-actions-audit-20261228.json';
const audit: Awaited<ReturnType<typeof buildCorporateActionAudit>> = JSON.parse(read(output));
const before: ActionBar = {
  symbol: 'X.US', date: '2026-01-08', open: 99, high: 101, low: 98, close: 100, volume: 1000,
};
const next = { ...before, date: '2026-01-09' };
const drop = { ...next, open: 50, high: 51, low: 49, close: 50 };
const cash: DividendSource = { symbol: 'X', ex: next.date, payable: '2026-01-10', perShare: 50, source: 'confirmed' };

describe('local split-adjusted panel regressions', () => {
  const calendar: string[] = JSON.parse(read('data/m03g-pit/manifest.json')).calendar;
  test.each([
    ['DF', 'WWAV', '2013-05-24', -50.51, -51.89, 'critical_spinoff_suspect'],
    ['CAG', 'LW', '2016-11-10', -7.87, -0.80, 'warning_corporate_action_gap'],
  ] as const)('%s / %s is detected from adjacent raw rows without a symbol exception', (symbol, child, date, close, open, severity) => {
    const path = 'data/m03g-pit/panel/' + symbol + '.gz';
    const bytes = readFileSync(path);
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(audit.inputsSha256[path]);
    const parts: number[][][] = JSON.parse(gunzipSync(bytes).toString());
    const rows = parts.flat().filter(r => [calendar.indexOf(date) - 1, calendar.indexOf(date)].includes(r[0]));
    const [prev, bar] = rows.map(([k, o, h, l, c, v, factor, dist]) => ({
      symbol, date: calendar[k], open: o, high: h, low: l, close: c, volume: v, lotFactor: factor, panelCash: dist,
    }));
    const gap = detectCorporateActionGap(prev, bar)!;
    expect(gap.severity).toBe(severity);
    expect(gap.closeToClosePct).toBeCloseTo(close, 2);
    expect(gap.closeToOpenPct).toBeCloseTo(open, 2);
    expect(detectCorporateActionGap({ ...prev, symbol: 'OTHER' }, { ...bar, symbol: 'OTHER' })?.severity).toBe(severity);
    expect(screenForwardBar([prev], bar)).toEqual({ allowAutoPost: false, alerts: [gap] });
    expect(audit.panel.regressions.find(r => r.child === child)?.gap).toEqual(gap);
    for (const sleeve of [audit.dividends.HG, audit.dividends.H1]) {
      const run: FrozenRun = JSON.parse(read(sleeve.file));
      for (const s of [symbol, child]) {
        expect(eventExposure(run, s, date)).toEqual({ priorCloseShares: 0, sameDayTrades: 0, allPeriodTrades: 0, incomeRows: 0 });
      }
    }
  });

  test('normal intraday weakness alone does not flag, a large recovered opening gap does', () => {
    const intraday = { ...next, close: 90, low: 89, volume: 4000 };
    expect(detectCorporateActionGap(before, intraday)).toBeNull();
    expect(detectCorporateActionGap(before, { ...intraday, open: 80, low: 79, close: 99 })?.severity)
      .toBe('warning_corporate_action_gap');
    expect(detectCorporateActionGap(before, { ...next, open: 93, high: 95, low: 92, close: 93 })?.severity)
      .toBe('warning_corporate_action_gap');
    expect(detectCorporateActionGap(before, { ...next, low: 69, close: 70 })?.severity).toBe('critical_spinoff_suspect');
  });

  test('only the amount explained by a confirmed dividend or raw split is removed', () => {
    expect(detectCorporateActionGap(before, drop, cash)).toBeNull();
    expect(detectCorporateActionGap(before, drop, { ...cash, perShare: 1 })?.severity).toBe('critical_spinoff_suspect');
    expect(detectCorporateActionGap(before, drop, { ...cash, evidence: [] })?.confirmedCash).toBe(0);
    const split: Split = { symbol: 'X.US', date: next.date, priceBasis: 'raw', newSharesPerOld: 2 };
    expect(screenForwardBar([before], drop, [], [split]).allowAutoPost).toBe(true);
    expect(screenForwardBar([before], drop, [], [{ ...split, priceBasis: 'split_adjusted' }]).allowAutoPost).toBe(false);
    expect(detectCorporateActionGap(before, { ...drop, open: 30, low: 29, close: 30 }, undefined, split)?.severity)
      .toBe('critical_spinoff_suspect');
  });
});

describe('record-only forward hook', () => {
  test('blocks unconfirmed ex-date and first payable close even without a drop', () => {
    const estimated = { ...cash, source: 'estimate45', evidence: ['conflicting'] };
    for (const d of [estimated, { ...cash, evidence: [] }, { ...cash, source: 'estimatedEx' }]) {
      expect(screenForwardBar([before], next, [d])).toMatchObject({
        allowAutoPost: false, alerts: [{ severity: 'unconfirmed_dividend' }],
      });
      const monday = { ...next, date: '2026-01-12' };
      expect(screenForwardBar([next], monday, [d]).allowAutoPost).toBe(false);
      expect(screenForwardBar([monday], { ...next, date: '2026-01-13' }, [d]).allowAutoPost).toBe(true);
    }
    expect(screenForwardBar([before], drop, [estimated]).alerts.map(a => a.severity))
      .toEqual(['critical_spinoff_suspect', 'unconfirmed_dividend']);
    expect(screenForwardBar([before], next, [{ ...estimated, symbol: 'Y' }]).allowAutoPost).toBe(true);
    expect(screenForwardBar([before], drop, [cash])).toEqual({ allowAutoPost: true, alerts: [] });
  });

  test('rejects missing, conflicting, invalid and unordered inputs', () => {
    expect(screenForwardBar([], next).allowAutoPost).toBe(false);
    expect(screenForwardBar([before], before).allowAutoPost).toBe(false);
    expect(screenForwardBar([before], { ...next, close: NaN }).allowAutoPost).toBe(false);
    expect(screenForwardBar([before], next, [cash, cash]).allowAutoPost).toBe(false);
    expect(screenForwardBar([before], { ...next, panelCash: 1 }).allowAutoPost).toBe(false);
    expect(screenForwardBar([before], { ...drop, panelCash: 1 }, [cash]).allowAutoPost).toBe(false);
    expect(screenForwardBar([before], { ...next, symbol: 'Y.US' }).allowAutoPost).toBe(false);
  });
});

describe('fixed-fill ledger attribution', () => {
  const dates = [before.date, next.date, '2026-01-12', '2026-01-13'];
  const flow = { symbol: 'X.US', ex: cash.ex, payable: cash.payable, perShare: 5, quantity: 2, net: 10 };
  const run: FrozenRun = {
    initialCapital: 1000, equityCurve: dates.map((date, i) => ({ date, equity: [1000, 1010, 1010, 1005][i] })),
    trades: [{ id: 1, symbol: 'X.US', market: 'us', side: 'buy', quantity: 2, referencePrice: 100,
      fillPrice: 100, commission: 0, realizedPnl: 0, timestamp: Date.parse(dates[0]) / 1000, reason: 'signal' }],
    incomeLedger: [flow],
  };
  const rates = dates.map((_, i) => i ? { asOf: '2026-01-07', yieldPct: 4, days: i === 2 ? 3 : 1 } : undefined);
  const removal = new Set([eventKey('X', next.date)]);

  test('cross-checks holdings, source, payout and duplicate keys, including symbols with a suffix', () => {
    const row = { ...cash, perShare: 5, source: 'estimate45', evidence: [] };
    const table = indexDividends([row]);
    const result = auditDividendLedger(run, table);
    expect(result.emptyEvidence).toEqual({ count: 1, net: 10, pctOfLedgerNet: 100 });
    expect(result.hits[0]).toMatchObject({ priorCloseShares: 2, settledOn: dates[2] });
    expect(() => indexDividends([row, { ...row, symbol: 'X.US' }])).toThrow(/duplicate/);
    expect(() => auditDividendLedger(run, new Map())).toThrow(/Unreconciled/);
    expect(() => auditDividendLedger(run, indexDividends([{ ...row, perShare: 4 }]))).toThrow(/Unreconciled/);
    expect(() => auditDividendLedger({ ...run, trades: [] }, table)).toThrow(/Exposure/);
    expect(() => repriceFrozenIncome(run, new Set(['wrong']), rates)).toThrow(/removal/);
  });

  test('NAV loses the receivable once, weekend payment affects sweep only after the next close', () => {
    const original = JSON.stringify(run);
    const baseline = repriceFrozenIncome(run, new Set(), rates);
    const removed = repriceFrozenIncome(run, removal, rates);
    expect(removed.pure.map(p => p.equity)).toEqual([1000, 1000, 1000, 995]);
    expect(baseline.idleCashSeries).toEqual([800, 800, 810, 810]);
    expect(removed.idleCashSeries).toEqual([800, 800, 800, 800]);
    expect(baseline.swept[2].equity - removed.swept[2].equity).toBeCloseTo(10, 10);
    expect(baseline.swept[3].equity - removed.swept[3].equity).toBeCloseTo(10 + 10 * 3.65 / 36500, 10);
    const base = measureIncomeScenario(run, run, run.equityCurve, rates, new Set(), new Set());
    const stress = measureIncomeScenario(run, run, run.equityCurve, rates, new Set(), removal);
    expect(stress.metrics.HG).toEqual(base.metrics.HG);
    expect(stress.metrics.H1.maxDrawdownPct).toBeCloseTo(0.5, 10);
    expect(stress.metrics.H1.excessSharpe).toBeLessThan(base.metrics.H1.excessSharpe);
    expect(metricChange(stress.metrics.balanced, base.metrics.balanced).endEquity).toBeCloseTo(-800.08, 4);
    expect(JSON.stringify(run)).toBe(original);
  });
});

describe('frozen evidence', () => {
  test('the offline CLI reproduces the complete report without rewriting it', () => {
    const digest = createHash('sha256').update(read(output)).digest('hex');
    const modified = statSync(output).mtimeMs;
    const result = spawnSync(process.execPath, [
      '-r', require.resolve('ts-node/register/transpile-only'), 'src/scripts/shadow-longterm-corporate-actions-audit.ts',
    ], { encoding: 'utf8', timeout: 60000 });
    expect(result.error).toBeUndefined();
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ sha256: digest, file: output, trialsSpent: 0, files: 960 });
    expect(statSync(output).mtimeMs).toBe(modified);
    expect(createHash('sha256').update(read(output)).digest('hex')).toBe(digest);
  }, 65000);

  test('Round 1 hash is explained exactly by its timestamp and three prior interest amounts', () => {
    const dir = 'reports/long-term-track-a/';
    const current = read(dir + 'reconciliation-20261228.json');
    const manifest = read(dir + 'audit-round-1/inputs.sha256');
    const old = 'dc7b508407adfa77025457d3997663e16b91cde8fad6642322c7a8ecf180b8e5';
    expect(manifest).toContain(old + '  ' + dir + 'reconciliation-20261228.json');
    const totals = new Map([[0, 24425.22155495309], [35, 21022.863709332225], [50, 19836.621891807634]]);
    const recover = (raw: string) => reconcileLegacyJson(raw, old, '2026-12-27T16:51:02.435Z', totals, 592201.3834929841);
    const proof = recover(current);
    expect(proof).toEqual(audit.reconciliation.json);
    expect(proof.currentSha256).toBe('6401969b4f566c887550ff66802ca0c5607970e1944c988b8eefe5b389e65c87');
    expect(proof.reconstructedSha256).toBe(old);
    expect(() => recover(current.replace('9.52', '9.53'))).toThrow(/not fully reconciled/);
    expect(audit.reconciliation.csv).toMatchObject({ matches: true, verifiedNumericFields: 192 });
    expect(manifest).toContain(createHash('sha256').update(read(dir + 'reconciliation-20261228.csv')).digest('hex'));
  });

  test('archived ledgers, estimates, relative sizes and scenario results reconcile', () => {
    const { HG, H1 } = audit.dividends;
    expect([HG.ledgerCount, H1.ledgerCount]).toEqual([682, 953]);
    expect([HG.hits.length, H1.hits.length, HG.emptyEvidence.count, H1.emptyEvidence.count]).toEqual([2, 12, 1, 4]);
    expect(HG.unconfirmed.net).toBeCloseTo(1928.247, 8);
    expect(H1.unconfirmed.net).toBeCloseTo(5470.025072813661, 8);
    for (const sleeve of [HG, H1]) {
      const run: FrozenRun = JSON.parse(read(sleeve.file));
      for (const row of sleeve.hits) {
        expect(row).toMatchObject(run.incomeLedger![row.ledgerIndex]);
        expect(row.priorCloseShares).toBeCloseTo(row.quantity, 8);
        expect(row.source).toBe('estimate45');
      }
    }
    expect(H1.hits.filter(h => h.emptyEvidence).map(h => [h.symbol, h.ex, h.net])).toEqual([
      ['MO.US', '2007-04-02', 1204.995], ['TYC.US', '2012-04-25', 30.75],
      ['TYC.US', '2012-07-25', 32], ['TYC.US', '2012-10-01', 3671.04],
    ]);
    const { allUnconfirmed, moAndTycOnly, emptyEvidenceOnly } = audit.sensitivity.scenarios;
    expect(allUnconfirmed.delta.HG).toMatchObject({ cagrBp: -1.8716, maxDrawdownBp: 9.6587, excessSharpe: -0.0089 });
    expect(allUnconfirmed.delta.H1).toMatchObject({ cagrBp: -5.5469, maxDrawdownBp: 13.8711, excessSharpe: -0.0222 });
    expect(allUnconfirmed.delta.balanced).toMatchObject({ cagrBp: -5.2825, maxDrawdownBp: 3.1821, excessSharpe: -0.0162 });
    expect(moAndTycOnly.delta.balanced).toMatchObject({ cagrBp: -4.7362, maxDrawdownBp: 2.9638, excessSharpe: -0.015 });
    expect(emptyEvidenceOnly.delta.balanced.cagrBp).toBe(-4.7974);
    expect(audit.panel.primary).toMatchObject({ filesVerified: 960, bars: 3701119, adjacentPairs: 3698739 });
    expect(audit.panel.supplement.filesVerified).toBe(201);
    expect(audit.trialsSpent).toBe(0);
  });
});
