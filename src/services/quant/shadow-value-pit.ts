/** Offline SEC companyfacts adapter for value-quality-v1. No strategy or ledger dependencies. */
import { deepStrictEqual, strictEqual } from 'node:assert';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface SecRow {
  start?: string;
  end: string;
  val: number;
  filed: string;
  form: string;
  accn: string;
}

type Concept = { units: Record<string, SecRow[]> };
export interface CompanyFacts {
  cik: string | number;
  entityName: string;
  facts: Record<string, Record<string, Concept>>;
}

export interface PitFact extends SecRow {
  taxonomy: 'us-gaap' | 'dei';
  tag: string;
  unit: 'USD' | 'shares';
}

const flowTags = {
  revenue: ['RevenueFromContractWithCustomerExcludingAssessedTax', 'Revenues', 'SalesRevenueNet',
    'RevenueFromContractWithCustomerIncludingAssessedTax'],
  ebit: ['OperatingIncomeLoss'],
  grossProfit: ['GrossProfit'],
  netIncome: ['NetIncomeLoss', 'ProfitLoss'],
  ocf: ['NetCashProvidedByUsedInOperatingActivities', 'NetCashProvidedByUsedInOperatingActivitiesContinuingOperations'],
  capex: ['PaymentsToAcquirePropertyPlantAndEquipment', 'PaymentsToAcquireProductiveAssets'],
};
const balanceTags = {
  cash: ['CashAndCashEquivalentsAtCarryingValue', 'Cash'],
  equity: ['StockholdersEquity', 'StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest'],
  debtCurrent: ['DebtCurrent'],
  shortTermDebt: ['ShortTermBorrowings', 'ShortTermDebtCurrent', 'CommercialPaper'],
  currentMaturities: ['LongTermDebtCurrent', 'LongTermDebtAndCapitalLeaseObligationsCurrent'],
  longTermDebt: ['LongTermDebtNoncurrent', 'DebtNoncurrent', 'LongTermDebtAndCapitalLeaseObligations'],
  longTermDebtIncludingCurrent: ['LongTermDebt', 'LongTermDebtAndCapitalLeaseObligationsIncludingCurrentMaturities'],
};
const forms = new Set(['10-K', '10-Q', '10-K/A', '10-Q/A']);
const dayMs = 86_400_000;

function validDate(date: unknown): date is string {
  if (typeof date !== 'string' || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(date)) return false;
  const time = Date.parse(date);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === date;
}

function checkDate(asOfDate: string) {
  if (!validDate(asOfDate)) throw new Error('Invalid asOfDate (YYYY-MM-DD)');
}

function nextDay(date: string): string {
  return new Date(Date.parse(date) + dayMs).toISOString().slice(0, 10);
}

// Inclusive fiscal periods, including 52/53-week calendars. Never use SEC fy/fp
// (the filing's fiscal year/period also labels comparative prior-year facts).
function duration(start: string, end: string) {
  const days = (Date.parse(end) - Date.parse(start)) / dayMs + 1;
  if (days >= 60 && days <= 120) return 1;
  if (days >= 150 && days <= 210) return 2;
  if (days >= 240 && days <= 300) return 3;
  if (days >= 330 && days <= 390) return 4;
  return 0;
}

function compare(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function revision(a: SecRow, b: SecRow) {
  return compare(a.filed, b.filed) || compare(a.accn, b.accn);
}

function eligible(row: SecRow, asOfDate: string, isFlow: boolean) {
  if (!row || !validDate(row.filed) || row.filed >= asOfDate || !forms.has(row.form)
    || typeof row.accn !== 'string' || !row.accn.trim()
    || !validDate(row.end) || row.end > row.filed || !Number.isFinite(row.val)) return false;
  if (!isFlow) return row.start === undefined;
  if (!validDate(row.start)) return false;
  const span = duration(row.start, row.end);
  return span > 0 && (span !== 4 || row.form.startsWith('10-K'));
}

/** Resolve revisions per economic period. Alias priority breaks identical filing ties. */
function series(raw: CompanyFacts, asOfDate: string, tags: string[], isFlow: boolean,
  unit: PitFact['unit'] = 'USD', taxonomy: PitFact['taxonomy'] = 'us-gaap'): PitFact[] {
  const periods = new Map<string, PitFact>();
  const ambiguous = new Set<string>();
  for (const tag of tags) {
    const rows = raw.facts[taxonomy]?.[tag]?.units?.[unit];
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      if (!eligible(row, asOfDate, isFlow)) continue;
      const { start, end, val, filed, form, accn } = row;
      const key = (start ?? '') + '/' + end;
      const old = periods.get(key);
      if (!old || revision(row, old) > 0) {
        periods.set(key, { taxonomy, tag, unit, ...(start ? { start } : {}), end, val, filed, form, accn });
        ambiguous.delete(key);
      } else if (old.tag === tag && revision(row, old) === 0 && old.val !== val) {
        // Conflicting same-accession values cannot be resolved by input order.
        ambiguous.add(key);
      }
    }
  }
  return [...periods].filter(([key]) => !ambiguous.has(key)).map(([, fact]) => fact)
    .sort((a, b) => compare(b.end, a.end) || compare(b.start ?? '', a.start ?? ''));
}

