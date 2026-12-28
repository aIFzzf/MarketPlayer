import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'fs';
import os from 'os';
import path from 'path';
import {
  loadForwardLedger, type DualSourceQuoteCheck, type ForwardDailyEntry,
} from '../src/services/quant/forward-paper-ledger';
import {
  auditDec24TailLocalQuotes, crossCheckDualSourceQuotes, normalizeSymbol, providerFamily, syncForwardLedgerEntry,
  type DualSourceCrossCheckInput, type QuoteBar,
} from '../src/services/quant/shadow-longterm-forward-sync';

const ledgerPath = 'reports/long-term-track-a/forward-ledger.json';
const anchorDir = 'reports/weekly-momentum/m03h-20261227-235718';
const frozen = [
  ledgerPath, 'public/data/h15-3m-20261217.csv', 'reports/shadow-longterm/calibration-20261228.json',
  'src/services/quant/shadow-longterm-rates.ts', 'src/scripts/shadow-longterm-calibration-check.ts',
  'tests/shadow-longterm-rates.test.ts', 'src/services/quant/forward-paper-ledger.ts',
  'src/services/quant/cash-sweep.ts', 'src/services/quant/momentum-cash.ts',
  anchorDir + '/extension.json', anchorDir + '/forward-start.json', 'reports/scheduled-optimization/state.json',
];
const sha256 = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');
const originalHashes = frozen.map(sha256);
afterAll(() => { expect(frozen.map(sha256)).toEqual(originalHashes); });

const bar: QuoteBar = { open: 100, high: 102, low: 98, close: 100, volume: 1000 };
const checkedAt = '2026-12-28T21:05:00.000Z';
function compare(overrides: Partial<DualSourceCrossCheckInput> = {}) {
  return crossCheckDualSourceQuotes({
    symbols: ['SPY.US', ' spy '], primarySource: ' yahoo_3mo ', primaryQuotes: { SPY: bar },
    secondarySource: ' stooq ', secondaryQuotes: { 'spy.us': bar }, checkedAt, ...overrides,
  });
}

