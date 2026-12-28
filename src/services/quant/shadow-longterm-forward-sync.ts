/** Offline quote reconciliation and record-only forward ledger synchronization. */
import { createHash } from 'crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'fs';
import path from 'path';
import { gunzipSync } from 'zlib';
import {
  appendForwardDailyEntry, assertRecordOnlySafety, loadForwardLedger, saveForwardLedger, updateDualSourceCheck,
  type DualSourceQuoteCheck, type ForwardDailyEntry, type ForwardPaperLedgerFile, type LedgerAccountId,
} from './forward-paper-ledger';
import { auditForwardLedgerReadiness, type ForwardLedgerReadiness } from './shadow-longterm-rates';

export interface QuoteBar { open: number; high: number; low: number; close: number; volume: number }
type Quotes = Record<string, QuoteBar>;
const prices = ['open', 'high', 'low', 'close'] as const;

export interface DualSourceCrossCheckInput {
  symbols: string[];
  primarySource: string;
  primaryQuotes: Quotes;
  secondarySource?: string | null;
  secondaryQuotes?: Quotes | null;
  maxOhlcDiffPct?: number;
  maxVolumeDiffPct?: number;
  failOnVolumeMismatch?: boolean;
  checkedAt?: string;
}

interface OhlcDiff {
  symbol: string;
  primary: QuoteBar;
  secondary: QuoteBar;
  diffPct: Record<typeof prices[number], number>;
  maxDiffPct: number;
}
interface VolumeDiff { symbol: string; primary: number; secondary: number; diffPct: number }

export interface DualSourceCrossCheckResult {
  check: DualSourceQuoteCheck;
  details: {
    independentProvider: boolean;
    maxOhlcDiffPct: number;
    maxVolumeDiffPct: number;
    failOnVolumeMismatch: boolean;
    comparedSymbols: number;
    missingPrimarySymbols: string[];
    missingSecondarySymbols: string[];
    invalidPrimarySymbols: string[];
    invalidSecondarySymbols: string[];
    maxAbsOhlcDiffPct: number | null;
    ohlcDifferences: OhlcDiff[];
    ohlcMismatches: OhlcDiff[];
    volumeDifferences: VolumeDiff[];
    volumeMismatches: VolumeDiff[];
    volumeAnyDiffSymbols: string[];
  };
}

export function normalizeSymbol(symbol: string): string {
  return symbol.trim().toUpperCase().replace(/\.US$/, '').trim();
}

export function providerFamily(source: string): string {
  const [family] = source.trim().toLowerCase().split(/[_\-/:\s]/, 1);
  return family === 'none' || family === 'pending' ? '' : family;
}

function independent(primary: string, secondary: string): boolean {
  const family = providerFamily(secondary);
  return !!family && family !== providerFamily(primary);
}

function normalizedQuotes(quotes: Quotes): Map<string, QuoteBar> {
  const result = new Map<string, QuoteBar>();
  for (const [raw, bar] of Object.entries(quotes)) {
    const symbol = normalizeSymbol(raw);
    const previous = result.get(symbol);
    if (result.has(symbol) && [...prices, 'volume' as const].some(k => previous?.[k] !== bar?.[k])) {
      throw new Error(`Conflicting duplicate quote for ${symbol}`);
    }
    result.set(symbol, bar);
  }
  return result;
}

function validBar(bar: QuoteBar | undefined): bar is QuoteBar {
  return !!bar && prices.every(k => Number.isFinite(bar[k]) && bar[k] > 0) &&
    bar.high >= Math.max(bar.open, bar.close) - 1e-6 && bar.low <= Math.min(bar.open, bar.close) + 1e-6 &&
    Number.isFinite(bar.volume) && bar.volume >= 0;
}

function validTimestamp(value: string): boolean {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
    && Number.isFinite(Date.parse(value));
}

const pctDiff = (a: number, b: number) => a === 0 ? (b === 0 ? 0 : 100) : Math.abs(b - a) / Math.abs(a) * 100;
const exceeds = (diff: number, limit: number) => diff > limit + (limit > 0 ? 1e-12 : 0);

