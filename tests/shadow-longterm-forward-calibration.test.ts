import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { publishCalibrationReport, reportPath } from '../src/scripts/shadow-longterm-forward-calibration';
import { laggedRates } from '../src/services/quant/momentum-cash';
import { auditRawRateWindow, buildForwardCalibration } from '../src/services/quant/shadow-longterm-forward-calibration';
import { crossCheckDualSourceQuotes, syncForwardLedgerEntry } from '../src/services/quant/shadow-longterm-forward-sync';
import { loadVerifiedForwardRates } from '../src/services/quant/shadow-longterm-rates';

const rates = 'data/backtest-bars/htv-forward/20261229/';
const folder = 'reports/weekly-momentum/m03h-20261227-235718/';
const daily = folder + 'forward-daily/2026-12-28/';
const ledger = 'reports/long-term-track-a/forward-ledger.json';
const ledgerHash = '94c48eac5f2d06ca451384897ad91debc39f16a6c234cb5ea0ef44e5ef635691';
const sessionFile = 'reports/shadow-longterm/forward-session-20261228.json';
const calibrationFile = 'reports/shadow-longterm/calibration-20261229-h15.json';
const crossFile = 'reports/shadow-longterm/forward-crosscheck-20261228.json';
const supplementPath = rates + 'h15-3m-20261224.csv';
const json = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const old = json(sessionFile);
const originalLedger = fs.readFileSync(ledger);
let report: Awaited<ReturnType<typeof buildForwardCalibration>>;

beforeAll(async () => { report = await buildForwardCalibration(); });
afterEach(() => { jest.restoreAllMocks(); });
afterAll(() => {
  expect(fs.readFileSync(ledger)).toEqual(originalLedger);
  expect(hash(fs.readFileSync(sessionFile))).toBe('a3b79d9c95bfc060fd1de0e8dcff45a56ece8aca19fcf720b3ba68cd6c55b361');
});

test('rebuilds the identical report from 22 hashed inputs and never overwrites existing evidence', async () => {
  const bytes = fs.readFileSync(reportPath);
  expect(bytes.toString()).toBe(JSON.stringify(report, null, 2) + '\n');
  expect(await buildForwardCalibration()).toEqual(report);
  expect(Object.keys(report.inputSha256)).toHaveLength(22);
  for (const [file, sha] of Object.entries(report.inputSha256)) expect(hash(fs.readFileSync(file))).toBe(sha);
  const write = jest.spyOn(fs, 'writeFileSync').mockImplementation(() => { throw new Error('Unexpected write'); });
  expect(publishCalibrationReport(bytes)).toBe('unchanged');
  expect(() => publishCalibrationReport(Buffer.from('different'))).toThrow(/differs/);
  expect(write).not.toHaveBeenCalled();
});

test('pins both gzip containers and checks each decompressed CSV against the provenance digest', () => {
  const provenance = json(rates + 'provenance.json');
  const { archives, common, treasuryOnlyExcluded, missingDates } = report.rawRateAudit;
  expect(archives.map(a => a.compressedSha256)).toEqual([
    '4c9e293d9aee8540aad22d0fb1bab44e68139ac9329cf5d17bf76e57d6a6b4fa',
    '164962323703964c43e72e328873fd3237a31180b57771316659e8156e00a008',
  ]);
  for (const a of archives) {
    const bytes = fs.readFileSync(a.file);
    expect(hash(bytes)).toBe(a.compressedSha256);
    expect(hash(gunzipSync(bytes))).toBe(a.decompressedSha256);
    expect(a.decompressedSha256).toBe(provenance[path.basename(a.file, '.gz')].sha256);
    expect(a.provenanceSha256).toBe(a.decompressedSha256);
    expect(a.compressedSha256).not.toBe(a.provenanceSha256);
  }
  const dates = [14, 15, 16, 17, 18, 21, 22, 23, 24].map(d => '2026-12-' + d);
  const yields = [4.39, 4.39, 4.39, 4.40, 4.42, 4.45, 4.45, 4.46, 4.46];
  expect(common).toEqual(dates.map((date, i) => ({ date, h15Pct: yields[i], treasuryPct: yields[i], absDiffPctPts: 0 })));
  expect(missingDates).toEqual(['2026-12-25']);
  expect(treasuryOnlyExcluded).toEqual({ '2026-12-28': 4.50 });
  expect(report.supplement).toMatchObject({ addedCount: 5, sha256: provenance.supplementSha256, format: 'h15' });
  expect(report.supplement.overlaps).toEqual(dates.slice(0, 4).map((date, i) => ({
    date, frozenPct: yields[i], supplementalPct: yields[i], absDiffPctPts: 0,
  })));
  const external = json(calibrationFile);
  expect(report.frozenH15).toEqual(external.frozenH15);
  expect(report.supplement).toEqual(external.supplement);
  expect(report.ledgerAudit.readiness).toEqual(external.forwardLedgerReadiness);
});