describe('independent quote verification', () => {
  test('normalizes only a trailing .US and recognizes window, route and placeholder labels', () => {
    expect([' SPY.us ', 'brk-b', 'x.usd', 'spy.us.us'].map(normalizeSymbol)).toEqual(['SPY', 'BRK-B', 'X.USD', 'SPY.US']);
    expect(['yahoo_5d', ' Yahoo-3mo ', 'stooq', 'lseg_eod', 'a/b', 'b:c', 'C x', ' NONE ', 'pending', '', 'pending_vendor']
      .map(providerFamily)).toEqual(['yahoo', 'yahoo', 'stooq', 'lseg', 'a', 'b', 'c', '', '', '', '']);
  });

  test('same-provider exact OHLC never verifies and retains sub-threshold volume differences', () => {
    const result = compare({
      primarySource: 'yahoo_5d', secondarySource: 'Yahoo-3mo', secondaryQuotes: { SPY: { ...bar, volume: 1001 } },
    });
    expect(result.check).toMatchObject({
      status: 'pending_secondary', symbolsChecked: ['SPY'], maxAbsDiffPct: 0, checkedAt,
      notes: expect.stringMatching(/same-provider.*independent/i),
    });
    expect(result.details).toMatchObject({
      independentProvider: false, ohlcMismatches: [], volumeMismatches: [], volumeAnyDiffSymbols: ['SPY'],
      volumeDifferences: [{ symbol: 'SPY', primary: 1000, secondary: 1001, diffPct: 0.1 }],
    });
    expect(compare({ secondarySource: 'yahoo/another' }).check.status).toBe('pending_secondary');
    expect(compare({ secondarySource: 'none' }).check.status).toBe('pending_secondary');
  });

  test('deduplicates and sorts symbols and allows equal alias bars within the 10 bp boundary', () => {
    const result = compare({
      symbols: ['spy', 'IEF.US', 'SPY.US'], primaryQuotes: { SPY: bar, IEF: bar, 'spy.US': { ...bar } },
      secondaryQuotes: { SPY: { ...bar, close: 100.1 }, IEF: bar },
    });
    expect(result.check).toMatchObject({
      status: 'verified', primarySource: 'yahoo_3mo', secondarySource: 'stooq', symbolsChecked: ['IEF', 'SPY'], checkedAt,
    });
    expect(result.check.maxAbsDiffPct).toBeCloseTo(0.10, 12);
    expect(result.details).toMatchObject({ independentProvider: true, comparedSymbols: 2, ohlcMismatches: [] });
  });

  test('rejects ambiguous quote keys, empty inputs and bad tolerances', () => {
    const conflict = { SPY: bar, ' spy.us ': { ...bar, low: 97 } };
    expect(() => compare({ primaryQuotes: conflict })).toThrow(/duplicate/i);
    expect(() => compare({ secondaryQuotes: conflict })).toThrow(/duplicate/i);
    expect(() => compare({ primarySource: ' ' })).toThrow(/primarySource/);
    expect(() => compare({ symbols: [] })).toThrow(/symbols/);
    expect(() => compare({ symbols: ['.us'] })).toThrow(/symbols/);
    expect(() => compare({ checkedAt: 'invalid' })).toThrow(/checkedAt/);
    for (const n of [-1, NaN, Infinity]) {
      expect(() => compare({ maxOhlcDiffPct: n })).toThrow(/tolerance/);
      expect(() => compare({ maxVolumeDiffPct: n })).toThrow(/tolerance/);
    }
  });

  test('missing primary fails before pending, missing secondary remains pending without inventing comparisons', () => {
    expect(compare({ primaryQuotes: {}, secondaryQuotes: null }).check.status).toBe('mismatch');
    expect(compare({ secondaryQuotes: null, secondarySource: null }).check).toMatchObject({
      status: 'pending_secondary', checkedAt: null, maxAbsDiffPct: null, secondarySource: 'none',
    });
    const partial = compare({ symbols: ['SPY', 'IEF'], primaryQuotes: { SPY: bar, IEF: bar } });
    expect(partial.check).toMatchObject({ status: 'pending_secondary', maxAbsDiffPct: 0, checkedAt });
    expect(partial.details.missingSecondarySymbols).toEqual(['IEF']);
  });

  test.each([
    { open: 0 }, { low: -1 }, { close: NaN }, { high: Infinity }, { high: 99 }, { low: 101 },
    { volume: -1 }, { volume: NaN },
  ])('invalid OHLCV fails closed on either side %j', bad => {
    const quotes = { SPY: { ...bar, ...bad } };
    expect(compare({ primaryQuotes: quotes, secondaryQuotes: null }).check).toMatchObject({
      status: 'mismatch', notes: expect.stringMatching(/Invalid primary OHLCV: SPY/), maxAbsDiffPct: null,
    });
    expect(compare({ secondaryQuotes: quotes, secondarySource: 'yahoo_5d' }).check).toMatchObject({
      status: 'mismatch', notes: expect.stringMatching(/Invalid secondary OHLCV: SPY/), maxAbsDiffPct: null,
    });
  });

  test('OHLC differences beat pending, and exact mode never rounds a nonzero change down', () => {
    const secondaryQuotes = { SPY: { ...bar, close: 100.11 } };
    for (const secondarySource of ['stooq', 'yahoo_5d']) {
      const result = compare({ secondaryQuotes, secondarySource });
      expect(result.check.status).toBe('mismatch');
      expect(result.details.ohlcMismatches[0].diffPct.close).toBeCloseTo(0.11);
    }
    expect(compare({ maxOhlcDiffPct: 0, secondaryQuotes: { SPY: { ...bar, high: 102 + 1e-13 } } })
      .check.status).toBe('mismatch');
  });

  test('volume differences are diagnostic by default, optionally blocking, and JSON-safe for zero baselines', () => {
    const secondaryQuotes = { SPY: { ...bar, volume: 1100 } };
    const result = compare({ secondaryQuotes });
    expect(result.check.status).toBe('verified');
    expect(result.details.volumeMismatches).toEqual([{ symbol: 'SPY', primary: 1000, secondary: 1100, diffPct: 10 }]);
    expect(compare({ secondaryQuotes, failOnVolumeMismatch: true }).check.status).toBe('mismatch');
    const zero = { SPY: { ...bar, volume: 0 } };
    expect(compare({ primaryQuotes: zero, secondaryQuotes: zero }).details.volumeAnyDiffSymbols).toEqual([]);
    expect(compare({ primaryQuotes: zero }).details.volumeMismatches).toEqual([
      { symbol: 'SPY', primary: 0, secondary: 1000, diffPct: 100 },
    ]);
  });
});

