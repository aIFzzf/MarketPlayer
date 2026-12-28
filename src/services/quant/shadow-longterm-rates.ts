/** Offline calibration only. The locked series and forward ledger are read-only inputs. */
import { createHash } from 'crypto';
import { existsSync, readFileSync } from 'fs';
import { readFile } from 'fs/promises';
import path from 'path';
import { parseTreasury } from '../market-data/treasury';
import { loadForwardLedger, type ForwardAnchorSource, type ForwardPaperLedgerFile } from './forward-paper-ledger';
import { RATE_FILE, RATE_HASH, laggedRates, type RateQuote } from './momentum-cash';

const DAY = 86_400_000;
const H15_HEADER = 'date,RIFLGFCM03_N.B';
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

export interface RateRow { date: string; yieldPct: number }
export type SupplementFormat = 'auto' | 'h15' | 'treasury_curve';
interface ParsedSupplement {
  format: Exclude<SupplementFormat, 'auto'>;
  rows: RateRow[];
  skippedMissing3M: number;
}

function assertDate(date: string): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)) ||
      new Date(date).toISOString().slice(0, 10) !== date) {
    throw new RangeError(`Invalid ISO date: ${date}`);
  }
}

function assertAscending(date: string, previous?: string): void {
  assertDate(date);
  if (previous && date <= previous) throw new RangeError(`Dates must be strictly ascending and unique: ${date}`);
}

function validateRows(rows: RateRow[]): void {
  for (const [i, { date, yieldPct }] of rows.entries()) {
    assertAscending(date, rows[i - 1]?.date);
    if (!Number.isFinite(yieldPct) || yieldPct < -1 || yieldPct > 25) {
      throw new RangeError(`Invalid 3M yield on ${date}: ${yieldPct}`);
    }
  }
}

export function parseFrozenH15Csv(content: string): RateRow[] {
  const [header, ...lines] = content.split(/\r?\n/);
  if (header !== H15_HEADER) throw new Error('Unexpected H.15 header');
  const rows: RateRow[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    const [date, value, extra] = line.split(',');
    if (extra !== undefined || !value || !/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(value.trim())) {
      throw new Error(`Invalid H.15 row: ${line}`);
    }
    rows.push({ date, yieldPct: Number(value) });
  }
  if (!rows.length) throw new Error('No usable H.15 observations');
  validateRows(rows);
  return rows;
}

export function parseSupplementalRateCsv(content: string, format: SupplementFormat = 'auto'): ParsedSupplement {
  const [header, ...lines] = content.split(/\r?\n/);
  if (format === 'h15' || (format === 'auto' && header === H15_HEADER)) {
    return { format: 'h15', rows: parseFrozenH15Csv(content), skippedMissing3M: 0 };
  }
  const clean = (cell: string) => cell.trim().replace(/^"|"$/g, '');
  const columns = header.split(',').map(clean);
  const dateCol = columns.indexOf('Date');
  const rateCol = columns.indexOf('3 Mo');
  if ((format !== 'auto' && format !== 'treasury_curve') || dateCol < 0 || rateCol < 0 ||
      columns.lastIndexOf('Date') !== dateCol || columns.lastIndexOf('3 Mo') !== rateCol) {
    throw new Error('Expected H.15 or Treasury curve header with Date and 3 Mo');
  }

  // parseTreasury uses a Map and omits nonnumeric tenors. Check the raw keys and
  // distinguish missing 3M cells from malformed values before that information is lost.
  const years = new Set<number>();
  const raw3M = new Map<string, string>();
  for (const line of lines) {
    if (!line.trim()) continue;
    const cells = line.split(',');
    if (cells.length !== columns.length) throw new Error('Invalid Treasury column count');
    const match = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(clean(cells[dateCol]));
    if (!match) throw new Error(`Invalid Treasury date: ${cells[dateCol]}`);
    const date = `${match[3]}-${match[1]}-${match[2]}`;
    assertDate(date);
    if (raw3M.has(date)) throw new Error(`Duplicate Treasury date: ${date}`);
    raw3M.set(date, clean(cells[rateCol]));
    years.add(Number(match[3]));
  }
  const rows: RateRow[] = [];
  let skippedMissing3M = 0;
  for (const year of years) {
    for (const { day, rates } of parseTreasury(content, year)) {
      if (Number.isFinite(rates['3M'])) rows.push({ date: day, yieldPct: rates['3M'] });
      else {
        const cell = raw3M.get(day);
        if (cell !== '' && cell !== 'N/A') throw new Error(`Invalid Treasury 3M yield on ${day}: ${cell}`);
        skippedMissing3M++;
      }
    }
  }
  if (!rows.length) throw new Error('No usable Treasury 3M observations');
  if (rows.length + skippedMissing3M !== raw3M.size) throw new Error('Unpaired Treasury observations');
  rows.sort((a, b) => a.date.localeCompare(b.date));
  validateRows(rows);
  return { format: 'treasury_curve', rows, skippedMissing3M };
}