export function crossCheckDualSourceQuotes(input: DualSourceCrossCheckInput): DualSourceCrossCheckResult {
  const { maxOhlcDiffPct = 0.10, maxVolumeDiffPct = 5, failOnVolumeMismatch = false } = input;
  const symbols = [...new Set(input.symbols.map(normalizeSymbol))].sort();
  const primarySource = input.primarySource.trim();
  const secondarySource = input.secondarySource?.trim() || 'none';
  if (!symbols.length || symbols.includes('')) throw new Error('Expected non-empty symbols');
  if (!providerFamily(primarySource)) throw new Error('Expected a primarySource vendor');
  if (![maxOhlcDiffPct, maxVolumeDiffPct].every(n => Number.isFinite(n) && n >= 0)) {
    throw new RangeError('Invalid quote tolerance');
  }
  if (input.checkedAt !== undefined && !validTimestamp(input.checkedAt)) throw new Error('Invalid checkedAt');
  const primary = normalizedQuotes(input.primaryQuotes);
  const secondary = normalizedQuotes(input.secondaryQuotes ?? {});
  const independentProvider = independent(primarySource, secondarySource);
  const details: DualSourceCrossCheckResult['details'] = {
    independentProvider, maxOhlcDiffPct, maxVolumeDiffPct, failOnVolumeMismatch, comparedSymbols: 0,
    missingPrimarySymbols: [], missingSecondarySymbols: [], invalidPrimarySymbols: [], invalidSecondarySymbols: [],
    maxAbsOhlcDiffPct: null, ohlcDifferences: [], ohlcMismatches: [],
    volumeDifferences: [], volumeMismatches: [], volumeAnyDiffSymbols: [],
  };
  for (const symbol of symbols) {
    const a = primary.get(symbol);
    const b = secondary.get(symbol);
    if (!primary.has(symbol)) details.missingPrimarySymbols.push(symbol);
    else if (!validBar(a)) details.invalidPrimarySymbols.push(symbol);
    if (!secondary.has(symbol)) details.missingSecondarySymbols.push(symbol);
    else if (!validBar(b)) details.invalidSecondarySymbols.push(symbol);
    if (!validBar(a) || !validBar(b)) continue;

    const diffPct = {
      open: pctDiff(a.open, b.open), high: pctDiff(a.high, b.high),
      low: pctDiff(a.low, b.low), close: pctDiff(a.close, b.close),
    };
    const maxDiffPct = Math.max(...Object.values(diffPct));
    details.comparedSymbols++;
    details.maxAbsOhlcDiffPct = Math.max(details.maxAbsOhlcDiffPct ?? 0, maxDiffPct);
    if (maxDiffPct > 0) {
      const diff = { symbol, primary: a, secondary: b, diffPct, maxDiffPct };
      details.ohlcDifferences.push(diff);
      if (exceeds(maxDiffPct, maxOhlcDiffPct)) details.ohlcMismatches.push(diff);
    }
    if (a.volume !== b.volume) {
      const diff = { symbol, primary: a.volume, secondary: b.volume, diffPct: pctDiff(a.volume, b.volume) };
      details.volumeAnyDiffSymbols.push(symbol);
      details.volumeDifferences.push(diff);
      // A change from zero has no finite relative baseline. Use 100 for JSON and always flag it.
      if (a.volume === 0 || exceeds(diff.diffPct, maxVolumeDiffPct)) details.volumeMismatches.push(diff);
    }
  }
  const notes: string[] = [];
  if (!independentProvider) notes.push(providerFamily(secondarySource)
    ? 'Same-provider family cannot satisfy independent dual-source verification.'
    : 'No independent secondary provider supplied.');
  if (details.missingPrimarySymbols.length) notes.push('Missing primary: ' + details.missingPrimarySymbols.join(', '));
  if (details.missingSecondarySymbols.length) notes.push('Missing secondary: ' + details.missingSecondarySymbols.join(', '));
  if (details.invalidPrimarySymbols.length) notes.push('Invalid primary OHLCV: ' + details.invalidPrimarySymbols.join(', '));
  if (details.invalidSecondarySymbols.length) notes.push('Invalid secondary OHLCV: ' + details.invalidSecondarySymbols.join(', '));
  if (details.ohlcMismatches.length) notes.push(`OHLC mismatches: ${details.ohlcMismatches.length}`);
  if (details.volumeMismatches.length) notes.push(`Volume mismatches: ${details.volumeMismatches.length}`);
  const mismatch = details.missingPrimarySymbols.length || details.invalidPrimarySymbols.length ||
    details.invalidSecondarySymbols.length || details.ohlcMismatches.length ||
    (failOnVolumeMismatch && details.volumeMismatches.length);
  const pending = !independentProvider || !input.secondaryQuotes || details.missingSecondarySymbols.length;
  const check: DualSourceQuoteCheck = {
    primarySource, secondarySource, symbolsChecked: symbols, maxAbsDiffPct: details.maxAbsOhlcDiffPct,
    status: mismatch ? 'mismatch' : pending ? 'pending_secondary' : 'verified',
    checkedAt: input.secondaryQuotes ? (input.checkedAt ?? new Date().toISOString()) : null,
    ...(notes.length ? { notes: notes.join(' ') } : {}),
  };
  return { check, details };
}