test('real dec24 tail covers all hash-pinned charts, reconciles extension rows and cannot attest independence', () => {
  const audit = auditDec24TailLocalQuotes();
  expect(audit).toMatchObject({
    integrityOk: true, gzFiles: 321, verifiedHashes: 321, hashMismatches: [], missingFiles: [], unexpectedFiles: [],
    symbols: 107, latestAvailableDate: '2026-12-24', datesAfterCutoff: [], extensionOhlcMismatchCount: 0,
    '5dVs3mo': {
      check: { status: 'pending_secondary', maxAbsDiffPct: 0 },
      details: { independentProvider: false, comparedSymbols: 107, ohlcMismatches: [], volumeMismatches: [] },
    },
    '1moVs3moCloseDiffCount': 50, '1moCapturedBeforeCloseCount': 77,
    '1moVs3mo': { independentProvider: false, diagnosticOnly: true, check: { status: 'mismatch' } },
    focusSymbols: ['SPY', 'SHY', 'IEF', 'GLD', 'TLT'],
    focusQuotes: { SPY: {
      '5d': { close: 740.2100219726562, volume: 22781040 }, '3mo': { close: 740.2100219726562, volume: 22809080 },
      '1mo': { close: 739.4821166992188, volume: 20741622 },
    } },
    forwardLedgerReadiness: { integrityOk: true, status: 'no_new_session_skip', entryCount: 0 },
  });
  expect(audit['5dVs3mo'].details.volumeAnyDiffSymbols).toHaveLength(9);
  expect(audit['5dVs3mo'].details.volumeAnyDiffSymbols).toContain('SPY');
  expect(audit['5dVs3moSummary'].map(d => [d.date, d.comparedSymbols, d.ohlcMismatchCount, d.volumeAnyDiffCount]))
    .toEqual([['2026-12-22', 107, 0, 0], ['2026-12-23', 107, 0, 0], ['2026-12-24', 107, 0, 9]]);
});

function entry(date = '2026-12-28'): ForwardDailyEntry {
  return {
    date, recordedAt: checkedAt, isMonthEnd: false, rebalanceTriggeredStrict: false, rebalanceTriggeredDriftBand: false,
    signals: [], fills: [], dividends: [], cashSweepAccruals: [], anomalies: [],
    snapshots: loadForwardLedger(ledgerPath).initialSnapshots,
    dualSourceCheck: compare({ secondarySource: null, secondaryQuotes: null }).check,
  };
}

function cli(args: string[], cwd = process.cwd()) {
  return spawnSync(process.execPath, [
    '-r', require.resolve('ts-node/register/transpile-only'), path.resolve('src/scripts/shadow-longterm-forward-sync.ts'), ...args,
  ], { cwd, encoding: 'utf8', env: { ...process.env, TS_NODE_PROJECT: path.resolve('tsconfig.json') } });
}

const metadata = {
  schemaVersion: 1, mode: 'shadow_forward_sync', generatedAt: expect.any(String),
  cronEnabled: false, liveOrdersEnabled: false, trialsSpent: 0,
};