export interface MergedRatesResult {
  rows: RateRow[];
  frozenLastDate: string;
  mergedLastDate: string;
  addedCount: number;
  overlaps: Array<{ date: string; frozenPct: number; supplementalPct: number; absDiffPctPts: number }>;
  maxOverlapDiffPctPts: number;
}

export function mergeForwardRates(
  frozenRows: RateRow[], supplementalRows: RateRow[], { maxOverlapDiffPctPts = 0.05 } = {},
): MergedRatesResult {
  if (!Number.isFinite(maxOverlapDiffPctPts) || maxOverlapDiffPctPts < 0) throw new RangeError('Invalid overlap tolerance');
  if (!frozenRows.length) throw new Error('Empty frozen series');
  validateRows(frozenRows);
  validateRows(supplementalRows);
  const frozenLastDate = frozenRows.at(-1)!.date;
  const frozen = new Map(frozenRows.map(r => [r.date, r.yieldPct]));
  const rows = frozenRows.slice();
  const overlaps: MergedRatesResult['overlaps'] = [];
  for (const row of supplementalRows) {
    const { date, yieldPct: supplementalPct } = row;
    if (date > frozenLastDate) {
      rows.push(row);
      continue;
    }
    if (date < frozenRows[0].date) throw new Error(`Historical backfill forbidden: ${date}`);
    const frozenPct = frozen.get(date);
    if (frozenPct === undefined) throw new Error(`Historical gap injection forbidden: ${date}`);
    const absDiffPctPts = Math.abs(supplementalPct - frozenPct);
    // Decimal quotes exactly 5 bp apart can subtract to slightly more than 0.05.
    const roundoff = maxOverlapDiffPctPts === 0 ? 0 : Number.EPSILON * Math.max(Math.abs(frozenPct), Math.abs(supplementalPct));
    if (absDiffPctPts > maxOverlapDiffPctPts + roundoff) throw new Error(`Overlap conflict on ${date}: ${absDiffPctPts}`);
    overlaps.push({ date, frozenPct, supplementalPct, absDiffPctPts });
  }
  return {
    rows, frozenLastDate, mergedLastDate: rows.at(-1)!.date, addedCount: rows.length - frozenRows.length,
    overlaps, maxOverlapDiffPctPts,
  };
}

export interface LoadedForwardRates extends MergedRatesResult {
  frozenH15: {
    file: string; sha256: string; matchesRateHash: boolean; rows: number;
    firstDate: string; lastDate: string; secondToLastDate: string;
  };
  supplement: (Pick<MergedRatesResult, 'addedCount' | 'overlaps' | 'maxOverlapDiffPctPts'> &
    Pick<ParsedSupplement, 'format' | 'skippedMissing3M'> & { path: string; sha256: string }) | null;
}

export async function loadVerifiedForwardRates(options: {
  repoRoot?: string; supplementPath?: string; supplementFormat?: SupplementFormat;
  expectedSupplementSha256?: string; maxOverlapDiffPctPts?: number;
} = {}): Promise<LoadedForwardRates> {
  const { repoRoot = process.cwd(), supplementPath, expectedSupplementSha256 } = options;
  const bytes = await readFile(path.join(repoRoot, 'public/data', RATE_FILE));
  const hash = sha256(bytes);
  if (hash !== RATE_HASH) throw new Error(`Frozen H.15 SHA-256 mismatch: ${hash}`);
  const frozen = parseFrozenH15Csv(bytes.toString('utf8'));
  const frozenH15 = {
    file: RATE_FILE, sha256: hash, matchesRateHash: true, rows: frozen.length,
    firstDate: frozen[0].date, lastDate: frozen.at(-1)!.date, secondToLastDate: frozen.at(-2)!.date,
  };
  if (supplementPath === undefined) {
    if (expectedSupplementSha256 !== undefined) throw new Error('Supplement SHA-256 requires a supplement path');
    return { ...mergeForwardRates(frozen, [], options), frozenH15, supplement: null };
  }
  const supplementBytes = await readFile(path.resolve(repoRoot, supplementPath));
  const supplementHash = sha256(supplementBytes);
  if (expectedSupplementSha256 !== undefined && supplementHash !== expectedSupplementSha256) {
    throw new Error(`Supplement SHA-256 mismatch: ${supplementHash}`);
  }
  const { rows, format, skippedMissing3M } = parseSupplementalRateCsv(supplementBytes.toString('utf8'), options.supplementFormat);
  const merged = mergeForwardRates(frozen, rows, options);
  const { addedCount, overlaps, maxOverlapDiffPctPts } = merged;
  return {
    ...merged, frozenH15,
    supplement: { path: supplementPath, sha256: supplementHash, format, addedCount, overlaps, maxOverlapDiffPctPts, skippedMissing3M },
  };
}

