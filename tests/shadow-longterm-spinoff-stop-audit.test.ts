import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { readFileSync, statSync } from 'fs';
import { gunzipSync } from 'zlib';
import type { BacktestRunRecord } from '../src/services/quant/backtest-registry';
import { buildBalancedPortfolioCurve, computePortfolioMetrics } from '../src/services/quant/balanced-portfolio';
import { applyCashSweepOverlay, loadH15RatesForDates, reconstructIdleCashFromRun } from '../src/services/quant/cash-sweep';
import { DIAGNOSTIC, evaluateSpinOffStopGuard as guard } from '../src/services/quant/shadow-longterm-spinoff-stop-audit';
import { buildSpinOffStopAudit, serializeAudit } from '../src/scripts/shadow-longterm-spinoff-stop-audit';

const base = { symbol: 'ABC.US', previousDate: '2026-12-24', date: '2026-12-28',
  previousClose: 100, open: 91, stop: 92 };
const distribution = { symbol: 'ABC', ex: base.date, payable: '2027-01-11', perShare: 10, source: 'confirmed' };
const split = { symbol: 'ABC', date: base.date, newSharesPerOld: 2, priceBasis: 'raw', status: 'confirmed' } as const;
const review = 'hold_for_corporate_action_review';
const hold = 'hold_adjusted_stop_not_breached';

describe('forward open guard', () => {
  test('unexplained ordinary loss fires only at or below the stop', () => {
    expect(guard(base)).toMatchObject({ decision: 'allow_stop', confirmedCash: 0, severity: null, candidateClearsStop: null });
    expect(guard({ ...base, open: 92 }).decision).toBe('allow_stop');
    expect(guard({ ...base, open: 92.01 }).decision).toBe(hold);
  });

  test('confirmed cash uses the adjusted boundary, including equality and residual losses', () => {
    const input = Object.freeze({ ...base, distribution: Object.freeze(distribution) });
    expect(guard(input)).toMatchObject({ confirmedCash: 10, adjustedStop: 82, decision: hold });
    expect(guard({ ...input, open: 82 })).toMatchObject({ decision: 'allow_stop', candidateClearsStop: false });
    expect(guard({ ...input, open: 68 }).decision).toBe('allow_stop');
    expect(guard({ ...input, open: 68, suspectedAction: true }).decision).toBe(review);
    expect(input.stop).toBe(92);
  });

  test('raw split converts price units once, then subtracts cash per new share', () => {
    expect(guard({ ...base, split, open: 47 })).toMatchObject({ adjustedStop: 46, decision: hold });
    expect(guard({ ...base, split, open: 46 }).decision).toBe('allow_stop');
    expect(guard({ ...base, split, distribution, open: 37 })).toMatchObject({ adjustedStop: 36, decision: hold });
    expect(guard({ ...base, split: { ...split, priceBasis: 'split_adjusted' } })).toMatchObject({
      appliedSplitRatio: 1, adjustedStop: 92, decision: 'allow_stop' });
    expect(guard({ ...base, split: { ...split, newSharesPerOld: 0.5 }, open: 180 })).toMatchObject({
      adjustedStop: 184, unadjustedBreach: false, decision: 'allow_stop' });
    expect(guard({ ...base, split: { ...split, status: 'pending' }, open: 50 })).toMatchObject({
      decision: review, appliedSplitRatio: 1, confirmedCash: 0 });
  });

  test('empty evidence, estimates, pending terms and conflicting panel cash never become confirmed', () => {
    for (const d of [{ ...distribution, evidence: [] }, { ...distribution, source: 'estimate45' },
      { ...distribution, source: 'pending' }, { ...distribution, evidence: '[]' }]) {
      expect(guard({ ...base, distribution: d })).toMatchObject({ decision: review, adjustedStop: 92,
        candidateClearsStop: true, openPlusCandidate: 101, confirmedCash: 0 });
    }
    expect(guard({ ...base, distribution, panelCash: 12 })).toMatchObject({ decision: review, confirmedCash: 0, conflict: true });
    expect(guard({ ...base, panelCash: 0.25 })).toMatchObject({ decision: review, candidateClearsStop: false, confirmedCash: 0 });
    expect(guard({ ...base, suspectedAction: true }).decision).toBe(review);
    expect(guard({ ...base, open: 85 })).toMatchObject({ decision: review, severity: 'warning_corporate_action_gap' });
    expect(guard({ ...base, open: 70 })).toMatchObject({ decision: review, severity: 'critical_spinoff_suspect' });
  });

  test('rejects invalid prices, dates, split terms and mismatched events', () => {
    for (const value of [NaN, Infinity, -1, -Infinity]) {
      for (const key of ['open', 'previousClose', 'stop', 'panelCash']) {
        expect(() => guard({ ...base, [key]: value })).toThrow();
      }
      expect(() => guard({ ...base, distribution: { ...distribution, perShare: value } })).toThrow();
    }
    for (const ratio of [NaN, -1, 0, Infinity, Number.MIN_VALUE]) {
      expect(() => guard({ ...base, split: { ...split, newSharesPerOld: ratio } })).toThrow();
    }
    for (const invalid of [{ date: '2026-02-29' }, { date: '2026-12-28T00:00:00Z' }, { previousDate: base.date },
      { previousDate: '2026-13-01' }, { open: 0 }, { previousClose: 0 }, { symbol: '' },
      { distribution: { ...distribution, ex: base.previousDate } }, { distribution: { ...distribution, symbol: 'XYZ' } },
      { distribution: { ...distribution, payable: '2027-02-30' } }, { distribution: { ...distribution, payable: base.previousDate } },
      { split: { ...split, date: '2026-12-29' } }, { split: { ...split, symbol: 'XYZ' } }]) {
      expect(() => guard({ ...base, ...invalid })).toThrow();
    }
  });
});

