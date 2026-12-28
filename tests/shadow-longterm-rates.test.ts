import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { seedForwardLedgerFromAnchor, type ForwardAnchorSource } from '../src/services/quant/forward-paper-ledger';
import { laggedRates, RATE_FILE, RATE_HASH } from '../src/services/quant/momentum-cash';
import {
  auditForwardLedgerReadiness, auditH15Expiry, loadVerifiedForwardRates, mergeForwardRates,
  parseFrozenH15Csv, parseSupplementalRateCsv,
} from '../src/services/quant/shadow-longterm-rates';

const frozenPath = path.join('public/data', RATE_FILE);
const ledgerPath = 'reports/long-term-track-a/forward-ledger.json';
const anchorStartPath = 'reports/weekly-momentum/m03h-20261227-235718/forward-start.json';
const frozen = parseFrozenH15Csv(readFileSync(frozenPath, 'utf8'));
const dates = ['2026-12-24', '2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31'];
const h15 = 'date,RIFLGFCM03_N.B\n';
const curve = '"Date","2 Yr","10 Yr","3 Mo"\r\n';
const synthetic = ['2026-12-18,4.41', '2026-12-21,4.42', '2026-12-22,4.43'];
const fileHash = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');

function withObservations(n: number) {
  return mergeForwardRates(frozen, parseSupplementalRateCsv(h15 + synthetic.slice(0, n).join('\n')).rows).rows;
}