const cutoff = '2026-12-24';
const tailDates = ['2026-12-22', '2026-12-23', cutoff];
const windows = ['5d', '3mo', '1mo'] as const;
type Window = typeof windows[number];
type TailQuotes = Record<string, Record<Window, Quotes>>;
interface Extension {
  hashes: Record<string, string>;
  rows: Record<string, Record<string, [number, number, number, number, number]>>;
}
interface YahooChart {
  meta: { symbol: string; regularMarketTime: number; currentTradingPeriod: { regular: { end: number } } };
  timestamp: number[];
  indicators: { quote: Array<Record<keyof QuoteBar, number[]>> };
}

function readYahooChart(bytes: Buffer, symbol: string, window: Window, dates: Set<string>, tail: TailQuotes): boolean {
  const chart: YahooChart = JSON.parse(gunzipSync(bytes).toString('utf8')).chart.result[0];
  const { meta, timestamp, indicators } = chart;
  if (normalizeSymbol(meta.symbol) !== symbol) throw new Error(`Unexpected Yahoo symbol for ${symbol}-${window}`);
  const quote = indicators.quote[0];
  for (const [i, ts] of timestamp.entries()) {
    if (!Number.isFinite(ts)) throw new Error(`Invalid Yahoo timestamp for ${symbol}-${window}`);
    const date = new Date(ts * 1000).toISOString().slice(0, 10);
    dates.add(date);
    if (!tail[date]) continue;
    if (tail[date][window][symbol]) throw new Error(`Duplicate Yahoo bar for ${date} ${symbol}-${window}`);
    tail[date][window][symbol] = {
      open: quote.open[i], high: quote.high[i], low: quote.low[i], close: quote.close[i], volume: quote.volume[i],
    };
  }
  const end = meta.currentTradingPeriod.regular.end;
  return new Date(end * 1000).toISOString().slice(0, 10) === cutoff && meta.regularMarketTime < end;
}

export type Dec24TailAuditReport = ReturnType<typeof auditDec24TailLocalQuotes>;