const pit = 'data/m03g-pit/';
const htv = 'reports/weekly-momentum/m03h-20261227-235718/';
const output = 'reports/shadow-longterm/spinoff-stop-audit-20261228.json';
const text = (name: string) => readFileSync(name, 'utf8');
const gz = (name: string) => gunzipSync(readFileSync(pit + name + '.gz')).toString();
const digest = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');
const calendar: string[] = JSON.parse(text(pit + 'manifest.json')).calendar;
const rawRun = (id: string): BacktestRunRecord => JSON.parse(text('reports/backtests/weekly-momentum-htv/' + id + '.json'));
const panel = (symbol: string, ex: string) => {
  const segments: number[][][] = JSON.parse(gz('panel/' + symbol.split('.')[0]));
  const start = calendar.indexOf(ex);
  return segments.flat().filter(([index]) => index >= start - 1 && index <= start + 252);
};
let audit: Awaited<ReturnType<typeof buildSpinOffStopAudit>>;
beforeAll(async () => { audit = await buildSpinOffStopAudit(); }, 30000);

describe('frozen evidence', () => {
  test.each([
    [0, 27, 35, 83, 70.8506081004501, -1612.4601137911895, 1818.447],
    [1, 35, 49, 55, 70.85060810045009, -1071.8711597411493, 1204.995],
    [2, 506, 509, 128, 43.8837309, -3300.96384, 3671.04],
  ])('case %d reconciles entry, signal, open execution and rights', (i, entryId, exitId, qty, stop, pnl, net) => {
    const c = audit.cases[i], run = rawRun(c.runId), exit = run.trades[exitId - 1], entry = run.trades[entryId - 1];
    const [previous, bar, ...after] = panel(c.symbol, c.ex);
    expect(c.mode).toBe(DIAGNOSTIC);
    expect(c.exit).toMatchObject(exit);
    expect(c.entry).toMatchObject(entry);
    expect(c.exit).toMatchObject({ id: exitId, side: 'sell', quantity: qty, reason: 'stop_loss', realizedPnl: pnl });
    expect(c.costBasis).toBe(qty * entry.fillPrice + entry.commission);
    expect(c.stop).toBe(stop);
    expect(c.signal.level.price).toBe(entry.fillPrice * (1 - 18 / 100));
    expect(c.previousClose).toBe(previous[4]);
    expect([c.bar.open, c.bar.high, c.bar.low, c.bar.close]).toEqual(bar.slice(1, 5));
    expect(exit.fillPrice).toBe(bar[1] * 0.9995);
    expect(exit.commission).toBe(5);
    expect(c.proceeds - c.costBasis).toBe(pnl);
    const flow = run.incomeLedger!.find(d => d.symbol === c.symbol && d.ex === c.ex)!;
    expect(c.imputed).toMatchObject({ ...flow, net, source: 'estimate45', evidence: [], confirmed: false });
    expect(c.imputed.perShare).toBe(bar[7]);
    expect(Date.parse(flow.payable) - Date.parse(c.ex)).toBe(45 * 86400000);
    expect(text(htv + 'unconfirmed.csv').split(/\r?\n/)[c.imputed.evidenceRow! - 1])
      .toBe([c.symbol.split('.')[0], c.ex, bar[7], '[]'].join(','));
    expect(text(htv + 'income.csv').split(/\r?\n/)[c.imputed.sourceRow! - 1])
      .toBe([c.ex, c.symbol, flow.payable, bar[7], 'estimate45'].join(','));
    expect(c.combinedEconomicPnl).toBe(pnl + net);
    expect(c.guard).toMatchObject({ decision: review, confirmedCash: 0, candidateClearsStop: true });
    expect(c.panelComparison.exDate).toEqual({ lowBreached: true, closeBreached: true,
      adjustedLowBreached: false, adjustedCloseBreached: false });
    for (const w of c.panelComparison.following) {
      const bars = after.slice(0, w.through);
      expect(w.unadjusted.low.count).toBe(bars.filter(b => b[3] <= stop).length);
      expect(w.unadjusted.close.count).toBe(bars.filter(b => b[4] <= stop).length);
      expect(Math.min(...bars.map(b => b[3]))).toBeGreaterThan(stop - bar[7]);
      expect([w.adjusted.close.count, w.adjusted.low.count]).toEqual([0, 0]);
    }
  });

  test('Yahoo and wiki are distinct, with the same claim on both sides of a timing comparison', () => {
    const yahoo = JSON.parse(gz('yahoo/MO')).chart.result[0].events.dividends;
    for (const c of audit.cases) {
      const row = gz('wiki/' + c.symbol.split('.')[0]).split(/\r?\n/).find(line => line.startsWith(c.ex + ','))!;
      const wiki = Number(row.split(',')[6]);
      if (c.symbol === 'TYC.US') {
        expect([wiki, c.imputed.perShare, c.wikiSensitivity]).toEqual([28.68, 28.68, null]);
        continue;
      }
      expect(yahoo[c.exit.timestamp].amount).toBe(21.909);
      expect(c.imputed.perShare).toBe(21.909);
      expect(wiki).toBe(22.565546865672);
      expect(c.wikiSensitivity).toMatchObject({ mode: DIAGNOSTIC, perShare: wiki, wikiMinusYahooPerShare: 0.656546865672,
        wikiMinusYahooNet: c.sleeve === 'HG' ? 54.493389850776 : 36.11007761196, openPlusDistribution: c.bar.open + wiki });
      expect(c.wikiSensitivity!.combinedEconomicPnl).toBeCloseTo(c.exit.realizedPnl + wiki * c.exit.quantity, 9);
      expect(c.path.every(p => p.sharedExClaim.timingDelta === 0)).toBe(true);
    }
  });
});