export interface PitQuarter {
  start: string;
  end: string;
  value: number;
  method: 'reported' | 'ytd-difference';
  /** In subtraction order for differences. */
  sources: PitFact[];
}

export interface PitTtm {
  value: number | null;
  start: string | null;
  end: string | null;
  ttmMethod: 'annual' | 'four-quarters' | 'annual-plus-ytd-minus-prior-ytd' | null;
  completeFourQuarters: boolean;
  quarters: PitQuarter[];
  /** For annual and bridge methods. Four-quarter evidence lives on each quarter. */
  sources: PitFact[];
  /** Same-window reconciliation only. Never select a method based on its value. */
  bridgeCheck?: { value: number; quartersMinusBridge: number; sources: PitFact[] };
}

type FlowFact = PitFact & { start: string };

function quartersFrom(rows: FlowFact[]) {
  const quarters: PitQuarter[] = [];
  for (const row of rows) {
    const span = duration(row.start, row.end);
    if (span === 1) {
      quarters.push({ start: row.start, end: row.end, value: row.val, method: 'reported', sources: [row] });
      continue;
    }
    for (const prior of rows) {
      if (prior.start !== row.start || duration(prior.start, prior.end) !== span - 1) continue;
      const start = nextDay(prior.end);
      if (duration(start, row.end) !== 1) continue;
      quarters.push({ start, end: row.end, value: row.val - prior.val,
        method: 'ytd-difference', sources: [row, prior] });
    }
  }
  // Prefer an explicitly reported quarter to subtraction for the same interval.
  return quarters.sort((a, b) => Number(a.method !== 'reported') - Number(b.method !== 'reported'));
}

function fourConsecutive(quarters: PitQuarter[], end: string): PitQuarter[] | null {
  function extend(chain: PitQuarter[]): PitQuarter[] | null {
    if (chain.length === 4) return duration(chain[0].start, end) === 4 ? chain : null;
    for (const q of quarters) {
      if (chain.length ? nextDay(q.end) !== chain[0].start : q.end !== end) continue;
      const match = extend([q, ...chain]);
      if (match) return match;
    }
    return null;
  }
  return extend([]);
}

function annualBridge(rows: FlowFact[], latest: FlowFact[], annuals: FlowFact[], end: string) {
  // The previous YTD must be a prefix of that FY. A standalone Q2/Q3 is not YTD.
  for (const ytd of latest) {
    const fy = annuals.find(r => nextDay(r.end) === ytd.start);
    if (!fy) continue;
    const prior = rows.find(r => r.start === fy.start && duration(r.start, r.end) === duration(ytd.start, end)
      && Math.abs((Date.parse(end) - Date.parse(r.end)) / dayMs - 365) <= 7
      && duration(nextDay(r.end), end) === 4);
    if (prior) return { value: fy.val + ytd.val - prior.val, start: nextDay(prior.end), sources: [fy, ytd, prior] };
  }
  return null;
}

function trailing(rows: FlowFact[], end: string | null): PitTtm {
  const missing: PitTtm = { value: null, start: null, end, ttmMethod: null,
    completeFourQuarters: false, quarters: [], sources: [] };
  const latest = rows.filter(r => r.end === end);
  if (!end || !latest.length) return missing;
  const annuals = rows.filter(r => duration(r.start, r.end) === 4);
  const annual = annuals.find(r => r.end === end);
  if (annual) return { ...missing, value: annual.val, start: annual.start, ttmMethod: 'annual',
    completeFourQuarters: true, sources: [annual] };

  const quarters = fourConsecutive(quartersFrom(rows), end);
  const bridge = annualBridge(rows, latest, annuals, end);
  if (quarters) {
    const value = quarters.reduce((sum, q) => sum + q.value, 0);
    const result: PitTtm = { ...missing, value, start: quarters[0].start,
      ttmMethod: 'four-quarters', completeFourQuarters: true, quarters };
    if (bridge && bridge.start === result.start) {
      result.bridgeCheck = { value: bridge.value, quartersMinusBridge: value - bridge.value, sources: bridge.sources };
    }
    return result;
  }
  if (bridge) return { ...missing, ...bridge, ttmMethod: 'annual-plus-ytd-minus-prior-ytd', completeFourQuarters: true };
  return missing;
}