test('the calendar skips both holidays and two observations strictly before Jan 4 are necessary', async () => {
  const expiry = report.h15ExpiryAudit;
  expect(expiry.checks.slice(0, 5)).toEqual(json(calibrationFile).h15ExpiryAudit.checks);
  expect(expiry.checks.map(c => c.date)).toEqual([
    '2026-12-24', '2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31',
    '2027-01-04', '2027-01-05', '2027-01-06', '2027-01-07', '2027-01-08',
  ]);
  expect(expiry.checks.map(c => c.lagDays)).toEqual([2, 2, 5, 6, 7, 8, 12, 13, 14, 15]);
  expect(expiry.checks.map(c => c.status)).toEqual([...Array(6).fill('pass'), ...Array(4).fill('throw')]);
  expect(expiry).toMatchObject({
    firstFailureDate: '2027-01-05', minAdditionalObsRequiredForFirstFailure: 2,
    requiredWindowForFirstFailure: { afterExclusive: '2026-12-24', beforeExclusive: '2027-01-04' },
  });
  const { rows } = await loadVerifiedForwardRates({ supplementPath });
  expect(rows.at(-1)).toEqual({ date: '2026-12-24', yieldPct: 4.46 });
  const probe = (...dates: string[]) => laggedRates(['2027-01-04', '2027-01-05'],
    rows.concat(dates.map(date => ({ date, yieldPct: 4.5 }))))[1];
  expect(() => probe('2026-12-28')).toThrow(/Stale/);
  expect(() => probe('2026-12-28', '2027-01-04')).toThrow(/Stale/);
  expect(probe('2026-12-28', '2026-12-31')?.asOf).toBe('2026-12-28');
});

test('re-extracts both Yahoo windows and reconciles each independently to the archived S&P bars', () => {
  const first = json(folder + 'forward-first.json');
  const mark = json(daily + 'mark.json');
  const secondary = json(daily + 'secondary.json');
  const cross = json(crossFile);
  const { dualSourceCheck, details, priorCloses, spyBenchmark } = report.quoteAudit;
  expect(dualSourceCheck).toMatchObject({ status: 'verified', maxAbsDiffPct: 0.01232928253502487 });
  expect(details).toMatchObject({
    independentProvider: true, comparedSymbols: 2, ohlcMismatches: [], volumeMismatches: [],
    volumeDifferences: [
      { symbol: 'SHY', primary: 3766161, secondary: 3766266, diffPct: 0.0027879849002737803 },
      { symbol: 'SPY', primary: 37379774, secondary: 38207522, diffPct: 2.214427513660195 },
    ],
  });
  for (const reference of [mark, cross]) {
    expect(dualSourceCheck).toEqual(reference.dualSourceCheck);
    expect(details).toEqual(reference.details);
  }
  expect(report.inputSha256[daily + 'secondary.json']).toBe(mark.secondarySha256);
  expect(report.inputSha256[folder + 'forward-first.json']).toBe(mark.parentSha256);
  expect(first.hashes).toEqual(mark.yahooHashes);
  const symbols = ['SHY', 'SPY'];
  for (const [i, window] of ['1mo', '3mo'].entries()) {
    const primaryQuotes = Object.fromEntries(symbols.map(symbol => {
      const bytes = fs.readFileSync(folder + 'forward-quotes/' + symbol + '-' + window + '.json.gz');
      expect(hash(bytes)).toBe(first.hashes[symbol][i]);
      const chart = JSON.parse(gunzipSync(bytes).toString()).chart.result[0];
      const q = chart.indicators.quote[0];
      expect(q.close.at(-2)).toBe(mark.previousClose[symbol]);
      return [symbol, { open: q.open.at(-1), high: q.high.at(-1), low: q.low.at(-1), close: q.close.at(-1), volume: q.volume.at(-1) }];
    }));
    expect(crossCheckDualSourceQuotes({
      symbols, primarySource: 'Yahoo', primaryQuotes, secondarySource: 'S&P Global Market Intelligence',
      secondaryQuotes: Object.fromEntries(symbols.map(s => [s, secondary.sources[s].bars[1]])),
      checkedAt: secondary.checkedAt, maxOhlcDiffPct: 0.1, maxVolumeDiffPct: 5, failOnVolumeMismatch: true,
    })).toEqual({ check: dualSourceCheck, details });
  }
  expect(priorCloses).toMatchObject([
    { symbol: 'SHY', yahoo: 81.12999725341797, secondary: 81.13, frozen: 81.12999725341797, matchesFrozen: true },
    { symbol: 'SPY', yahoo: 740.22998046875, secondary: 740.23, frozen: 740.2100219726562, matchesFrozen: false },
  ]);
  expect(spyBenchmark.impliedClose).toBeCloseTo(spyBenchmark.frozenClose, 10);
  expect(spyBenchmark.revisionUsd).toBe(0.01995849609375);
});