describe('isolated timing arithmetic', () => {
  test('all 15 endpoints recompute from panel, cash entitlement dates and raw H.15 observations', () => {
    const yields = text('public/data/h15-3m-20261217.csv').trim().split(/\r?\n/).slice(1)
      .map(line => line.split(','));
    for (const c of audit.cases) {
      const [, bar, ...after] = panel(c.symbol, c.ex);
      expect(c.path.map(p => p.offset)).toEqual([5, 20, 63, 126, 252]);
      const qty = c.exit.quantity, proceeds = c.exit.fillPrice * qty - c.exit.commission;
      let sweep = proceeds, reinvested = bar[4] / bar[1], interest = 0, claims = 0;
      for (const [i, b] of after.entries()) {
        const date = calendar[b[0]], prior = calendar[b[0] - 1];
        const quote = yields[yields.findIndex(([d]) => d >= prior) - 2];
        const factor = Math.max(0, Number(quote[1]) - 0.35) * (Date.parse(date) - Date.parse(prior)) / 86400000 / 36500;
        sweep *= 1 + factor;
        const paid = c.postExitDistributions.filter(d => d.payable <= prior).reduce((a, d) => a + d.net, 0);
        interest += (paid + interest) * factor;
        reinvested *= (b[4] + b[7]) / (i ? after[i - 1][4] : bar[4]);
        claims += b[7] * qty;
        const p = c.path.find(row => row.offset === i + 1);
        if (!p) continue;
        expect(p.date).toBe(date);
        expect(p.cash0).toBe(proceeds);
        expect(p.cashSweep).toBeCloseTo(sweep, 8);
        expect(p.includingEstimates.chainedTrPct).toBeCloseTo((reinvested - 1) * 100, 10);
        expect(p.includingEstimates.fixedSharesTrPct).toBeCloseTo(((qty * b[4] + claims) / (qty * bar[1]) - 1) * 100, 10);
        expect(p.includingEstimates.interest).toBeCloseTo(interest, 10);
        expect(p.confirmedNet + p.unconfirmedNet).toBeCloseTo(claims, 9);
        expect(p.confirmedOnly.nav).toBeCloseTo(qty * b[4] + p.confirmedNet, 9);
        const net = qty * b[4] * 0.9995 - 5 + claims;
        expect(p.includingEstimates.netVsCash0).toBeCloseTo(net - proceeds, 9);
        expect(p.includingEstimates.netVsSweep).toBeCloseTo(net + interest - sweep, 8);
      }
    }
    const [mo, , tyc] = audit.cases;
    expect(mo.path[4].unconfirmedNet).toBeCloseTo(51.06 * 83, 8);
    expect(mo.path[4].confirmedOnly.chainedTrPct).toBeCloseTo(-65.7277702913, 8);
    expect(mo.path[4].includingEstimates.chainedTrPct).toBeCloseTo(13.0983553402, 8);
    expect(tyc.path[1].includingEstimates.receivable).toBeCloseTo(19.2, 8);
    expect(tyc.path[1].confirmedOnly.receivable).toBe(0);
    expect(tyc.path[2].includingEstimates.paid).toBeCloseTo(19.2, 8);
  });

  test('independently overlay each daily position and cash delta on the original, then rebalance', async () => {
    const spy = text(htv + 'benchmark-daily.csv').trim().split(/\r?\n/).slice(1)
      .map(line => { const [date, tr] = line.split(','); return { date, equity: Number(tr) }; });
    const rates = await loadH15RatesForDates(spy.map(p => p.date));
    const { metrics } = audit.baseline;
    expect(metrics.balanced.endEquity).toBe(615179.888855756);
    for (const c of audit.cases) {
      const run = rawRun(c.runId), bars = panel(c.symbol, c.ex).slice(1);
      // All original balances are nonnegative. Incremental deficits are clamped only for the sweep.
      expect(audit.baseline.accounting[c.sleeve].deficitSessions).toBe(0);
      const cash = reconstructIdleCashFromRun(run).idleCashSeries;
      const start = spy.findIndex(p => p.date === c.ex);
      expect(c.substitutions.filter(s => s.incrementalIncome === 'panel_including_estimates')
        .map(s => s.sale.offset)).toEqual([0, 5, 20, 63]);
      for (const s of c.substitutions) {
        expect(s.mode).toBe(DIAGNOSTIC);
        const qty = c.exit.quantity, end = start + s.sale.offset;
        const added = c.postExitDistributions.filter(d => d.ex <= spy[end].date &&
          (d.confirmed || s.incrementalIncome === 'panel_including_estimates'));
        const proceeds = bars[s.sale.offset][4] * 0.9995 * qty - 5;
        const balances = cash.slice();
        const curve = run.equityCurve.map(({ date, equity }, i) => {
          if (i < start) return { date, equity };
          const received = added.filter(d => d.payable <= date).reduce((a, d) => a + d.net, 0);
          const due = added.filter(d => d.ex <= date && d.payable > date).reduce((a, d) => a + d.net, 0);
          const cashChange = (i < end ? 0 : proceeds) + received - c.proceeds;
          balances[i] += cashChange;
          const position = i < end ? qty * bars[i - start][4] : 0;
          return { date, equity: equity + position + cashChange + due };
        });
        expect(s.idleCash.deficitSessions).toBe(balances.filter(n => n < 0).length);
        expect(s.idleCash.minCash).toBeCloseTo(Math.min(...balances), 7);
        expect(s.idleCash.floorTriggered).toBe(s.sale.offset > 0);
        const swept = applyCashSweepOverlay(curve, balances.map(n => Math.max(n, 0)), rates).sweptCurve;
        const verify = (key: keyof typeof metrics, series: typeof spy) => {
          const m = computePortfolioMetrics(series, rates), ref = metrics[key], delta = s.delta[key];
          expect(delta.endEquityUsd).toBeCloseTo(m.endEquity - ref.endEquity, 6);
          expect(delta.cagrBp).toBeCloseTo(100 * (m.cagrPct - ref.cagrPct), 8);
          expect(delta.maxDrawdownBp).toBeCloseTo(100 * (m.maxDrawdownPct - ref.maxDrawdownPct), 8);
          expect(delta.excessSharpe).toBeCloseTo(m.excessSharpe - ref.excessSharpe, 10);
        };
        verify(c.sleeve, curve);
        verify(c.sleeve === 'HG' ? 'HGsweep' : 'H1sweep', swept);
        if (c.sleeve === 'H1') verify('balanced', buildBalancedPortfolioCurve(spy, swept).curve);
        else expect(Object.values(s.delta.balanced)).toEqual([0, 0, 0, 0]);
      }
    }
  }, 30000);
});