describe('H.15 expiry with the locked laggedRates implementation', () => {
  test('audits every interval independently and identifies the first two-observation deficit', async () => {
    expect(fileHash(frozenPath)).toBe(RATE_HASH);
    const loaded = await loadVerifiedForwardRates();
    expect(loaded.frozenH15).toEqual({
      file: RATE_FILE, sha256: RATE_HASH, matchesRateHash: true, rows: 5014,
      firstDate: '2006-12-01', lastDate: '2026-12-17', secondToLastDate: '2026-12-16',
    });
    expect(loaded.supplement).toBeNull();
    expect(loaded.rows).toEqual(frozen);
    const audit = auditH15Expiry(loaded.rows, dates);
    expect(audit).toMatchObject({
      lastObservationDate: '2026-12-17', secondToLastObservationDate: '2026-12-16',
      firstFailureDate: '2026-12-29', minAdditionalObsRequiredForFirstFailure: 2,
      requiredWindowForFirstFailure: { afterExclusive: '2026-12-17', beforeExclusive: '2026-12-28' },
    });
    expect(audit.checks.map(c => [c.date, c.status, c.lagDays, c.intervalDays])).toEqual([
      ['2026-12-24', 'pass', 7, 1], ['2026-12-28', 'pass', 8, 4], ['2026-12-29', 'throw', 12, 1],
      ['2026-12-30', 'throw', 13, 1], ['2026-12-31', 'throw', 14, 1],
    ]);
    expect(audit.checks[2]).toMatchObject({
      startDate: '2026-12-28', quoteAsOf: '2026-12-16', yieldPct: 4.39,
      error: 'Stale or missing Treasury input 2026-12-29',
    });
  });

  test('one new observation still selects the stale Dec 17 quote', () => {
    const audit = auditH15Expiry(withObservations(1), dates);
    expect(audit.checks[2]).toMatchObject({ status: 'throw', quoteAsOf: '2026-12-17', lagDays: 11 });
    expect(audit.firstFailureDate).toBe('2026-12-29');
    expect(audit.minAdditionalObsRequiredForFirstFailure).toBe(1);
  });

  test('Dec 18 and 21 suffice on Dec 29 only, since next - 2 is Dec 18', () => {
    const rows = withObservations(2);
    expect(laggedRates(['2026-12-28', '2026-12-29'], rows)[1]?.asOf).toBe('2026-12-18');
    const audit = auditH15Expiry(rows, dates);
    expect(audit.checks[2]).toMatchObject({ status: 'pass', quoteAsOf: '2026-12-18', lagDays: 10 });
    expect(audit.checks[3]).toMatchObject({ status: 'throw', quoteAsOf: '2026-12-18', lagDays: 11 });
    expect(audit.minAdditionalObsRequiredForFirstFailure).toBe(1);
    const january = auditH15Expiry(rows, ['2027-01-04', '2027-01-05'], '2026-12-31');
    expect(january.checks.map(c => [c.status, c.lagDays])).toEqual([['throw', 13], ['throw', 17]]);
  });

  test('a later third observation unlocks Dec 21, never extrapolating beyond the ten-day limit', () => {
    const rows = withObservations(3);
    const audit = auditH15Expiry(rows, dates);
    expect(audit.checks[2]).toMatchObject({ status: 'pass', quoteAsOf: '2026-12-21', lagDays: 7 });
    expect(audit.checks[3]).toMatchObject({ status: 'pass', quoteAsOf: '2026-12-21', lagDays: 8 });
    expect(audit.firstFailureDate).toBeNull();
    expect(audit.requiredWindowForFirstFailure).toBeNull();
    const january = auditH15Expiry(rows, ['2027-01-04', '2027-01-05'], '2026-12-31');
    expect(january.checks.map(c => [c.status, c.lagDays])).toEqual([['pass', 10], ['throw', 14]]);
    expect(january.minAdditionalObsRequiredForFirstFailure).toBe(2);
  });

  test('two observations on Dec 21 and 22 give seven and eight days of lag on Dec 29 and 30', () => {
    const { rows } = parseSupplementalRateCsv(h15 + synthetic.slice(1).join('\n'));
    const merged = mergeForwardRates(frozen, rows);
    expect(merged.addedCount).toBe(2);
    const audit = auditH15Expiry(merged.rows, dates);
    expect(audit.checks.slice(2, 4).map(c => [c.status, c.quoteAsOf, c.lagDays])).toEqual([
      ['pass', '2026-12-21', 7], ['pass', '2026-12-21', 8],
    ]);
  });

  test('excludes start-day and future rates, reports missing quotes, and respects the anchor', () => {
    const rows = parseFrozenH15Csv(h15 + '2026-12-18,3\n2026-12-28,4\n2026-12-29,5');
    const audit = auditH15Expiry(rows, ['2026-12-29'], '2026-12-28');
    expect(audit.checks[0]).toMatchObject({ status: 'throw', quoteAsOf: null, yieldPct: null, lagDays: null });
    expect(audit.minAdditionalObsRequiredForFirstFailure).toBe(1);
    expect(auditH15Expiry(frozen, ['2026-12-22', '2026-12-23']).checks[0].startDate).toBe('2026-12-22');
  });

  test('a gap over seven days cannot be fixed by adding observations', () => {
    const audit = auditH15Expiry(frozen, ['2026-12-31'], '2026-12-23');
    expect(audit.checks[0]).toMatchObject({ status: 'throw', intervalDays: 8, lagDays: 7, error: expect.any(String) });
    expect(audit.minAdditionalObsRequiredForFirstFailure).toBe(0);
    expect(audit.requiredWindowForFirstFailure).toBeNull();
  });

  test.each([['2026-12-24', '2026-12-24'], ['2026-12-31', '2026-12-30'], ['2026-02-29', '2026-03-01']])(
    'rejects invalid candidate sequence %s, %s', (a, b) => expect(() => auditH15Expiry(frozen, [a, b])).toThrow(),
  );
});