function mapTags<T>(tags: Record<string, string[]>, get: (aliases: string[]) => T) {
  return Object.fromEntries(Object.entries(tags).map(([key, aliases]) => [key, get(aliases)]));
}

function sharesAt(raw: CompanyFacts, asOfDate: string, end: string | null) {
  // DEI cover-page share counts can be dated after the financial statements.
  const dei = series(raw, asOfDate, ['EntityCommonStockSharesOutstanding'], false, 'shares', 'dei');
  const common = series(raw, asOfDate, ['CommonStockSharesOutstanding'], false, 'shares');
  const instant = [...dei, ...common].filter(r => (!end || r.end >= end) && r.val > 0)
    .sort((a, b) => compare(b.end, a.end) || revision(b, a))[0];
  if (instant) return instant;
  return series(raw, asOfDate, ['WeightedAverageNumberOfDilutedSharesOutstanding'], true, 'shares')
    .find(r => (!end || r.end === end) && r.val > 0) ?? null;
}

export function extractPitSnapshot(raw: CompanyFacts, asOfDate: string) {
  checkDate(asOfDate);
  const flows = mapTags(flowTags, tags => series(raw, asOfDate, tags, true) as FlowFact[]);
  const balances = mapTags(balanceTags, tags => series(raw, asOfDate, tags, false));
  // One common statement date. Never silently reuse a discontinued or stale tag.
  const periodEnd = [...Object.values(flows), ...Object.values(balances)]
    .flatMap(rows => rows.length ? [rows[0].end] : []).sort().at(-1) ?? null;
  const ttm = Object.fromEntries(Object.entries(flows).map(([key, rows]) =>
    [key, trailing(rows, periodEnd)])) as Record<keyof typeof flowTags, PitTtm>;
  const balance = Object.fromEntries(Object.entries(balances).map(([key, rows]) =>
    [key, rows.find(r => r.end === periodEnd) ?? null])) as Record<keyof typeof balanceTags, PitFact | null>;
  return { asOfDate, cik: normalizeCik(raw.cik), periodEnd, ttm, balance, shares: sharesAt(raw, asOfDate, periodEnd) };
}

export type PitSnapshot = ReturnType<typeof extractPitSnapshot>;

function debtComponents(b: PitSnapshot['balance']) {
  // DebtCurrent already includes current maturities. LongTermDebt includes them too.
  if (b.debtCurrent && b.longTermDebt) return [b.debtCurrent, b.longTermDebt];
  if (b.shortTermDebt && b.longTermDebtIncludingCurrent) return [b.shortTermDebt, b.longTermDebtIncludingCurrent];
  if (b.longTermDebt && (b.shortTermDebt || b.currentMaturities)) {
    return [b.shortTermDebt, b.currentMaturities, b.longTermDebt].filter((f): f is PitFact => f !== null);
  }
  return null;
}

type Maybe = number | null;
function ratio(n: Maybe, d: Maybe) {
  return n !== null && d !== null && d > 0 && Number.isFinite(n / d) ? n / d : null;
}

/** priceAsOf must already be PIT and on the same split/share-class basis as the share count. */
export function computeFundamentalFactors(snapshot: PitSnapshot, priceAsOf: Maybe = null) {
  const { balance, shares, ttm } = snapshot;
  const components = debtComponents(balance);
  const totalDebt = components ? components.reduce((sum, r) => sum + r.val, 0) : null;
  const netDebt = totalDebt !== null && balance.cash ? totalDebt - balance.cash.val : null;
  const equity = balance.equity?.val ?? null;
  const investedCapital = equity !== null && netDebt !== null ? equity + netDebt : null;
  const marketCap = shares && shares.val > 0 && priceAsOf !== null && Number.isFinite(priceAsOf)
    && priceAsOf > 0 && Number.isFinite(shares.val * priceAsOf) ? shares.val * priceAsOf : null;
  const enterpriseValue = marketCap !== null && netDebt !== null ? marketCap + netDebt : null;
  const fcf = ttm.ocf.value !== null && ttm.capex.value !== null ? ttm.ocf.value - ttm.capex.value : null;
  return {
    marketCap, enterpriseValue, fcf, fcfYield: ratio(fcf, marketCap), ebitToEv: ratio(ttm.ebit.value, enterpriseValue),
    investedCapital, roicBasis: 'pre-tax EBIT / (equity + net debt)', roic: ratio(ttm.ebit.value, investedCapital),
    roe: ratio(ttm.netIncome.value, equity), grossMargin: ratio(ttm.grossProfit.value, ttm.revenue.value),
    ocfToNetIncome: ratio(ttm.ocf.value, ttm.netIncome.value), debtTags: components?.map(r => r.tag) ?? null,
    totalDebt, netDebt, debtToEquity: ratio(totalDebt, equity), netDebtToEbit: ratio(netDebt, ttm.ebit.value),
  };
}