describe('offline deterministic CLI', () => {
  const cli = (...args: string[]) => spawnSync(process.execPath, ['-r', require.resolve('ts-node/register/transpile-only'),
    'src/scripts/shadow-longterm-spinoff-stop-audit.ts', ...args], { encoding: 'utf8', timeout: 30000 });

  test('rebuilds exactly from pinned files and leaves existing evidence in place', async () => {
    expect(audit).toMatchObject({ mode: DIAGNOSTIC, trialsSpent: 0, matchesTrackA: true, forwardLedgerWritten: false,
      cronEnabled: false, liveOrdersEnabled: false });
    for (const [file, expected] of Object.entries(audit.inputsSha256)) expect(digest(file)).toBe(expected);
    const json = text(output), mtime = statSync(output).mtimeMs;
    expect(serializeAudit(audit)).toBe(json);
    expect(serializeAudit(await buildSpinOffStopAudit())).toBe(json);
    const child = cli();
    expect(child.stderr).toBe('');
    expect(child.status).toBe(0);
    expect(JSON.parse(child.stdout)).toMatchObject({ file: output, sha256: digest(output), trialsSpent: 0 });
    expect(text(output)).toBe(json);
    expect(statSync(output).mtimeMs).toBe(mtime);
  }, 60000);

  test('rejects a path outside the fixed output and unrelated CLI flags', () => {
    for (const args of [['--out', 'reports/shadow-longterm/../escape.json'], ['--unknown']]) {
      const result = cli(...args);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('Only the fixed audit path is allowed');
    }
  }, 30000);
});