describe('CSV and forward-only merge guards', () => {
  test('multi-year Treasury curve sorts by day, skips missing tenors and keeps zero', () => {
    const csv = curve + ['12/21/2026,4,5,4.42', '12/20/2026,4,5,N/A', '12/19/2026,4,5,',
      '"12/18/2026",4,5,"4.41"', '12/31/2025,4,5,0'].join('\r\n');
    const parsed = parseSupplementalRateCsv(csv);
    expect(parsed).toEqual({
      format: 'treasury_curve', skippedMissing3M: 2,
      rows: [{ date: '2025-12-31', yieldPct: 0 }, ...withObservations(2).slice(-2)],
    });
    const rows = mergeForwardRates(frozen, parsed.rows.slice(1)).rows;
    expect(auditH15Expiry(rows, dates).checks[2].status).toBe('pass');
  });

  test.each(['', '2026-12-18,', '2026-12-18,  ', '2026-12-18,NaN', '2026-12-18,Infinity', '2026-12-18,25.01',
    '2026-12-18,-1.01', '2026-12-18,4,5', '2026-02-29,4', '2026-1-02,4',
    '2026-12-18,4\n2026-12-18,4', '2026-12-21,4\n2026-12-18,4'])(
    'rejects invalid H.15 data %j', line => expect(() => parseSupplementalRateCsv(h15 + line)).toThrow(),
  );

  test.each(['', '12/18/2026,4,5,N/A', '12/18/2026,4,5,25.01', '12/18/2026,4,5,-1.01',
    '12/18/2026,4,5,4\n12/21/2026,4,5,NaN', '12/18/2026,4,5,4\n12/18/2026,4,5,4',
    '02/30/2026,4,5,4', '12/18/2026,4,5,100'])(
    'rejects invalid Treasury curve %j', line => expect(() => parseSupplementalRateCsv(curve + line)).toThrow(),
  );

  test('enforces exact headers, explicit format, and inclusive yield bounds', () => {
    expect(() => parseFrozenH15Csv(' ' + h15 + synthetic[0])).toThrow(/header/);
    expect(() => parseSupplementalRateCsv('Date,3M\n12/18/2026,4')).toThrow(/header/);
    expect(() => parseSupplementalRateCsv(h15 + synthetic[0], 'treasury_curve')).toThrow();
    expect(() => parseSupplementalRateCsv(curve + '12/18/2026,4,5,4', 'h15')).toThrow();
    expect(parseSupplementalRateCsv(h15 + '2024-02-29,-1\r\n\r\n2024-03-01,25', 'h15').rows)
      .toEqual([{ date: '2024-02-29', yieldPct: -1 }, { date: '2024-03-01', yieldPct: 25 }]);
  });

  test('keeps frozen observations and audits inclusive 5 bp overlaps', () => {
    const before = frozen.slice(-2);
    const rows = parseFrozenH15Csv(h15 + '2026-12-16,4.44\n2026-12-17,4.36\n' + synthetic[0]);
    const merged = mergeForwardRates(before, rows);
    expect(merged).toMatchObject({
      frozenLastDate: '2026-12-17', mergedLastDate: '2026-12-18', addedCount: 1, maxOverlapDiffPctPts: 0.05,
      overlaps: [
        { date: '2026-12-16', frozenPct: 4.39, supplementalPct: 4.44, absDiffPctPts: expect.closeTo(0.05, 12) },
        { date: '2026-12-17', frozenPct: 4.4, supplementalPct: 4.36, absDiffPctPts: expect.closeTo(0.04, 12) },
      ],
    });
    expect(before).toEqual([{ date: '2026-12-16', yieldPct: 4.39 }, { date: '2026-12-17', yieldPct: 4.4 }]);
    expect(merged.rows).toEqual([...before, rows[2]]);
    expect(() => mergeForwardRates(before, [{ date: '2026-12-17', yieldPct: 4.451 }])).toThrow(/conflict/);
    expect(() => mergeForwardRates(before, rows, { maxOverlapDiffPctPts: 0.01 })).toThrow(/conflict/);
    expect(() => mergeForwardRates(before, rows, { maxOverlapDiffPctPts: NaN })).toThrow();
  });

  test('rejects historical backfill, missing frozen dates and invalid direct merge inputs', () => {
    const row = { date: '2026-12-18', yieldPct: 4 };
    expect(() => mergeForwardRates(frozen, [{ ...row, date: '2006-11-30' }])).toThrow(/backfill/);
    expect(() => mergeForwardRates(frozen, [{ ...row, date: '2026-12-13' }])).toThrow(/gap injection/);
    expect(() => mergeForwardRates([], [row])).toThrow();
    expect(() => mergeForwardRates([row, row], [])).toThrow();
    expect(() => mergeForwardRates(frozen, [row, row])).toThrow();
    expect(() => mergeForwardRates(frozen, [row, frozen[0]])).toThrow();
    expect(() => mergeForwardRates(frozen, [{ ...row, yieldPct: NaN }])).toThrow();
  });
});