export interface H15ExpiryAudit {
  lastObservationDate: string | null;
  secondToLastObservationDate: string | null;
  checks: Array<{
    date: string; startDate: string; status: 'pass' | 'throw'; quoteAsOf: string | null;
    yieldPct: number | null; lagDays: number | null; intervalDays: number; error: string | null;
  }>;
  firstFailureDate: string | null;
  minAdditionalObsRequiredForFirstFailure: number;
  requiredWindowForFirstFailure: { afterExclusive: string; beforeExclusive: string } | null;
}

export function auditH15Expiry(rows: RateRow[], candidateDates: string[], anchorPrevDate?: string): H15ExpiryAudit {
  validateRows(rows);
  if (!candidateDates.length) throw new Error('Missing candidate dates');
  const anchor = anchorPrevDate ?? (candidateDates[0] > '2026-12-23' ? '2026-12-23' : undefined);
  const days = anchor === undefined ? candidateDates : [anchor, ...candidateDates];
  days.forEach((date, i) => assertAscending(date, days[i - 1]));
  const audit: H15ExpiryAudit = {
    lastObservationDate: rows.at(-1)?.date ?? null,
    secondToLastObservationDate: rows.at(-2)?.date ?? null,
    checks: [], firstFailureDate: null, minAdditionalObsRequiredForFirstFailure: 0, requiredWindowForFirstFailure: null,
  };
  for (let i = 1; i < days.length; i++) {
    const startDate = days[i - 1];
    const date = days[i];
    const start = Date.parse(startDate);
    try {
      const quote: RateQuote = laggedRates([startDate, date], rows)[1]!;
      audit.checks.push({
        date, startDate, status: 'pass', quoteAsOf: quote.asOf, yieldPct: quote.yieldPct,
        lagDays: (start - Date.parse(quote.asOf)) / DAY, intervalDays: quote.days, error: null,
      });
    } catch (error) {
      // Only reconstruct the rejected quote for diagnostics. laggedRates alone determines pass/fail.
      const prior = rows.filter(row => row.date < startDate);
      const rejected = prior.at(-2);
      const intervalDays = (Date.parse(date) - start) / DAY;
      audit.checks.push({
        date, startDate, status: 'throw', quoteAsOf: rejected?.date ?? null, yieldPct: rejected?.yieldPct ?? null,
        lagDays: rejected ? (start - Date.parse(rejected.date)) / DAY : null, intervalDays,
        error: error instanceof Error ? error.message : String(error),
      });
      if (audit.firstFailureDate !== null) continue;
      audit.firstFailureDate = date;
      if (intervalDays > 7) continue; // No amount of rate data can repair a long session gap.
      const existing = prior.filter(row => Date.parse(row.date) >= start - 10 * DAY).length;
      audit.minAdditionalObsRequiredForFirstFailure = Math.max(0, 2 - existing);
      // Express the inclusive ten-day cutoff as an exclusive calendar-day boundary.
      const lower = new Date(start - 11 * DAY).toISOString().slice(0, 10);
      const last = audit.lastObservationDate;
      audit.requiredWindowForFirstFailure = {
        afterExclusive: last && last > lower && last < startDate ? last : lower, beforeExclusive: startDate,
      };
    }
  }
  return audit;
}

export interface ForwardLedgerReadiness {
  integrityOk: boolean;
  errors: string[];
  status: 'no_new_session_skip' | 'already_recorded_noop' | 'out_of_order_reject' | 'ready_to_append';
  cronEnabled: false;
  liveOrdersEnabled: false;
  anchorCutoff: string;
  forwardStartDate: string;
  latestAvailableMarketDate: string;
  lastEntryDate: string | null;
  entryCount: number;
  runHashes: Record<'HG' | 'H1', string | null>;
  balancedNavDiffUsd: number | null;
}

