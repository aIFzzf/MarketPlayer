import { createHash } from 'node:crypto';
import {
  copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { publishSessionReport, reportPath } from '../src/scripts/shadow-longterm-forward-session';
import { CashSweepLedger } from '../src/services/quant/cash-sweep';
import { loadForwardLedger } from '../src/services/quant/forward-paper-ledger';
import { laggedRates } from '../src/services/quant/momentum-cash';
import { buildForwardSession } from '../src/services/quant/shadow-longterm-forward-session';
import { crossCheckDualSourceQuotes, syncForwardLedgerEntry } from '../src/services/quant/shadow-longterm-forward-sync';
import { loadVerifiedForwardRates } from '../src/services/quant/shadow-longterm-rates';

const folder = 'reports/weekly-momentum/m03h-20261227-235718';
const manifest = folder + '/forward-first.json';
const ledgerPath = 'reports/long-term-track-a/forward-ledger.json';
const session = '2026-12-28';
const closeTime = '2026-12-28T21:00:00.000Z';
const balancedId = 'balanced-20spy-80h1';
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const original = readFileSync(ledgerPath);
const first = JSON.parse(readFileSync(manifest, 'utf8'));
let report: Awaited<ReturnType<typeof buildForwardSession>>;
let temp: string;

beforeAll(async () => { report = await buildForwardSession(); });
beforeEach(() => { temp = mkdtempSync(path.join(os.tmpdir(), 'shadow-forward-session-')); });
afterEach(() => { rmSync(temp, { recursive: true, force: true }); });
afterAll(() => { expect(readFileSync(ledgerPath)).toEqual(original); });

test('reproduces the complete immutable report and pins each input, including compressed bytes in manifest order', async () => {
  const bytes = readFileSync(reportPath);
  expect(Buffer.from(JSON.stringify(report, null, 2) + '\n')).toEqual(bytes);
  expect(await buildForwardSession()).toEqual(report);
  expect(report).toMatchObject({ trialsSpent: 0, cronEnabled: false, liveOrdersEnabled: false, session });
  expect(Object.keys(report.inputSha256)).toHaveLength(13);
  for (const [file, hash] of Object.entries(report.inputSha256)) expect(sha(readFileSync(file))).toBe(hash);
  expect(report.inputSha256[folder + '/forward-start.json']).toBe(first.startHash);
  for (const symbol of ['SHY', 'SPY']) {
    expect(['1mo', '3mo'].map(w => report.inputSha256[folder + '/forward-quotes/' + symbol + '-' + w + '.json.gz']))
      .toEqual(first.hashes[symbol]);
  }
});

test('both windows closed at 16:00 EST, with no new events and identical OHLCV but no independent vendor', () => {
  const audit = report.quoteAudit;
  expect(audit).toMatchObject({
    verifiedHashes: 4, maxAbsVolumeDiffPct: 0,
    corporateActions: { afterExclusive: '2026-12-24', throughInclusive: session, exDividends: 0, splits: 0 },
    crossCheck: {
      check: {
        primarySource: 'yahoo_1mo', secondarySource: 'yahoo_3mo', symbolsChecked: ['SHY', 'SPY'],
        status: 'pending_secondary', checkedAt: closeTime, maxAbsDiffPct: 0,
      },
      details: {
        independentProvider: false, comparedSymbols: 2, maxAbsOhlcDiffPct: 0, maxOhlcDiffPct: 0,
        failOnVolumeMismatch: false, ohlcDifferences: [], volumeDifferences: [],
      },
    },
  });
  for (const q of audit.quotes) {
    const shy = q.symbol === 'SHY';
    expect(q).toMatchObject({
      regularMarketTime: closeTime, regularEnd: closeTime, timezone: 'EST',
      prevClose: shy ? 81.12999725341797 : 740.22998046875,
      bar: { close: shy ? 81.12000274658203 : 738.5800170898438, volume: shy ? 3766161 : 37379774 },
    });
    expect(q.dividendDates).toContain('2026-12-18');
    expect(q.splitDates).toEqual([]);
  }
  const benchmark = audit.spyBenchmark;
  expect(benchmark).toMatchObject({
    matchesFrozenClose: false, status: 'pending_review', receivablePerShare: 2.337,
    forwardPrevClose: 740.22998046875, frozenClose: 740.2100219726562, revisionUsd: 0.01995849609375,
  });
  expect(benchmark.impliedClose).toBeCloseTo(benchmark.frozenClose, 10);
  expect(report.entry.anomalies.join(' ')).toMatch(/SPY prior close differs/);
});

test('HG and H1 reconcile at raw precision, with exactly one lagged Actual/365 step over four days', async () => {
  const { rows } = await loadVerifiedForwardRates();
  const cashRate = laggedRates(['2026-12-24', session], rows)[1]!;
  expect(cashRate).toEqual({ asOf: '2026-12-16', yieldPct: 4.39, days: 4 });
  expect(report.cashSweep).toMatchObject({ spreadBps: 35, netYieldPct: 4.04, priorAccrued: 0 });
  expect(report.cashSweep.expiry.checks[0]).toMatchObject({ status: 'pass', lagDays: 8, intervalDays: 4 });
  for (const id of ['HG', 'H1'] as const) {
    const { snapshot, change, returnPct, absDiff } = report.accounts[id];
    expect({ nav: snapshot.pureNav, change, returnPct }).toEqual(first.results[id]);
    expect(absDiff).toEqual({ pureNav: 0, change: 0, returnPct: 0 });
    expect(report.entry.snapshots[id]).toEqual(snapshot);
  }
  expect(report.entry.cashSweepAccruals.map(a => a.baseCash))
    .toEqual([563407.5766706518, 455469.0033363983, 472360.26876455994]);
  for (const a of report.entry.cashSweepAccruals) {
    const sweep = new CashSweepLedger().step({ date: session, cashRate }, a.baseCash);
    expect(a.amount).toBe(a.baseCash * 4.04 * 4 / 36500);
    expect(a.amount).toBe(sweep.dailyAmount);
    expect(a.cumulativeInterest).toBe(sweep.cumulativeInterest);
    const s = report.entry.snapshots[a.accountId];
    expect(s.sweptNav).toBe(s.pureNav + a.amount);
    expect(s.sweepCumulativeInterest).toBe(a.amount);
  }
});

test('both SPY initializations and the 5 bp sensitivity reconcile without sweeping invested capital twice', () => {
  const { opening, anchor_literal_close_entry: a, track_a_balanced_tr_anchor: b, aMinusB } = report.balanced;
  const h1 = report.accounts.H1;
  const budget = 0.2 * h1.openingNav;
  const spy = 738.5800170898438;
  const shy = 81.12000274658203;
  expect(opening.positions['SPY.US']).toEqual({ quantity: 0, close: 0 });
  expect(a.passive.positions['SPY.US']).toEqual({ quantity: budget / spy, close: spy });
  expect(a.passive.cash).toBe(opening.cash - budget);
  expect(a.passive.pureNav).toBe(opening.cash + 832.8000000000001 * shy);
  expect(a.passive.accrual.amount).toBe(209.132655979049);
  expect(a.feeSensitivity.feeUsd).toBe(budget * 5 / 10000);
  expect(a.feeSensitivity.cash).toBe(a.passive.cash - a.feeSensitivity.feeUsd);
  expect(a.feeSensitivity.positions).toEqual(a.passive.positions);
  expect(a.feeSensitivity.accrual).toEqual(a.passive.accrual);
  expect(b.positions['SPY.US']).toEqual({ quantity: budget / 740.22998046875, close: spy });
  expect(b.accrual.baseCash).toBe(0.8 * h1.snapshot.cash);
  expect(b.accrual.amount).toBe(b.accrual.baseCash * 4.04 * 4 / 36500);
  expect(b.accrual.amount).toBeCloseTo(0.8 * h1.accrual.amount, 10);
  expect(b.pureNav).toBeCloseTo(0.8 * h1.snapshot.pureNav + budget * (spy / 740.22998046875), 8);
  expect(b.curve).toEqual({ pureNav: b.pureNav, sweptNav: b.sweptNav });
  for (const variant of [a.passive, a.feeSensitivity, b]) {
    expect(variant.positions.SHY).toEqual({ quantity: 0.8 * 1041, close: shy });
    expect(variant.sweptNav).toBe(variant.pureNav + variant.accrual.amount);
    expect(variant.returnPct).toBe((variant.pureNav - opening.pureNav) / opening.pureNav * 100);
    expect(variant.sweptReturnPct).toBe((variant.sweptNav - opening.pureNav) / opening.pureNav * 100);
  }
  for (const key of ['passive', 'feeSensitivity'] as const) {
    const delta = aMinusB[key];
    expect(delta.pureUsd).toBe(a[key].pureNav - b.pureNav);
    expect(delta.sweptUsd).toBe(a[key].sweptNav - b.sweptNav);
    expect(delta.pureBps).toBe(delta.pureUsd / opening.pureNav * 10000);
    expect(delta.sweptBps).toBe(delta.sweptUsd / opening.pureNav * 10000);
    expect(delta.sweptUsd).toBeCloseTo(delta.spyMoveAvoidedUsd + delta.interestUsd - a[key].feeUsd, 8);
  }
  expect(aMinusB.passive.sweptUsd).toBeCloseTo(288.506641867, 8);
  expect(aMinusB.passive.sweptBps - aMinusB.feeSensitivity.sweptBps).toBeCloseTo(1, 10);
  expect(report.entry.snapshots[balancedId]).toEqual({
    cash: a.passive.cash, positions: a.passive.positions, receivables: 0, pureNav: a.passive.pureNav,
    sweepCumulativeInterest: a.passive.accrual.amount, sweptNav: a.passive.sweptNav,
  });
});

test('December 29 throws at lag 12 and needs two more observations in the eligible window', async () => {
  const { rows } = await loadVerifiedForwardRates();
  const next = () => laggedRates([session, '2026-12-29'], rows);
  expect(next).toThrow(/Stale or missing Treasury input 2026-12-29/);
  expect(report.cashSweep.expiry).toMatchObject({
    firstFailureDate: '2026-12-29', minAdditionalObsRequiredForFirstFailure: 2,
    requiredWindowForFirstFailure: { afterExclusive: '2026-12-17', beforeExclusive: session },
  });
  expect(report.cashSweep.expiry.checks[1]).toMatchObject({ status: 'throw', lagDays: 12 });
  rows.push({ date: '2026-12-18', yieldPct: 4.4 });
  expect(next).toThrow(/Stale/);
  rows.push({ date: '2026-12-21', yieldPct: 4.4 });
  expect(next()[1]?.asOf).toBe('2026-12-18');
});

test('production dry-run stays read-only, shadow append is idempotent and independent verification can upgrade it', () => {
  const { entry } = report;
  expect(entry).toMatchObject({
    date: session, recordedAt: closeTime, signals: [], fills: [], dividends: [], isMonthEnd: false,
    rebalanceTriggeredStrict: false, rebalanceTriggeredDriftBand: false, dualSourceCheck: { status: 'pending_secondary' },
  });
  expect(entry.anomalies.join(' ')).toContain('anchor_literal_close_entry');
  expect(entry.anomalies.join(' ')).toContain('pending_secondary');
  expect(report.dryRun).toEqual(syncForwardLedgerEntry({ ledgerPath, entry, dryRun: true }));
  expect(report.dryRun).toMatchObject({ action: 'would_append', dryRun: true, mutated: false, entryCount: 1 });
  expect(loadForwardLedger(ledgerPath).entries).toEqual([]);
  const copy = path.join(temp, 'shadow.json');
  copyFileSync(ledgerPath, copy);
  const options = { ledgerPath: copy, dryRun: false };
  expect(syncForwardLedgerEntry({ ...options, entry })).toMatchObject({ action: 'appended', mutated: true, entryCount: 1 });
  expect(loadForwardLedger(copy).entries).toEqual([entry]);
  const appended = readFileSync(copy);
  expect(syncForwardLedgerEntry({ ...options, entry })).toMatchObject({ action: 'already_recorded_noop', mutated: false });
  const conflict = { ...entry, anomalies: ['different'] };
  expect(() => syncForwardLedgerEntry({ ...options, entry: conflict })).toThrow(/Idempotency conflict/);
  expect(readFileSync(copy)).toEqual(appended);
  const bars = Object.fromEntries(report.quoteAudit.quotes.filter(q => q.window === '1mo').map(q => [q.symbol, q.bar]));
  // A simulated independent feed exercises the update path on this temporary copy alone.
  const { check } = crossCheckDualSourceQuotes({
    symbols: ['SHY', 'SPY'], primarySource: 'yahoo_1mo', primaryQuotes: bars,
    secondarySource: 'stooq_fixture', secondaryQuotes: structuredClone(bars), checkedAt: closeTime,
  });
  expect(check.status).toBe('verified');
  const update = { ...options, dualSourceUpdate: { date: session, check } };
  expect(syncForwardLedgerEntry(update).action).toBe('dual_source_updated');
  expect(syncForwardLedgerEntry(update).action).toBe('dual_source_noop');
  expect(loadForwardLedger(copy).entries).toEqual([{ ...entry, dualSourceCheck: check }]);
  expect(readFileSync(ledgerPath)).toEqual(original);
});

describe('rejects corrupt evidence before preview', () => {
  const quotePath = folder + '/forward-quotes/SHY-1mo.json.gz';
  const local = (file: string) => path.join(temp, file);
  beforeEach(() => {
    for (const file of Object.keys(report.inputSha256)) {
      // Negative cases must all fail before dry-run needs the two large run files.
      if (file.startsWith('reports/backtests/')) continue;
      mkdirSync(path.dirname(local(file)), { recursive: true });
      copyFileSync(file, local(file));
    }
  });

  test.each([quotePath, folder + '/forward-start.json', 'public/data/h15-3m-20261217.csv', folder + '/benchmark-daily.csv'])(
    'tampering with %s breaks its SHA-256 pin', async file => {
      writeFileSync(local(file), Buffer.concat([readFileSync(file), Buffer.from(' ')]));
      await expect(buildForwardSession(temp)).rejects.toThrow(/SHA-256 mismatch/);
    },
  );

  test.each(['nav', 'change', 'returnPct'])('a mismatched forward-first H1 %s fails reconciliation', async field => {
    const copy = structuredClone(first);
    copy.results.H1[field] += 0.01;
    writeFileSync(local(manifest), JSON.stringify(copy));
    await expect(buildForwardSession(temp)).rejects.toThrow(/H1 forward-first mismatch/);
  });

  test('an out-of-order session is rejected', async () => {
    writeFileSync(local(manifest), JSON.stringify({ ...first, session: '2026-12-23' }));
    await expect(buildForwardSession(temp)).rejects.toThrow(/Out-of-order/);
  });

  test('a semantically identical but replaced manifest cannot authorize new input digests', async () => {
    writeFileSync(local(manifest), JSON.stringify(first));
    await expect(buildForwardSession(temp)).rejects.toThrow(/forward-first.json SHA-256 mismatch/);
  });

  interface FixtureChart {
    meta: { regularMarketTime: number };
    timestamp: number[];
    indicators: { quote: Array<{ volume: number[]; high: number[]; close: number[] }> };
    events: Record<string, Record<string, { date: number }>>;
  }
  const eventTime = Date.parse(session + 'T14:30:00Z') / 1000;
  const cases: Array<[string, (value: FixtureChart) => void, RegExp]> = [
    ['pre-close', q => q.meta.regularMarketTime--, /Pre-close/],
    ['missing session bar', q => q.timestamp.pop(), /Missing 2026-12-28 bar/],
    ['duplicate bar', q => q.timestamp.push(eventTime), /duplicate Yahoo bar/],
    ['wrong prior price', q => q.indicators.quote[0].close[q.timestamp.length - 2]++, /anchor close mismatch/],
    ['one-share volume difference', q => q.indicators.quote[0].volume[q.timestamp.length - 1]++, /OHLCV mismatch/],
    ['OHLC difference', q => q.indicators.quote[0].high[q.timestamp.length - 1]++, /OHLCV mismatch/],
    ['ex-dividend', q => q.events.dividends[eventTime] = { date: eventTime }, /Unverified dividends/],
    ['split', q => q.events.splits = { [eventTime]: { date: eventTime } }, /Unverified dividends or splits/],
    ['weekend split', q => {
      const weekend = eventTime - 86400;
      q.events.splits = { [weekend]: { date: weekend } };
    }, /Unverified dividends or splits/],
    ['missing events evidence', q => Reflect.deleteProperty(q, 'events'), /Missing Yahoo events/],
  ];
  test.each(cases)('%s fails even with a recomputed archive digest', async (_label, corrupt, expected) => {
    const yahoo = JSON.parse(gunzipSync(readFileSync(quotePath)).toString('utf8'));
    corrupt(yahoo.chart.result[0]);
    const bytes = gzipSync(JSON.stringify(yahoo));
    const copy = structuredClone(first);
    copy.hashes.SHY[0] = sha(bytes);
    writeFileSync(local(quotePath), bytes);
    writeFileSync(local(manifest), JSON.stringify(copy));
    await expect(buildForwardSession(temp)).rejects.toThrow(expected);
  });
});

test('publishing creates one file, preserves identical bytes and refuses overwrite or a different destination', () => {
  const target = path.join(temp, reportPath);
  mkdirSync(path.dirname(target), { recursive: true });
  const bytes = readFileSync(reportPath);
  expect(publishSessionReport(bytes, reportPath, temp)).toBe('created');
  const before = statSync(target, { bigint: true });
  expect(publishSessionReport(bytes, target, temp)).toBe('unchanged');
  expect(() => publishSessionReport(Buffer.from('different'), reportPath, temp)).toThrow(/differs/);
  for (const other of ['reports/shadow-longterm/../escape', 'reports/shadow-longterm/other.json', ledgerPath]) {
    expect(() => publishSessionReport(bytes, other, temp)).toThrow(/Only --out/);
  }
  expect(statSync(target, { bigint: true })).toMatchObject({ ino: before.ino, mtimeNs: before.mtimeNs });
  expect(readFileSync(target)).toEqual(bytes);
  expect(readdirSync(path.dirname(target))).toEqual([path.basename(target)]);
});

test.each(['reports', 'reports/shadow-longterm', reportPath])('rejects symlink at %s', file => {
  const target = path.join(temp, file);
  mkdirSync(path.dirname(target), { recursive: true });
  const other = path.join(temp, 'other');
  if (file === reportPath) writeFileSync(other, 'original');
  else mkdirSync(other);
  symlinkSync(other, target);
  expect(() => publishSessionReport(Buffer.from('replacement'), reportPath, temp)).toThrow(/symlink/);
  if (file === reportPath) expect(readFileSync(other, 'utf8')).toBe('original');
  else expect(readdirSync(other)).toEqual([]);
});