function sha256(data: string | Buffer) {
  return createHash('sha256').update(data).digest('hex');
}

export function filingRange(raw: CompanyFacts) {
  const dates = new Set<string>();
  for (const concepts of Object.values(raw.facts)) {
    for (const concept of Object.values(concepts)) {
      for (const rows of Object.values(concept.units)) {
        for (const row of rows) if (validDate(row?.filed)) dates.add(row.filed);
      }
    }
  }
  const sorted = [...dates].sort();
  if (!sorted.length) throw new Error('No valid filing dates for CIK ' + raw.cik);
  return { earliestFiled: sorted[0], latestFiled: sorted[sorted.length - 1] };
}

function auditSources(raw: CompanyFacts, snapshot: PitSnapshot) {
  const facts = [snapshot.shares, ...Object.values(snapshot.balance),
    ...Object.values(snapshot.ttm).flatMap(t => [
      ...t.sources, ...t.quarters.flatMap(q => q.sources), ...(t.bridgeCheck?.sources ?? []),
    ])]
    .filter((f): f is PitFact => f !== null);
  const lateSources = facts.filter(f => f.filed >= snapshot.asOfDate).length;
  const supersededSources = facts.filter(f => raw.facts[f.taxonomy][f.tag].units[f.unit].some(r =>
    eligible(r, snapshot.asOfDate, f.start !== undefined) && r.start === f.start && r.end === f.end
    && (r.filed > f.filed || (r.filed === f.filed && r.accn > f.accn)))).length;
  strictEqual(lateSources, 0, 'Source was not public at the cutoff');
  strictEqual(supersededSources, 0, 'Source had an eligible later revision');
  return { sourceReferences: facts.length, lateSources, supersededSources };
}

/** Independent physical truncation across *every* taxonomy, concept and unit.
 * Keep even unsupported forms in the prefix. Do not invoke the engine's selector here. */
export function verifyPitPrefixInvariance(raw: CompanyFacts, asOfDate: string) {
  checkDate(asOfDate);
  const prefix: CompanyFacts = { ...raw, facts: {} };
  let excludedFacts = 0;
  let excludedLaterVersions = 0;
  let excludedChangedValues = 0;
  for (const [namespace, concepts] of Object.entries(raw.facts)) {
    const copy: Record<string, Concept> = {};
    for (const [tag, concept] of Object.entries(concepts)) {
      const units: Concept['units'] = {};
      for (const [unit, rows] of Object.entries(concept.units)) {
        const visible = new Map<string, SecRow>();
        const kept: SecRow[] = [];
        const later: SecRow[] = [];
        for (const row of rows) {
          if (!row || !validDate(row.filed)) continue;
          if (row.filed >= asOfDate) {
            excludedFacts++;
            if (forms.has(row.form)) later.push(row);
            continue;
          }
          kept.push({ ...row });
          if (!forms.has(row.form)) continue;
          const key = (row.start ?? '') + '/' + row.end;
          const old = visible.get(key);
          if (!old || revision(row, old) > 0) visible.set(key, row);
        }
        for (const row of later) {
          const old = visible.get((row.start ?? '') + '/' + row.end);
          if (!old) continue;
          excludedLaterVersions++;
          if (old.val !== row.val) excludedChangedValues++;
        }
        units[unit] = kept;
      }
      copy[tag] = { ...concept, units };
    }
    prefix.facts[namespace] = copy;
  }
  const snapshot = extractPitSnapshot(raw, asOfDate);
  const truncated = extractPitSnapshot(prefix, asOfDate);
  deepStrictEqual(snapshot, truncated);
  return { snapshot, prefixInvariant: true, ...auditSources(raw, snapshot),
    excludedFacts, excludedLaterVersions, excludedChangedValues,
    snapshotSha256: sha256(JSON.stringify(snapshot)), prefixSha256: sha256(JSON.stringify(truncated)) };
}