describe('idempotent forward sync and CLI', () => {
  let root: string;
  let copy: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'shadow-forward-'));
    copy = path.join(root, 'copy.json');
    copyFileSync(ledgerPath, copy);
  });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  function prepareAuditRoot() {
    mkdirSync(path.join(root, anchorDir), { recursive: true });
    mkdirSync(path.dirname(path.join(root, ledgerPath)), { recursive: true });
    for (const file of [ledgerPath, anchorDir + '/extension.json', anchorDir + '/forward-start.json']) {
      copyFileSync(file, path.join(root, file));
    }
    symlinkSync(path.resolve('data'), path.join(root, 'data'), 'dir');
  }

  test('real ledger defaults to dry skip, and apply refuses production including a symlink alias', () => {
    expect(syncForwardLedgerEntry({ ledgerPath })).toEqual({
      action: 'no_new_session_skip', dryRun: true, mutated: false, date: '2026-12-24', entryCount: 0,
      safety: { cronEnabled: false, liveOrdersEnabled: false },
    });
    const alias = path.join(root, 'alias.json');
    symlinkSync(path.resolve(ledgerPath), alias);
    for (const file of [ledgerPath, alias]) {
      expect(() => syncForwardLedgerEntry({ ledgerPath: file, dryRun: false }))
        .toThrow('Refusing to mutate production forward-ledger.json without allowProductionLedgerWrite=true');
    }
    const refused = cli(['--apply']);
    expect(refused.status).toBe(1);
    expect(JSON.parse(refused.stderr)).toMatchObject({ ...metadata, error: expect.stringMatching(/allowProductionLedgerWrite/) });
  });

  test('dry run previews, apply persists atomically, replay ignores key order and recordedAt only', () => {
    const daily = entry();
    const options = { ledgerPath: copy, entry: daily };
    expect(syncForwardLedgerEntry(options)).toMatchObject({ action: 'would_append', mutated: false, dryRun: true, entryCount: 1 });
    expect(sha256(copy)).toBe(originalHashes[0]);
    expect(syncForwardLedgerEntry({ ...options, dryRun: false }))
      .toMatchObject({ action: 'appended', mutated: true, dryRun: false, entryCount: 1 });
    expect(readdirSync(root)).toEqual(['copy.json']);
    expect(loadForwardLedger(copy).entries).toEqual([daily]);
    const after = sha256(copy);
    daily.recordedAt = '2026-12-28T21:10:00Z';
    daily.snapshots.HG = Object.fromEntries(Object.entries(daily.snapshots.HG).reverse()) as typeof daily.snapshots.HG;
    expect(syncForwardLedgerEntry({ ...options, dryRun: false })).toMatchObject({ action: 'already_recorded_noop', mutated: false });
    daily.snapshots.HG.cash += 1;
    expect(() => syncForwardLedgerEntry({ ...options, dryRun: false })).toThrow('Idempotency conflict for date 2026-12-28');
    expect(sha256(copy)).toBe(after);
  });

  test('pre-start dates skip, invalid dates throw, and out-of-order never writes', () => {
    const sync = (date: string) => syncForwardLedgerEntry({ ledgerPath: copy, entry: entry(date), dryRun: false });
    expect(sync('2026-12-30').action).toBe('appended');
    const after = sha256(copy);
    for (const date of ['2026-12-23', '2026-12-24', '2026-12-27']) {
      expect(sync(date)).toMatchObject({ action: 'no_new_session_skip', mutated: false });
    }
    expect(() => sync('2027-02-29')).toThrow(/ISO date/);
    expect(sync('2026-12-29')).toMatchObject({ action: 'out_of_order_reject', mutated: false });
    expect(syncForwardLedgerEntry({ ledgerPath: copy, marketDate: '2026-12-31' }).action).toBe('ready_to_append');
    expect(sha256(copy)).toBe(after);
  });

  test('validates each account, cash, receivables and both NAVs', () => {
    for (const patch of [
      { cash: -1 }, { cash: NaN }, { receivables: -1 }, { receivables: Infinity }, { pureNav: 0 },
      { pureNav: NaN }, { sweptNav: 0 }, { sweptNav: Infinity }, { pureNav: 101, sweptNav: 100 },
    ]) {
      const daily = entry();
      Object.assign(daily.snapshots.H1, patch);
      expect(() => syncForwardLedgerEntry({ ledgerPath: copy, entry: daily, dryRun: false })).toThrow(/snapshot for H1/);
    }
    const daily = entry();
    Reflect.deleteProperty(daily.snapshots, 'balanced-20spy-80h1');
    expect(() => syncForwardLedgerEntry({ ledgerPath: copy, entry: daily })).toThrow(/balanced-20spy-80h1/);
    expect(sha256(copy)).toBe(originalHashes[0]);
  });

  test('rejects spoofed or malformed checks on append and update', () => {
    const verified = compare().check;
    for (const patch of [
      { secondarySource: 'Yahoo-5d' }, { secondarySource: 'pending' }, { checkedAt: null },
      { maxAbsDiffPct: null }, { maxAbsDiffPct: -1 }, { symbolsChecked: [] }, { status: 'bogus' },
    ]) {
      const dualSourceCheck = { ...verified, ...patch } as DualSourceQuoteCheck;
      expect(() => syncForwardLedgerEntry({ ledgerPath: copy, entry: { ...entry(), dualSourceCheck } })).toThrow(/dualSourceCheck/);
    }
    syncForwardLedgerEntry({ ledgerPath: copy, entry: entry(), dryRun: false });
    const dualSourceUpdate = { date: '2026-12-28', check: { ...verified, secondarySource: 'yahoo_5d' } };
    expect(() => syncForwardLedgerEntry({ ledgerPath: copy, dualSourceUpdate, dryRun: false })).toThrow(/independent/);
    expect(loadForwardLedger(copy).entries[0].dualSourceCheck.status).toBe('pending_secondary');
  });

  test('updates only the existing check, with an idempotent checkedAt-only retry', () => {
    const daily = entry();
    const check = compare().check;
    const options = { ledgerPath: copy, dualSourceUpdate: { date: daily.date, check } };
    expect(() => syncForwardLedgerEntry(options)).toThrow(/not found/);
    expect(() => syncForwardLedgerEntry({ ...options, entry: daily })).toThrow(/together/);
    syncForwardLedgerEntry({ ledgerPath: copy, entry: daily, dryRun: false });
    expect(syncForwardLedgerEntry(options)).toMatchObject({ action: 'dual_source_updated', dryRun: true, mutated: false });
    expect(loadForwardLedger(copy).entries[0]).toEqual(daily);
    expect(syncForwardLedgerEntry({ ...options, dryRun: false })).toMatchObject({ action: 'dual_source_updated', mutated: true });
    expect(loadForwardLedger(copy).entries).toEqual([{ ...daily, dualSourceCheck: check }]);
    const after = sha256(copy);
    check.checkedAt = '2026-12-29T00:00:00Z';
    expect(syncForwardLedgerEntry({ ...options, dryRun: false })).toMatchObject({ action: 'dual_source_noop', mutated: false });
    expect(sha256(copy)).toBe(after);
  });

  test.each(['cronEnabled', 'liveOrdersEnabled', 'protocolHash'])('fails closed on tampered %s', field => {
    writeFileSync(copy, JSON.stringify({ ...loadForwardLedger(copy), [field]: true }));
    const before = sha256(copy);
    expect(() => syncForwardLedgerEntry({ ledgerPath: copy, entry: entry(), dryRun: false })).toThrow(/forbids|integrity/);
    expect(sha256(copy)).toBe(before);
  });

  test('CLI atomically writes an offline audit and flags missing and corrupted hash evidence', () => {
    prepareAuditRoot();
    const out = 'reports/shadow-longterm/nested/audit.json';
    const args = ['--audit-dec24-tail', '--no-verify-run-hashes', '--out', out];
    const report = cli(args, root);
    expect(report.status).toBe(0);
    expect(JSON.parse(report.stdout)).toMatchObject({
      ...metadata, exitReason: 'ok', verifiedHashes: 321, '5dVs3mo': { check: { status: 'pending_secondary' } },
      forwardLedgerReadiness: { runHashes: { HG: null, H1: null }, status: 'no_new_session_skip' },
    });
    expect(readFileSync(path.join(root, out), 'utf8')).toBe(report.stdout);
    expect(readdirSync(path.dirname(path.join(root, out)))).toEqual(['audit.json']);
    const file = path.join(root, anchorDir, 'extension.json');
    const extension = JSON.parse(readFileSync(file, 'utf8'));
    extension.hashes['SPY-5d.gz'] = '0'.repeat(64);
    extension.hashes['MISSING-1mo.gz'] = '1'.repeat(64);
    writeFileSync(file, JSON.stringify(extension));
    const bad = cli(['--audit-dec24-tail'], root);
    expect(bad.status).toBe(1);
    expect(JSON.parse(bad.stdout)).toMatchObject({
      ...metadata, integrityOk: false, exitReason: 'audit_integrity_failed', verifiedHashes: 320,
      hashMismatches: ['SPY-5d.gz'], missingFiles: ['MISSING-1mo.gz'],
    });
  });

  test('CLI rejects traversal, prefix siblings, directory and leaf symlinks before applying an entry', () => {
    const dir = 'reports/shadow-longterm';
    mkdirSync(path.join(root, dir), { recursive: true });
    symlinkSync(root, path.join(root, dir, 'link'), 'dir');
    symlinkSync(copy, path.join(root, dir, 'alias.json'));
    writeFileSync(path.join(root, 'daily.json'), JSON.stringify(entry()));
    for (const out of [dir + '/../../escape.json', dir + '-other/file', dir + '/link/escape.json', dir + '/alias.json']) {
      const bad = cli(['--out', out, '--entry', 'daily.json', '--ledger', copy, '--apply'], root);
      expect(bad.status).toBe(1);
      expect(JSON.parse(bad.stderr)).toMatchObject({ ...metadata, error: expect.stringMatching(/--out/) });
    }
    expect(existsSync(path.join(root, 'escape.json'))).toBe(false);
    expect(sha256(copy)).toBe(originalHashes[0]);
  });

  test('CLI handles preview, explicit apply, noop, conflict, ordering and strict mismatch without unwanted writes', () => {
    const file = path.join(root, 'daily.json');
    const args = ['--ledger', copy, '--entry', file];
    const daily = entry('2026-12-30');
    writeFileSync(file, JSON.stringify(daily));
    const preview = cli(args);
    expect(preview.status).toBe(0);
    expect(JSON.parse(preview.stdout)).toMatchObject({ ...metadata, action: 'would_append', dryRun: true, mutated: false });
    const apply = cli([...args, '--apply']);
    expect(apply.status).toBe(0);
    expect(JSON.parse(apply.stdout)).toMatchObject({ action: 'appended', mutated: true });
    const after = sha256(copy);
    const replay = cli([...args, '--apply']);
    expect(replay.status).toBe(0);
    expect(JSON.parse(replay.stdout).action).toBe('already_recorded_noop');
    writeFileSync(file, JSON.stringify({ ...daily, anomalies: ['different'] }));
    const conflict = cli([...args, '--apply']);
    expect(conflict.status).toBe(1);
    expect(JSON.parse(conflict.stderr).error).toMatch(/Idempotency conflict/);
    const reject = cli(['--ledger', copy, '--market-date', '2026-12-29']);
    expect(reject.status).toBe(2);
    expect(JSON.parse(reject.stdout).action).toBe('out_of_order_reject');
    const mismatch = compare({ secondaryQuotes: { SPY: { ...bar, high: 103 } } }).check;
    writeFileSync(file, JSON.stringify({ ...entry('2026-12-31'), dualSourceCheck: mismatch }));
    const strict = cli([...args, '--apply', '--strict-dual-source']);
    expect(strict.status).toBe(2);
    expect(JSON.parse(strict.stdout)).toMatchObject({ exitReason: 'dual_source_mismatch', mutated: false });
    expect(sha256(copy)).toBe(after);
  }, 15000);

  test('explicit production opt-in works against an isolated repository copy only', () => {
    prepareAuditRoot();
    writeFileSync(path.join(root, 'daily.json'), JSON.stringify(entry()));
    const args = ['--entry', 'daily.json', '--apply', '--no-verify-run-hashes'];
    expect(cli(args, root).status).toBe(1);
    const applied = cli([...args, '--allow-prod-write'], root);
    expect(applied.status).toBe(0);
    expect(JSON.parse(applied.stdout)).toMatchObject({ action: 'appended', entryCount: 1 });
    expect(loadForwardLedger(path.join(root, ledgerPath)).entries).toHaveLength(1);
  });
});