function runCli(args: string[], cwd = process.cwd()) {
  return spawnSync(process.execPath, [
    '-r', require.resolve('ts-node/register/transpile-only'),
    path.resolve('src/scripts/shadow-longterm-calibration-check.ts'), ...args,
  ], { cwd, encoding: 'utf8', env: { ...process.env, TS_NODE_PROJECT: path.resolve('tsconfig.json') } });
}

describe('read-only loader, ledger and CLI', () => {
  let repoRoot: string;
  beforeEach(() => { repoRoot = mkdtempSync(path.join(os.tmpdir(), 'shadow-longterm-')); });
  afterEach(() => { rmSync(repoRoot, { recursive: true, force: true }); });

  function put(name: string, data: string) {
    const file = path.join(repoRoot, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, data);
    return file;
  }

  function fixture() {
    const account = (run: string) => ({
      cash: 100, nav: 100, positions: {}, run,
      sha256: fileHash(put(`reports/backtests/weekly-momentum-htv/${run}.json`, JSON.stringify({ run }))),
    });
    const anchor: ForwardAnchorSource = {
      cutoff: '2026-12-24', nextSession: '2026-12-28', protocolHash: 'test-protocol',
      accounts: { HG: account('hg'), H1: account('h1') },
    };
    put(anchorStartPath, JSON.stringify(anchor));
    const ledger = seedForwardLedgerFromAnchor(anchor);
    put(ledgerPath, JSON.stringify(ledger));
    return ledger;
  }

  test('requires exact lowercase supplement SHA-256 and rejects a changed frozen file', async () => {
    const supplementPath = put('rates.csv', h15 + synthetic.slice(0, 2).join('\n'));
    const digest = fileHash(supplementPath);
    const loaded = await loadVerifiedForwardRates({ supplementPath, expectedSupplementSha256: digest });
    expect(loaded.supplement).toEqual({
      path: supplementPath, sha256: digest, format: 'h15', addedCount: 2,
      overlaps: [], maxOverlapDiffPctPts: 0.05, skippedMissing3M: 0,
    });
    expect(loaded.rows).toEqual(withObservations(2));
    for (const expectedSupplementSha256 of ['0'.repeat(64), digest.toUpperCase(), '']) {
      await expect(loadVerifiedForwardRates({ supplementPath, expectedSupplementSha256 })).rejects.toThrow(/SHA-256 mismatch/);
    }
    await expect(loadVerifiedForwardRates({ expectedSupplementSha256: digest })).rejects.toThrow(/requires/);
    put(frozenPath, h15 + '2026-12-17,4.40');
    await expect(loadVerifiedForwardRates({ repoRoot })).rejects.toThrow(/Frozen H.15 SHA-256 mismatch/);
  });

  test('real record-only ledger reconciles both run files and the balanced initial NAV', () => {
    const readiness = auditForwardLedgerReadiness();
    expect(readiness).toMatchObject({
      integrityOk: true, errors: [], status: 'no_new_session_skip', cronEnabled: false, liveOrdersEnabled: false,
      latestAvailableMarketDate: '2026-12-24', entryCount: 0, lastEntryDate: null,
    });
    const anchor: ForwardAnchorSource = JSON.parse(readFileSync(anchorStartPath, 'utf8'));
    expect(readiness.runHashes).toEqual({ HG: anchor.accounts.HG.sha256, H1: anchor.accounts.H1.sha256 });
    expect(readiness.balancedNavDiffUsd).toBeLessThanOrEqual(1e-6);
  });

  test('distinguishes pre-start, recorded, out-of-order and appendable sessions without writing', () => {
    const ledger = fixture();
    const entries = [{ date: '2026-12-28' }, { date: '2026-12-30' }];
    const file = put(ledgerPath, JSON.stringify({ ...ledger, entries }));
    const before = fileHash(file);
    const check = (latestAvailableMarketDate: string | null) => auditForwardLedgerReadiness({ repoRoot, latestAvailableMarketDate });
    expect(check(null).status).toBe('no_new_session_skip');
    expect(check('2026-12-27').status).toBe('no_new_session_skip');
    expect(check('2026-12-28').status).toBe('already_recorded_noop');
    expect(check('2026-12-29').status).toBe('out_of_order_reject');
    expect(check('2026-12-31').status).toBe('ready_to_append');
    expect(() => check('2026-02-29')).toThrow();
    expect(fileHash(file)).toBe(before);
  });

  test('reports all anchor, run, snapshot and reconciliation mismatches', () => {
    const ledger = fixture();
    ledger.protocolHash = 'changed';
    ledger.anchorCutoff = '2026-12-23';
    ledger.forwardStartDate = '2026-12-29';
    ledger.anchorRuns.HG.run = 'changed';
    ledger.anchorRuns.H1.sha256 = '0'.repeat(64);
    ledger.initialSnapshots['balanced-20spy-80h1'].pureNav += 0.000002;
    put(ledgerPath, JSON.stringify({ ...ledger, initialSnapshots: { ...ledger.initialSnapshots, H1: null, HG: null } }));
    const result = auditForwardLedgerReadiness({ repoRoot });
    expect(result.integrityOk).toBe(false);
    expect(result.errors).toEqual(expect.arrayContaining([
      'anchorCutoff mismatch', 'forwardStartDate mismatch', 'protocolHash mismatch',
      'anchorRuns.HG.run mismatch', 'anchorRuns.H1.sha256 mismatch', 'Missing initialSnapshots.HG',
      'Missing initialSnapshots.H1', 'Balanced pureNav mismatch vs H1 nav',
    ]));
  });

  test('rejects a tampered anchor hash even with disk verification disabled', () => {
    const ledger = fixture();
    ledger.anchorRuns.HG.sha256 = 'f'.repeat(64);
    put(ledgerPath, JSON.stringify(ledger));
    expect(auditForwardLedgerReadiness({ repoRoot, verifyAnchorRunHashes: false })).toMatchObject({
      integrityOk: false, errors: ['anchorRuns.HG.sha256 mismatch'],
    });
  });

  test('detects changed run bytes independently of matching metadata and enforces explicit verification', () => {
    fixture();
    const run = put('reports/backtests/weekly-momentum-htv/h1.json', '{}');
    expect(auditForwardLedgerReadiness({ repoRoot })).toMatchObject({
      integrityOk: false, errors: ['H1 run file SHA-256 mismatch'],
    });
    expect(auditForwardLedgerReadiness({ repoRoot, verifyAnchorRunHashes: false }).integrityOk).toBe(true);
    rmSync(run);
    expect(auditForwardLedgerReadiness({ repoRoot, verifyAnchorRunHashes: true }).integrityOk).toBe(false);
  });

  test.each(['cronEnabled', 'liveOrdersEnabled'])('fails closed on %s', flag => {
    put(ledgerPath, JSON.stringify({ ...fixture(), [flag]: true }));
    expect(() => auditForwardLedgerReadiness({ repoRoot })).toThrow(/forbids/);
  });

  test('CLI returns strict exit 2, confines output and leaves real frozen inputs byte-identical', () => {
    const before = [fileHash(frozenPath), fileHash(ledgerPath)];
    const args = ['--strict-date', '2026-12-29', '--no-verify-run-hashes'];
    const strict = runCli(args);
    expect(strict.status).toBe(2);
    expect(JSON.parse(strict.stdout)).toMatchObject({
      exitReason: 'strict_date_failed', cronEnabled: false, liveOrdersEnabled: false, trialsSpent: 0,
      forwardLedgerReadiness: { runHashes: { HG: null, H1: null } },
    });
    const outside = path.join(repoRoot, 'outside.json');
    const bad = runCli(['--out', outside]);
    expect(bad.status).toBe(1);
    expect(bad.stderr).toMatch(/inside reports\/shadow-longterm/);
    expect(existsSync(outside)).toBe(false);
    expect([fileHash(frozenPath), fileHash(ledgerPath)]).toEqual(before);
    expect(before).toEqual([RATE_HASH, '94c48eac5f2d06ca451384897ad91debc39f16a6c234cb5ea0ef44e5ef635691']);
  });

  test('CLI writes only the requested atomic report and rejects symlink escapes', () => {
    fixture();
    put(frozenPath, readFileSync(frozenPath, 'utf8'));
    const file = put('rates.csv', curve + '12/21/2026,4,5,4.42\n12/18/2026,4,5,4.41');
    const args = ['--supplement', 'rates.csv', '--supplement-format', 'treasury_curve', '--supplement-sha256', fileHash(file),
      '--dates', '2026-12-29', '--anchor-prev-date', '2026-12-28', '--strict-date', '2026-12-29', '--market-date', '2026-12-28'];
    const report = 'reports/shadow-longterm/result.json';
    const ok = runCli([...args, '--out', report], repoRoot);
    expect(ok.status).toBe(0);
    expect(JSON.parse(ok.stdout)).toMatchObject({
      schemaVersion: 1, mode: 'readonly_calibration_check', exitReason: 'ok',
      supplement: { format: 'treasury_curve', addedCount: 2, sha256: fileHash(file) },
      forwardLedgerReadiness: { integrityOk: true, status: 'ready_to_append' },
    });
    expect(readFileSync(path.join(repoRoot, report), 'utf8')).toBe(ok.stdout);
    const folder = path.join(repoRoot, path.dirname(report));
    expect(readdirSync(folder)).toEqual(['result.json']);
    symlinkSync(repoRoot, path.join(folder, 'link'), 'dir');
    const bad = runCli(['--out', 'reports/shadow-longterm/link/escape.json'], repoRoot);
    expect(bad.status).toBe(1);
    expect(bad.stderr).toMatch(/Unsafe --out/);
    expect(existsSync(path.join(repoRoot, 'escape.json'))).toBe(false);
  });

  test('CLI differentiates ledger integrity failure from invalid supplement input', () => {
    put(ledgerPath, JSON.stringify({ ...fixture(), protocolHash: 'tampered' }));
    put(frozenPath, readFileSync(frozenPath, 'utf8'));
    const integrity = runCli([], repoRoot);
    expect(integrity.status).toBe(1);
    expect(JSON.parse(integrity.stdout)).toMatchObject({
      exitReason: 'ledger_integrity_failed', forwardLedgerReadiness: { integrityOk: false, errors: ['protocolHash mismatch'] },
    });
    put('invalid.csv', h15 + '2026-12-18,NaN');
    const invalid = runCli(['--supplement', 'invalid.csv'], repoRoot);
    expect(invalid.status).toBe(1);
    expect(JSON.parse(invalid.stderr).exitReason).toBe('calibration_error');
    const unhashed = runCli(['--supplement', 'invalid.csv', '--supplement-sha256', 'bad'], repoRoot);
    expect(unhashed.status).toBe(1);
    expect(unhashed.stderr).toMatch(/SHA-256 mismatch/);
  });
});