/** Verify the compressed bytes before using any chart as evidence. The 1mo window is diagnostic only. */
export function auditDec24TailLocalQuotes(
  repoRoot = process.cwd(),
  ledgerOptions: { ledgerPath?: string; verifyAnchorRunHashes?: boolean } = {},
) {
  const extensionPath = 'reports/weekly-momentum/m03h-20261227-235718/extension.json';
  const directory = 'data/m03g-pit/h/dec24';
  const folder = path.join(repoRoot, directory);
  const bytes = readFileSync(path.join(repoRoot, extensionPath));
  const extension: Extension = JSON.parse(bytes.toString('utf8'));
  const dates = new Set(Object.keys(extension.rows));
  const tail: TailQuotes = Object.fromEntries(tailDates.map(date => [date, { '5d': {}, '3mo': {}, '1mo': {} }]));
  const universe = new Set(Object.keys(extension.rows[cutoff] ?? {}).map(normalizeSymbol));
  const files = new Set(readdirSync(folder).filter(file => file.endsWith('.gz')));
  const missingFiles: string[] = [];
  const hashMismatches: string[] = [];
  const capturedBeforeClose: string[] = [];
  const unexpectedFiles = [...files].filter(file => !Object.hasOwn(extension.hashes, file)).sort();
  let verifiedHashes = 0;
  for (const [file, expected] of Object.entries(extension.hashes).sort()) {
    const match = /^([\w.-]+)-(5d|3mo|1mo)\.gz$/.exec(file);
    if (!match) throw new Error(`Invalid chart filename: ${file}`);
    const symbol = normalizeSymbol(match[1]);
    const window = match[2] as Window;
    universe.add(symbol);
    if (!files.has(file)) {
      missingFiles.push(file);
      continue;
    }
    const gz = readFileSync(path.join(folder, file));
    if (createHash('sha256').update(gz).digest('hex') !== expected) {
      hashMismatches.push(file);
      continue;
    }
    verifiedHashes++;
    const early = readYahooChart(gz, symbol, window, dates, tail);
    if (window === '1mo' && early) capturedBeforeClose.push(symbol);
  }

  const symbols = [...universe].sort();
  const latestAvailableDate = [...dates].sort().at(-1);
  if (!latestAvailableDate) throw new Error('No local market dates');
  const datesAfterCutoff = [...dates].filter(date => date > cutoff).sort();
  const compare = (date: string, window: '5d' | '1mo') => crossCheckDualSourceQuotes({
    symbols, primarySource: 'yahoo_' + window, secondarySource: 'yahoo_3mo',
    primaryQuotes: tail[date][window], secondaryQuotes: tail[date]['3mo'],
    maxOhlcDiffPct: 0, // Exact equality for local copies of the same feed.
  });
  const fiveDay = compare(cutoff, '5d');
  const summary = tailDates.map(date => {
    const { check, details } = date === cutoff ? fiveDay : compare(date, '5d');
    return {
      date, status: check.status, comparedSymbols: details.comparedSymbols, maxAbsOhlcDiffPct: check.maxAbsDiffPct,
      ohlcMismatchCount: details.ohlcMismatches.length, volumeAnyDiffCount: details.volumeAnyDiffSymbols.length,
      volumeMismatchCount: details.volumeMismatches.length,
    };
  });
  const oneMonth = compare(cutoff, '1mo');
  const closeDifferences = oneMonth.details.ohlcDifferences.filter(d => d.primary.close !== d.secondary.close);
  const extensionOhlcMismatches = symbols.filter(symbol => {
    const row = extension.rows[cutoff]?.[symbol];
    const quote = tail[cutoff]['3mo'][symbol];
    return !row || !quote || prices.some((field, i) => row[i] !== quote[field]);
  });
  const focusSymbols = ['SPY', 'SHY', 'IEF', 'GLD', 'TLT'];
  const focusQuotes = Object.fromEntries(focusSymbols.map(symbol => [
    symbol, Object.fromEntries(windows.map(window => {
      const bar = tail[cutoff][window][symbol];
      return [window, bar ? { close: bar.close, volume: bar.volume } : null];
    })),
  ]));
  const forwardLedgerReadiness = auditForwardLedgerReadiness({
    repoRoot, latestAvailableMarketDate: latestAvailableDate, ...ledgerOptions,
  });
  const integrityOk = forwardLedgerReadiness.integrityOk && latestAvailableDate === cutoff &&
    !missingFiles.length && !hashMismatches.length && !unexpectedFiles.length &&
    verifiedHashes === symbols.length * windows.length && !extensionOhlcMismatches.length &&
    summary.every(day => day.comparedSymbols === symbols.length) && oneMonth.details.comparedSymbols === symbols.length;
  return {
    integrityOk, cutoff, extensionPath, extensionSha256: createHash('sha256').update(bytes).digest('hex'), directory,
    gzFiles: files.size, verifiedHashes, hashMismatches, missingFiles, unexpectedFiles, symbols: symbols.length,
    latestAvailableDate, datesAfterCutoff, '5dVs3mo': fiveDay, '5dVs3moSummary': summary,
    '1moVs3mo': {
      diagnosticOnly: true, check: oneMonth.check, independentProvider: oneMonth.details.independentProvider,
      comparedSymbols: oneMonth.details.comparedSymbols, closeDiffSymbols: closeDifferences.map(d => d.symbol),
      capturedBeforeCloseSymbols: capturedBeforeClose,
    },
    '1moVs3moCloseDiffCount': closeDifferences.length, '1moCapturedBeforeCloseCount': capturedBeforeClose.length,
    extensionOhlcMismatchCount: extensionOhlcMismatches.length, extensionOhlcMismatches,
    focusSymbols, focusQuotes, forwardLedgerReadiness,
  };
}