test('four days of +6 bp reprice only the original idle cash for each of the five marks', () => {
  expect(report.cashSweep).toMatchObject({
    spreadBps: 35, priorAccrued: 0, yieldDeltaBps: 6,
    preCalibration: { quoteAsOf: '2026-12-16', yieldPct: 4.39, netYieldPct: 4.04, lagDays: 8, intervalDays: 4 },
    calibrated: { quoteAsOf: '2026-12-22', yieldPct: 4.45, netYieldPct: 4.10, lagDays: 2, intervalDays: 4 },
  });
  const { HG, H1 } = report.accounts;
  const { conventionA: a, conventionB: b } = report.balanced;
  const priorA = old.balanced.anchor_literal_close_entry;
  const priorB = old.balanced.track_a_balanced_tr_anchor;
  const cases = [
    [HG, old.accounts.HG.accrual, old.accounts.HG.snapshot, 563660.7241845531],
    [H1, old.accounts.H1.accrual, old.accounts.H1.snapshot, 540119.5752820207],
    [a.passive, priorA.passive.accrual, priorA.passive, 540129.2456384269],
    [a.feeSensitivity, priorA.feeSensitivity.accrual, priorA.feeSensitivity, 540075.2531053792],
    [b, priorB.accrual, priorB, 539840.028957769],
  ] as const;
  for (const [result, original, prior, expectedNav] of cases) {
    const { preCalibration, calibrated: { accrual, snapshot }, delta, openingNav } = result;
    expect(preCalibration).toEqual({ accrual: original, sweptNav: prior.sweptNav });
    expect(accrual).toMatchObject({
      baseCash: original.baseCash, days: 4, spreadBps: 35, yieldPct: 4.45, asOfRateDate: '2026-12-22',
    });
    expect(accrual.amount).toBeCloseTo(original.baseCash * 0.041 * 4 / 365, 10);
    expect(snapshot).toEqual({
      cash: prior.cash, positions: prior.positions, receivables: prior.receivables, pureNav: prior.pureNav,
      sweepCumulativeInterest: accrual.amount, sweptNav: prior.pureNav + accrual.amount,
    });
    expect(snapshot.sweptNav).toBeCloseTo(expectedNav, 8);
    expect(delta.interestUsd).toBeCloseTo(original.baseCash * 0.0006 * 4 / 365, 10);
    expect(delta.sweptNavUsd).toBe(snapshot.sweptNav - prior.sweptNav);
    expect(delta.sweptNavUsd).toBeCloseTo(delta.interestUsd, 8);
    expect(delta.sweptNavBps).toBe(delta.sweptNavUsd / openingNav * 10000);
  }
});

test('A minus B reconciles to the SPY move, incremental interest and fee. B matches the Track A curve', () => {
  const { conventionA: a, conventionB: b, aMinusB, spyBudget } = report.balanced;
  const h1 = report.accounts.H1.calibrated;
  expect(a.passive.calibrated.accrual.baseCash).toBe(old.balanced.opening.cash);
  expect(a.feeSensitivity.calibrated.accrual).toEqual(a.passive.calibrated.accrual);
  expect(a.feeSensitivity.feeUsd).toBe(spyBudget * 5 / 10000);
  expect(b.calibrated.accrual.baseCash).toBe(0.8 * h1.snapshot.cash);
  expect(b.calibrated.accrual.amount).toBeCloseTo(0.8 * h1.accrual.amount, 10);
  for (const key of ['pureNav', 'sweptNav'] as const) {
    expect(b.curve[key]).toBeCloseTo(b.calibrated.snapshot[key], 8);
    expect(b.curve[key]).toBeCloseTo(0.8 * h1.snapshot[key] + spyBudget * 738.5800170898438 / 740.22998046875, 8);
  }
  for (const key of ['passive', 'feeSensitivity'] as const) {
    const diff = aMinusB[key];
    expect(diff.interestUsd).toBeCloseTo(spyBudget * 0.041 * 4 / 365, 10);
    expect(diff.sweptUsd).toBeCloseTo(diff.spyMoveAvoidedUsd + diff.interestUsd - a[key].feeUsd, 8);
    expect(diff.sweptUsd).toBe(a[key].calibrated.snapshot.sweptNav - b.calibrated.snapshot.sweptNav);
    expect(diff.sweptBps).toBe(diff.sweptUsd / aMinusB.denominatorUsd * 10000);
    expect(diff.sweptUsd - old.balanced.aMinusB[key].sweptUsd).toBeCloseTo(spyBudget * 0.0006 * 4 / 365, 8);
  }
  expect(aMinusB.passive.sweptUsd).toBeCloseTo(289.21668065781705, 8);
  expect(aMinusB.feeSensitivity.sweptUsd).toBeCloseTo(235.2241476101335, 8);
  expect(aMinusB.passive.sweptBps - aMinusB.feeSensitivity.sweptBps).toBeCloseTo(1, 10);
});