export function auditForwardLedgerReadiness(options: {
  repoRoot?: string; ledgerPath?: string; anchorStartPath?: string; latestAvailableMarketDate?: string | null;
  verifyAnchorRunHashes?: boolean;
} = {}): ForwardLedgerReadiness {
  const root = options.repoRoot ?? process.cwd();
  const ledgerPath = path.resolve(root, options.ledgerPath ?? 'reports/long-term-track-a/forward-ledger.json');
  const anchorPath = path.resolve(root, options.anchorStartPath ?? 'reports/weekly-momentum/m03h-20261227-235718/forward-start.json');
  // loadForwardLedger calls assertRecordOnlySafety before returning any data.
  const ledger: ForwardPaperLedgerFile = loadForwardLedger(ledgerPath);
  const anchor: ForwardAnchorSource = JSON.parse(readFileSync(anchorPath, 'utf8'));
  const { anchorCutoff, forwardStartDate, cronEnabled, liveOrdersEnabled, entries } = ledger;
  const latestAvailableMarketDate = options.latestAvailableMarketDate ?? anchorCutoff;
  assertDate(anchorCutoff);
  assertDate(forwardStartDate);
  assertDate(latestAvailableMarketDate);
  entries.forEach(entry => assertDate(entry.date));
  const errors: string[] = [];
  if (anchorCutoff !== anchor.cutoff) errors.push('anchorCutoff mismatch');
  if (forwardStartDate !== anchor.nextSession) errors.push('forwardStartDate mismatch');
  if (!ledger.protocolHash || ledger.protocolHash !== anchor.protocolHash) errors.push('protocolHash mismatch');
  const runHashes: ForwardLedgerReadiness['runHashes'] = { HG: null, H1: null };
  for (const id of ['HG', 'H1'] as const) {
    const run = ledger.anchorRuns?.[id];
    const account = anchor.accounts?.[id];
    if (!run?.sha256 || run.sha256 !== account?.sha256) errors.push(`anchorRuns.${id}.sha256 mismatch`);
    if (!run?.run || run.run !== account?.run) {
      errors.push(`anchorRuns.${id}.run mismatch`);
      continue;
    }
    if (!/^[\w.-]+$/.test(run.run)) {
      errors.push(`Invalid anchorRuns.${id}.run`);
      continue;
    }
    const file = path.join(root, 'reports/backtests/weekly-momentum-htv', run.run + '.json');
    if (options.verifyAnchorRunHashes === false) continue;
    if (!existsSync(file)) {
      if (options.verifyAnchorRunHashes) errors.push(`Missing ${id} run file: ${run.run}`);
      continue;
    }
    runHashes[id] = sha256(readFileSync(file));
    if (runHashes[id] !== run.sha256) errors.push(`${id} run file SHA-256 mismatch`);
  }
  for (const id of ['HG', 'H1', 'balanced-20spy-80h1'] as const) {
    if (!ledger.initialSnapshots?.[id]) errors.push(`Missing initialSnapshots.${id}`);
  }
  const nav = ledger.initialSnapshots?.['balanced-20spy-80h1']?.pureNav;
  const reference = anchor.accounts?.H1?.nav;
  const balancedNavDiffUsd = Number.isFinite(nav) && Number.isFinite(reference) ? Math.abs(nav - reference) : null;
  if (balancedNavDiffUsd === null || balancedNavDiffUsd > 1e-6) errors.push('Balanced pureNav mismatch vs H1 nav');

  const lastEntryDate = entries.at(-1)?.date ?? null;
  let status: ForwardLedgerReadiness['status'];
  if (latestAvailableMarketDate <= anchorCutoff || latestAvailableMarketDate < forwardStartDate) status = 'no_new_session_skip';
  else if (entries.some(entry => entry.date === latestAvailableMarketDate)) status = 'already_recorded_noop';
  else if (lastEntryDate && latestAvailableMarketDate < lastEntryDate) status = 'out_of_order_reject';
  else status = 'ready_to_append';
  return {
    integrityOk: !errors.length, errors, status, cronEnabled, liveOrdersEnabled, anchorCutoff, forwardStartDate,
    latestAvailableMarketDate, lastEntryDate, entryCount: entries.length, runHashes, balancedNavDiffUsd,
  };
}