export interface ForwardSyncOptions {
  ledgerPath: string;
  anchorStartPath?: string;
  entry?: ForwardDailyEntry | null;
  marketDate?: string | null;
  dualSourceUpdate?: { date: string; check: DualSourceQuoteCheck } | null;
  dryRun?: boolean;
  allowProductionLedgerWrite?: boolean;
  verifyAnchorRunHashes?: boolean;
  repoRoot?: string;
}

export interface ForwardSyncResult {
  action: ForwardLedgerReadiness['status'] | 'would_append' | 'appended' | 'dual_source_updated' | 'dual_source_noop';
  mutated: boolean;
  dryRun: boolean;
  date: string;
  entryCount: number;
  safety: { cronEnabled: false; liveOrdersEnabled: false };
}

function isProductionLedger(file: string, repoRoot: string): boolean {
  // Check file identity too, so alternate roots, case aliases and symlinks cannot bypass opt-in.
  const target = statSync(file);
  return [repoRoot, process.cwd(), path.resolve(__dirname, '../../..')].some(root => {
    const prod = path.resolve(root, 'reports/long-term-track-a/forward-ledger.json');
    if (prod === file) return true;
    if (!existsSync(prod)) return false;
    const stat = statSync(prod);
    return stat.dev === target.dev && stat.ino === target.ino;
  });
}

function assertCheck(check: DualSourceQuoteCheck): void {
  if (!check || !['pending_secondary', 'verified', 'mismatch'].includes(check.status) ||
      typeof check.primarySource !== 'string' || !providerFamily(check.primarySource) ||
      typeof check.secondarySource !== 'string' || !check.secondarySource.trim() ||
      !Array.isArray(check.symbolsChecked) || !check.symbolsChecked.length ||
      check.symbolsChecked.some(s => typeof s !== 'string' || !normalizeSymbol(s)) ||
      (check.maxAbsDiffPct !== null && (!Number.isFinite(check.maxAbsDiffPct) || check.maxAbsDiffPct < 0)) ||
      (check.checkedAt !== null && !validTimestamp(check.checkedAt)) ||
      (check.notes !== undefined && typeof check.notes !== 'string')) {
    throw new Error('Invalid dualSourceCheck');
  }
  if (check.status === 'verified' && (!independent(check.primarySource, check.secondarySource) ||
      check.maxAbsDiffPct === null || check.checkedAt === null)) {
    throw new Error('Verified dualSourceCheck requires an independent comparison');
  }
}

const accounts: LedgerAccountId[] = ['HG', 'H1', 'balanced-20spy-80h1'];