export function normalizeCik(cik: number | string): string {
  if ((typeof cik !== 'string' && typeof cik !== 'number') || !/^\d{1,10}$/.test(String(cik)) || Number(cik) === 0) {
    throw new Error('Expected a positive SEC CIK with at most ten digits');
  }
  return String(cik).padStart(10, '0');
}

export interface SecCollectorConfig {
  userAgent: string;
  minDelayMs: number;
  maxRetries: number;
  outputDir: string;
}

// Disallow redirecting the isolated directory (including any ancestor) through a symlink.
function checkLocalPath(path: string, file: boolean) {
  let current = '';
  const parts = path.split('/');
  for (const segment of parts) {
    current = join(current, segment);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat) return false;
    const safe = file && current === path ? stat.isFile() && stat.nlink === 1 : stat.isDirectory();
    if (!safe) throw new Error('Unsafe SEC path: ' + current);
  }
  return true;
}

export function validateSecCollectorConfig(config: SecCollectorConfig): SecCollectorConfig {
  const { userAgent, minDelayMs, maxRetries, outputDir } = config;
  const contact = /^[A-Za-z][A-Za-z0-9 ._/-]* +([A-Za-z0-9_+%-]+(?:\.[A-Za-z0-9_+%-]+)*)@([A-Za-z0-9.-]+)$/;
  const match = typeof userAgent === 'string' && userAgent.replace(/ \(([^() ]+)\)$/, ' $1').match(contact);
  if (!match || !/^[\x20-\x7e]+$/.test(userAgent) || !/\.[A-Za-z]{2,63}$/.test(match[2])
    || !match[2].split('.').every(label => /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label))) {
    throw new Error('User-Agent must contain an application name and a contact email');
  }
  if (!Number.isSafeInteger(minDelayMs) || minDelayMs < 125 || minDelayMs > 2_147_483_647) {
    throw new Error('minDelayMs must be at least 125 ms and fit a timer');
  }
  if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 3) throw new Error('maxRetries must be 0..3');
  if (typeof outputDir !== 'string' || !/^data\/shadow-value\/sec(?:\/[A-Za-z0-9_-]+)*$/.test(outputDir)) {
    throw new Error('outputDir must stay within data/shadow-value/sec');
  }
  checkLocalPath(outputDir, false);
  return { userAgent, minDelayMs, maxRetries, outputDir };
}

export interface CollectionTarget {
  symbol: string;
  cik: number | string;
  expectedSha256?: string;
}

export function readLocalCompanyFacts(path: string, cik: string | number, expectedSha256?: string) {
  const bytes = readFileSync(path);
  const digest = sha256(bytes);
  if (expectedSha256 !== undefined && digest !== expectedSha256.toLowerCase()) {
    throw new Error('SEC SHA-256 mismatch: ' + path);
  }
  const raw: CompanyFacts = JSON.parse(bytes.toString('utf8'));
  if (normalizeCik(raw.cik) !== normalizeCik(cik) || !raw.entityName?.trim() || !raw.facts?.['us-gaap']
    || !Object.keys(raw.facts['us-gaap']).length) throw new Error('Invalid companyfacts or CIK mismatch: ' + path);
  return { raw, sha256: digest };
}

/** Purely offline. Look in the isolated cache first, then the legacy read-only inputs. */
export function buildCollectionManifestPlan(config: SecCollectorConfig, targets: CollectionTarget[]) {
  const { outputDir } = validateSecCollectorConfig(config);
  const seen = new Set<string>();
  const entries = targets.map(({ symbol, cik: id, expectedSha256 }) => {
    const cik = normalizeCik(id);
    if (seen.has(cik)) throw new Error('Duplicate CIK: ' + cik);
    seen.add(cik);
    if (typeof symbol !== 'string' || !/^[A-Z0-9][A-Z0-9.-]{0,15}$/.test(symbol)) throw new Error('Invalid symbol');
    if (expectedSha256 !== undefined && !/^[a-f0-9]{64}$/i.test(expectedSha256)) throw new Error('Invalid SHA-256');
    const outputPath = outputDir + '/CIK' + cik + '.json';
    const localPath = [outputPath, 'data/sec/' + symbol + '_raw.json'].find(p => checkLocalPath(p, true));
    const local = localPath ? readLocalCompanyFacts(localPath, cik, expectedSha256) : null;
    return { symbol, cik, outputPath, localPath: localPath ?? null, sha256: local?.sha256 ?? null,
      expectedSha256: expectedSha256 ?? null, status: !local ? 'missing' : expectedSha256 ? 'verified' : 'present' };
  });
  return { entries, missing: entries.filter(entry => entry.status === 'missing') };
}