test('the verified dry run uses new credits, preserves both P1 decisions and leaves the empty ledger intact', () => {
  const { accounts, balanced, entry, dryRun } = report;
  expect(report).toMatchObject({ trialsSpent: 0, cronEnabled: false, liveOrdersEnabled: false });
  expect(entry).toMatchObject({
    date: '2026-12-28', recordedAt: json(daily + 'secondary.json').checkedAt,
    dualSourceCheck: { status: 'verified' }, signals: [], fills: [], dividends: [],
    isMonthEnd: false, rebalanceTriggeredStrict: false, rebalanceTriggeredDriftBand: false,
  });
  const marks = [accounts.HG.calibrated, accounts.H1.calibrated, balanced.conventionA.passive.calibrated];
  expect(entry.cashSweepAccruals).toEqual(marks.map(m => m.accrual));
  for (const m of marks) expect(entry.snapshots[m.accrual.accountId]).toEqual(m.snapshot);
  expect(entry.anomalies).toEqual(expect.arrayContaining([
    expect.stringMatching(/P1.*convention A.*vs B/), expect.stringMatching(/P1.*SPY.*740.21.*740.23/),
  ]));
  expect(entry.anomalies.join(' ')).not.toMatch(/pending_secondary|stale H.15/);
  expect(report.externalChecks.note).toMatch(/stale 4\.39%.*4\.45%/);
  expect(dryRun).toEqual(syncForwardLedgerEntry({ ledgerPath: ledger, entry, dryRun: true, verifyAnchorRunHashes: true }));
  expect(dryRun).toMatchObject({ dryRun: true, action: 'would_append', entryCount: 1, mutated: false });
  expect(report.ledgerAudit).toMatchObject({ beforeSha256: ledgerHash, afterSha256: ledgerHash, unchanged: true });
  expect(hash(fs.readFileSync(ledger))).toBe(ledgerHash);
  expect(json(ledger).entries).toEqual([]);
});

test('raw reconciliation rejects wrong tenors, 1 bp differences, duplicates and Treasury-only leakage', () => {
  const fed = gunzipSync(fs.readFileSync(rates + 'h15.csv.gz')).toString();
  const curve = gunzipSync(fs.readFileSync(rates + 'treasury.csv.gz')).toString();
  const supplement = fs.readFileSync(supplementPath, 'utf8');
  expect(() => auditRawRateWindow(fed.replaceAll('RIFLGFCM03_N.B', 'other'), curve, supplement)).toThrow(/3M column/);
  expect(() => auditRawRateWindow(fed.replace('2026-12-22,4.34,4.45', '2026-12-22,4.34,4.44'), curve, supplement))
    .toThrow(/disagrees.*2026-12-22/);
  expect(() => auditRawRateWindow(fed, curve.replace('12/24/2026', '12/23/2026'), supplement)).toThrow(/Duplicate/);
  expect(() => auditRawRateWindow(fed, curve + '\n', supplement + '\n2026-12-28,4.50')).toThrow(/nine common/);
  expect(() => auditRawRateWindow(fed, curve.replace('4.49,4.50,4.57', '4.49,4.51,4.57'), supplement))
    .toThrow(/Treasury-only/);
});

// Substitute bytes in memory only. Never create altered copies of raw evidence or ledger files.
test.each([
  rates + 'provenance.json', rates + 'h15.csv.gz', rates + 'treasury.csv.gz', supplementPath,
  crossFile, calibrationFile, sessionFile, ledger, daily + 'mark.json', daily + 'secondary.json',
  folder + 'forward-first.json', folder + 'forward-quotes/SPY-3mo.json.gz',
])('fails closed on a replaced %s', async file => {
  const read = fs.readFileSync;
  const altered = Buffer.concat([read(file), Buffer.from(' ')]);
  jest.spyOn(fs, 'readFileSync').mockImplementation((name, options) =>
    name === path.resolve(file) ? altered : read(name, options));
  await expect(buildForwardCalibration()).rejects.toThrow(/SHA-256 mismatch/);
});

test('a replaced frozen H.15 file cannot be authorized by the supplement', async () => {
  jest.spyOn(fs.promises, 'readFile').mockResolvedValueOnce(Buffer.from('altered'));
  await expect(buildForwardCalibration()).rejects.toThrow(/Frozen H.15 SHA-256 mismatch/);
});