function assertEntry(entry: ForwardDailyEntry): void {
  if (!validTimestamp(entry.recordedAt) ||
      ![entry.isMonthEnd, entry.rebalanceTriggeredStrict, entry.rebalanceTriggeredDriftBand].every(v => typeof v === 'boolean') ||
      ![entry.signals, entry.fills, entry.dividends, entry.cashSweepAccruals, entry.anomalies].every(Array.isArray)) {
    throw new Error('Invalid forward daily entry');
  }
  for (const id of accounts) {
    const s = entry.snapshots?.[id];
    if (!s || ![s.cash, s.receivables].every(v => Number.isFinite(v) && v >= 0) ||
        ![s.pureNav, s.sweptNav].every(v => Number.isFinite(v) && v > 0) || s.sweptNav < s.pureNav - 1e-6) {
      throw new Error(`Invalid snapshot for ${id}: check cash, receivables, pureNav and sweptNav`);
    }
  }
  assertCheck(entry.dualSourceCheck);
}

/** Ignore only the top-level replay timestamp. Nested fields and array order are significant. */
function canonical(payload: ForwardDailyEntry | DualSourceQuoteCheck, ignore: 'recordedAt' | 'checkedAt'): string {
  return JSON.stringify(payload, (key, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort()
      .filter(k => value !== payload || k !== ignore).map(k => [k, value[k]]));
  });
}

export function syncForwardLedgerEntry(options: ForwardSyncOptions): ForwardSyncResult {
  const { repoRoot = process.cwd(), entry, dualSourceUpdate, anchorStartPath, verifyAnchorRunHashes } = options;
  const dryRun = options.dryRun !== false;
  const ledgerPath = path.resolve(repoRoot, options.ledgerPath);
  const ledger = loadForwardLedger(ledgerPath);
  if (entry && dualSourceUpdate) throw new Error('Cannot append and update a dual-source check together');
  const date = entry ? entry.date : dualSourceUpdate ? dualSourceUpdate.date : options.marketDate ?? ledger.anchorCutoff;
  if (typeof date !== 'string') throw new Error('Missing ISO date');
  // Readiness validates the actual calendar date, anchor, run hashes and chronological ordering.
  const readiness = auditForwardLedgerReadiness({
    ledgerPath, repoRoot, anchorStartPath, verifyAnchorRunHashes, latestAvailableMarketDate: date,
  });
  if (!readiness.integrityOk) throw new Error('Forward ledger integrity failed: ' + readiness.errors.join(', '));
  if (!dryRun && options.allowProductionLedgerWrite !== true && isProductionLedger(ledgerPath, repoRoot)) {
    throw new Error('Refusing to mutate production forward-ledger.json without allowProductionLedgerWrite=true');
  }

  function result(action: ForwardSyncResult['action'], next?: ForwardPaperLedgerFile): ForwardSyncResult {
    if (next) {
      assertRecordOnlySafety(next);
      if (!dryRun) saveForwardLedger(next, ledgerPath);
    }
    return {
      action, mutated: !!next && !dryRun, dryRun, date, entryCount: (next ?? ledger).entries.length,
      safety: { cronEnabled: ledger.cronEnabled, liveOrdersEnabled: ledger.liveOrdersEnabled },
    };
  }

  const existing = ledger.entries.find(e => e.date === date);
  if (dualSourceUpdate) {
    if (!existing) throw new Error(`Forward entry not found for date ${date}`);
    const { check } = dualSourceUpdate;
    assertCheck(check);
    if (canonical(existing.dualSourceCheck, 'checkedAt') === canonical(check, 'checkedAt')) {
      return result('dual_source_noop');
    }
    return result('dual_source_updated', updateDualSourceCheck(ledger, date, check));
  }
  if (!entry || readiness.status === 'no_new_session_skip') return result(readiness.status);
  if (existing) {
    if (canonical(existing, 'recordedAt') !== canonical(entry, 'recordedAt')) {
      throw new Error(`Idempotency conflict for date ${date}`);
    }
    return result('already_recorded_noop');
  }
  if (readiness.status !== 'ready_to_append') return result(readiness.status);
  assertEntry(entry);
  return result(dryRun ? 'would_append' : 'appended', appendForwardDailyEntry(ledger, entry));
}
