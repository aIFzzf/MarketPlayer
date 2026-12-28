/** Offline universe inventory only. No strategy signals, returns, orders or SEC transport. */
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { buildCollectionManifestPlan, normalizeCik, validateSecCollectorConfig } from './shadow-value-pit';

const ROOT = 'data/m03g-pit/';
const AS_OF = '2026-12-18';
const YEARS = Array.from({ length: 20 }, (_, i) => 2006 + i);
const WINDOW = 60;
const MINIMUM = 100;
const ACTIVE = 'active_at_20261218';
const REMOVED = 'removed_or_delisted';
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const unique = (values: string[]) => [...new Set(values)].sort(compare);
const positive = (x: number) => Number.isFinite(x) && x > 0;

type Span = [ticker: string, start: string, endExclusive: string, reason: string];
interface Stock { id: string; sector: string; spans: Span[]; sha: string }
interface Manifest { stocks: Stock[]; calendar: string[]; sha: Record<string, string> }
type CsvRow = Record<string, string>;
type Bar = number[]; // calendar index, O, H, L, C, split-scaled shares, lotFactor, dividend
type Panel = ReadonlyMap<number, number | null>;
export interface UniverseData {
  calendar: string[];
  stocks: Stock[];
  panels: ReadonlyMap<string, Panel>;
  snapshots: { date: string; tickers: string[] }[];
}

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

/** Hash the compressed bytes, not the decoded JSON. Never follow a substituted input symlink. */
class Inputs {
  readonly hashes: Record<string, string> = {};

  read(path: string, expected?: string) {
    let current = '';
    for (const part of path.split('/')) {
      check(part && part !== '.' && part !== '..', 'Unsafe input ' + path);
      current = current ? current + '/' + part : part;
      const stat = lstatSync(current);
      check(current === path ? stat.isFile() : stat.isDirectory(), 'Unsafe input ' + current);
    }
    const bytes = readFileSync(path);
    const hash = createHash('sha256').update(bytes).digest('hex');
    check(!expected || hash === expected, 'SHA-256 mismatch: ' + path);
    this.hashes[path] = hash;
    return bytes;
  }

  json<T>(path: string, expected?: string): T {
    const raw = this.read(path, expected);
    return JSON.parse((path.endsWith('.gz') ? gunzipSync(raw) : raw).toString('utf8'));
  }
}

// The three pinned CSVs have one record per line. Preserve quoted commas and doubled quotes.
function csv(bytes: Buffer): CsvRow[] {
  const [header, ...lines] = bytes.toString('utf8').trimEnd().split(/\r?\n/);
  const keys = header.split(',');
  return lines.map(line => {
    const fields: string[] = [];
    let value = '', quoted = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (quoted && line[i + 1] === '"') { value += '"'; i++; }
        else quoted = !quoted;
      } else if (ch === ',' && !quoted) { fields.push(value); value = ''; }
      else value += ch;
    }
    fields.push(value);
    check(!quoted && fields.length === keys.length, 'Malformed CSV: ' + line.slice(0, 50));
    return Object.fromEntries(keys.map((key, i) => [key, fields[i]]));
  });
}

export function dollarVolume(close: number, volume: number, lotFactor: number) {
  // Nominal close = close * lotFactor, nominal shares = volume / lotFactor.
  return positive(close) && positive(volume) && positive(lotFactor) && positive(close * volume)
    ? close * volume : null;
}

interface Yahoo {
  chart: { result: {
    meta: { symbol: string; currency: string };
    timestamp: number[];
    indicators: { quote: { close: number[]; volume: number[] }[] };
    events?: { splits?: Record<string, { date: number; numerator: number; denominator: number }> };
  }[] };
}
const day = (seconds: number) => new Date(seconds * 1000).toISOString().slice(0, 10);

function readPanel(inputs: Inputs, stock: Stock) {
  check(/^[A-Z0-9][A-Z0-9.-]*$/.test(stock.id) && /^[a-f0-9]{64}$/.test(stock.sha), 'Invalid panel id or hash');
  const path = ROOT + 'panel/' + stock.id + '.gz';
  if (!lstatSync(path, { throwIfNoEntry: false })) return undefined;
  return inputs.json<Bar[][]>(path, stock.sha);
}

function verifyUnits(inputs: Inputs, manifest: Manifest) {
  const boundaries: Record<string, string[][]> = {
    AAPL: [['2014-06-06', '2014-06-09'], ['2020-08-28', '2020-08-31']],
    MSFT: [['2020-08-28', '2020-08-31']],
    GOOGL: [['2020-08-28', '2020-08-31'], ['2022-07-15', '2022-07-18']],
    AMZN: [['2020-08-28', '2020-08-31'], ['2022-06-03', '2022-06-06']],
  };
  const comparisons = Object.entries(boundaries).flatMap(([symbol, pairs]) => {
    const panel = readPanel(inputs, manifest.stocks.find(s => s.id === symbol)!);
    check(panel, 'Missing unit proof panel ' + symbol);
    const bars = new Map(panel.flat().map(b => [manifest.calendar[b[0]], b]));
    const raw = inputs.json<Yahoo>(ROOT + 'yahoo/' + symbol + '.gz').chart.result[0];
    check(raw.meta.symbol === symbol && raw.meta.currency === 'USD', 'Invalid Yahoo identity');
    const dates = raw.timestamp.map(day);
    const quote = raw.indicators.quote[0]; // quote.close, never dividend-adjusted adjclose
    return pairs.map(([before, after]) => {
      const split = Object.values(raw.events?.splits ?? {}).find(e => day(e.date) === after);
      const ratio = split ? split.numerator / split.denominator : 1;
      const samples = [before, after].map(date => {
        const i = dates.indexOf(date);
        const b = bars.get(date);
        check(b && i >= 0, 'Missing unit observation ' + symbol + date);
        const [, , , , close, volume, lotFactor] = b;
        const usd = dollarVolume(close, volume, lotFactor);
        const yahooClose = quote.close[i], yahooVolume = quote.volume[i];
        const yahooUsd = yahooClose * yahooVolume;
        check(usd && positive(yahooUsd) && Math.abs(usd / yahooUsd - 1) < 1e-6, 'Panel unit mismatch ' + symbol + date);
        return { date, close, volume, lotFactor, usd, yahooClose, yahooVolume, yahooUsd,
          directRatio: usd / yahooUsd, multipliedRatio: usd * lotFactor / yahooUsd };
      });
      check(ratio === samples[0].lotFactor / samples[1].lotFactor, 'Split mismatch ' + symbol);
      return { symbol, yahooSplitRatio: ratio, samples };
    });
  });
  return { formula: 'close * volume', currency: 'USD', relativeTolerance: 1e-6,
    explanation: 'Split factors cancel between price and shares. Exclude nonpositive or nonfinite inputs, including lotFactor.',
    maxRelativeError: Math.max(...comparisons.flatMap(x => x.samples.map(s => Math.abs(s.directRatio - 1)))), comparisons };
}

// Exact historical ticker pairs only. The local names and class events are checked before ranking.
const PAIRS = [
  ['GOOG', 'GOOGL', 'Google', '2014-04-03'],
  ['DISCA', 'DISCK', 'Discovery Communications', '2014-08-07'],
  ['FOXA', 'FOX', 'Twenty-First Century Fox', '2015-09-21'],
  ['NWSA', 'NWS', 'News Corp', '2015-09-21'],
  ['UA', 'UAA', 'Under Armour', '2016-12-07'],
] as const;

function classEvidence(intervals: CsvRow[], changes: CsvRow[]) {
  return PAIRS.map(([a, b, name, from]) => {
    const companies = [a, b].map(t => intervals.find(r => r.ticker === t && r.start_date <= from
      && from < (r.end_date || '9999'))?.company);
    const event = changes.find(r => r.action === 'add' && r.ticker === b && r.date === from);
    check(companies.every(c => c?.startsWith(name)) && event?.company.startsWith(name), 'Unverified class pair ' + b);
    return { tickers: [a, b], companies, event };
  });
}

function anchorIndex(calendar: string[], year: number) {
  let i = calendar.length - 1;
  while (i >= 0 && calendar[i] > year + '-12-31') i--;
  check(i >= WINDOW - 1 && calendar[i].startsWith(year + '-'), 'Incomplete calendar for ' + year);
  return i;
}

/** Keep only the requested sessions in memory. Never backfill missing sessions from before a window. */
export function loadUniverseData() {
  const inputs = new Inputs();
  const manifest = inputs.json<Manifest>(ROOT + 'manifest.json');
  const { calendar, stocks, sha } = manifest;
  check(calendar.at(-1) === AS_OF && calendar.every((d, i) => !i || d > calendar[i - 1]), 'Invalid trading calendar');
  const unitProof = verifyUnits(inputs, manifest);
  const changes = csv(inputs.read(ROOT + 'sp500_changes.csv', sha.events));
  const intervals = csv(inputs.read(ROOT + 'sp500_ticker_start_end.csv', sha.intervals));
  const snapshots = csv(inputs.read(ROOT + 'members.csv', sha.components))
    .map(r => ({ date: r.date, tickers: r.tickers.split(',') }));
  const classPairs = classEvidence(intervals, changes);
  const sessions = new Set<number>();
  for (const year of YEARS) {
    const end = anchorIndex(calendar, year);
    for (let i = end - WINDOW + 1; i <= end; i++) sessions.add(i);
  }
  const panels = new Map<string, Panel>();
  for (const stock of stocks) {
    const raw = readPanel(inputs, stock);
    if (!raw) continue;
    const panel = new Map<number, number | null>();
    for (const segment of raw) for (const b of segment) {
      if (!sessions.has(b[0])) continue;
      check(!panel.has(b[0]), 'Duplicate session ' + stock.id);
      panel.set(b[0], dollarVolume(b[4], b[5], b[6]));
    }
    panels.set(stock.id, panel);
  }
  return { data: { calendar, stocks, snapshots, panels }, inputs, unitProof, intervals, changes, classPairs };
}

function median(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

interface Security { ticker: string; panelId: string; sector: string }
interface Liquid extends Security { medianDollarVolume: number; validBars: number }
const byLiquidity = (a: Liquid, b: Liquid) =>
  b.medianDollarVolume - a.medianDollarVolume || compare(a.ticker, b.ticker);

function stats(rows: Liquid[]) {
  const values = rows.map(r => r.medianDollarVolume);
  return { min: values.at(-1) ?? null, median: values.length ? median(values) : null, max: values[0] ?? null };
}

const difference = (a: string[], b: string[]) => {
  const other = new Set(b);
  return a.filter(t => !other.has(t)).sort(compare);
};

/** Pure selection boundary. No eventual status, CIK evidence, later snapshots or terminal events enter the score. */
export function buildYearEndCohort(data: UniverseData, year: number, minValidBars = WINDOW) {
  check(Number.isInteger(minValidBars) && minValidBars > 0 && minValidBars <= WINDOW, 'Invalid minValidBars');
  const end = anchorIndex(data.calendar, year);
  const anchorDate = data.calendar[end], start = end - WINDOW + 1;
  const snapshot = data.snapshots.filter(r => r.date <= anchorDate).sort((a, b) => compare(b.date, a.date))[0];
  check(snapshot, 'Missing members snapshot');
  const members: Security[] = [];
  const eligible: Liquid[] = [];
  const excluded: (Security & { validBars: number; invalidBars: number; reason: string })[] = [];
  for (const stock of data.stocks) {
    const live = stock.spans.filter(([, a, z]) => a <= anchorDate && anchorDate < z);
    if (!live.length) continue;
    check(live.length === 1, 'Overlapping spans ' + stock.id);
    const security = { ticker: live[0][0], panelId: stock.id, sector: stock.sector };
    members.push(security);
    const panel = data.panels.get(stock.id);
    const values: number[] = [];
    let invalidBars = 0;
    for (let i = start; i <= end; i++) {
      const usd = panel?.get(i);
      if (usd === undefined) continue;
      if (usd !== null && positive(usd)) values.push(usd);
      else invalidBars++;
    }
    const validBars = values.length;
    if (validBars < minValidBars) excluded.push({ ...security, validBars, invalidBars,
      reason: panel ? 'insufficient_valid_bars' : 'missing_panel' });
    else eligible.push({ ...security, validBars, medianDollarVolume: median(values) });
  }
  const symbols = members.map(m => m.ticker), ids = members.map(m => m.panelId);
  check(unique(symbols).length === members.length && unique(ids).length === members.length, 'Duplicate member');
  const membership = {
    snapshotDate: snapshot.date, snapshotCount: snapshot.tickers.length,
    membersOnlyVsPanelId: difference(snapshot.tickers, ids), panelIdOnly: difference(ids, snapshot.tickers),
    aliases: members.filter(m => m.ticker !== m.panelId).map(({ ticker, panelId }) => ({ ticker, panelId })),
    membersOnly: difference(snapshot.tickers, symbols), manifestOnly: difference(symbols, snapshot.tickers),
  };
  eligible.sort(byLiquidity);
  const dropped = new Set<string>();
  const classDecisions = PAIRS.flatMap(([a, b, , from]) => {
    if (from > anchorDate || !symbols.includes(a) || !symbols.includes(b)) return [];
    const [kept, other] = eligible.filter(r => r.ticker === a || r.ticker === b);
    if (other) dropped.add(other.ticker);
    return [{ pair: [a, b], kept: kept ?? null, dropped: other ?? null,
      unavailable: [a, b].filter(t => excluded.some(r => r.ticker === t)) }];
  });
  const ranked = eligible.filter(r => !dropped.has(r.ticker));
  const top200 = ranked.slice(0, 200).map((r, index) => ({ rank: index + 1, ...r }));
  return { year: year + 1, anchorDate, windowStart: data.calendar[start], minValidBars, membership,
    memberCount: members.length, eligibleSecurities: eligible.length, excludedCount: excluded.length,
    excluded, classDecisions, droppedClasses: dropped.size, eligibleIssuers: ranked.length,
    eligibleDollarVolume: stats(ranked), cohortSize: top200.length, selectedDollarVolume: stats(top200),
    cutoff200: top200[199]?.medianDollarVolume ?? null, top200 };
}

// Everything below is retrospective inventory. Never use this crosswalk to rank an anchor.
type Cohort = ReturnType<typeof buildYearEndCohort>;
type Loaded = ReturnType<typeof loadUniverseData>;

// Expected digests transcribed from reports/shadow-value/pit-readiness-20261228.json.
// A fresh hash by itself would only establish presence, not verification.
const EXPECTED: Record<string, string> = {
  AAPL: 'af4991143f28d3ef37f12126819ee14e0a49362edfb4cebd379e66ffba4d62d5',
  AMZN: '2b30976ed531cd6b84e19f7408ef7145ba5a7e82aae695f1aef2416556283a57',
  GOOGL: '6f9de4e4038ccee3ce380369380e707c4f6ed714a68d704068bcc297bfd4e179',
  META: '5f346bf3daed70e28892f1526877c331e6604ad89049be703abf8f8f5f7dec3f',
  MSFT: '048bebfdc75cd59995431cca0af5fe62c721b4567a6f15e23727450245bd35e1',
  NVDA: '3084f8b528d5ce3cbf6344c89b2a73eed2e1cda289f76cb5291fc8ac31d8fe23',
  TSLA: '642861038f5a13163fd29dfa2186adb39e1333a123a8f2d50509aa363b2fd6b1',
};

function companyFacts(inputs: Inputs) {
  return new Map(Object.entries(EXPECTED).map(([symbol, expectedSha256]) => {
    const path = 'data/sec/' + symbol + '_raw.json';
    const raw = inputs.json<{ cik: number; entityName: string }>(path, expectedSha256);
    return [symbol, { symbol, cik: normalizeCik(raw.cik), entityName: raw.entityName, path, expectedSha256 }];
  }));
}

function seriesId(panelId: string, date: string) {
  // The FOXA span crosses the 2019 spin-off. The old shares briefly traded as TFCFA/TFCF.
  if (panelId === 'FOXA' && date < '2019-03-19') return 'FOX-OLD';
  if (panelId === 'NWSA' && date < '2013-07-01') return 'NWSA-OLD';
  switch (panelId) {
    case 'GOOG': return 'GOOGL';
    case 'FOX': return 'FOXA';
    case 'NWS': return 'NWSA';
    case 'DISCK': return 'DISCA';
    case 'UAA': return 'UA';
    default: return panelId;
  }
}

interface FilingEvent { symbol: string; filingDate: string; url: string; cik?: number; accession: string }
interface Coverage {
  ciks: number[];
  entities?: { cik: number; name: string; start: string; through: string }[];
}
interface FilingMap { coverage: Record<string, Coverage>; events: FilingEvent[] }
interface FilingEvidence {
  cik: string; path: string; symbol: string; filingDate: string; url: string; entity: string | null;
}

export function edgarCik(url: string) {
  const match = /^https:\/\/(?:www\.)?sec\.gov\/Archives\/edgar\/data\/(\d{1,10})\//i.exec(url);
  return match && Number(match[1]) > 0 ? normalizeCik(match[1]) : null;
}

/** Only a symbol-specific filing map with a corroborating SEC filing can supply an ID.
 * An index change URL may be filed by the buyer, replacement, or a third party. */
export function verifyFiling(event: FilingEvent, coverage: Coverage, path: string): FilingEvidence | null {
  const { symbol, filingDate, url, accession } = event;
  const cik = edgarCik(url);
  if (!cik || !coverage.ciks.some(c => normalizeCik(c) === cik)
    || (event.cik !== undefined && normalizeCik(event.cik) !== cik)
    || !/^\d{10}-\d{2}-\d{6}$/.test(accession) || !url.includes('/' + accession.replace(/-/g, '') + '/')) return null;
  const entities = coverage.entities?.filter(e => e.start <= filingDate && filingDate <= e.through);
  if (entities && (entities.length !== 1 || normalizeCik(entities[0].cik) !== cik)) return null;
  return { cik, path, symbol, filingDate, url, entity: entities?.[0].name ?? null };
}

// These archives use the ticker of their SPY/MDY reference holdings, including for earlier filings.
// Require both dates to identify the same issuer when a ticker has been recycled.
const ARCHIVES: [string, string, string][] = [
  ['short-us', 'prior', '2011-09-30'], ['short-us', 'mid2011', '2011-09-30'],
  ['short-us', 'early', '2016-09-30'], ['short-us', 'mid2016', '2016-09-30'],
  ['short-us', 'modern', '2021-12-31'], ['short-us', 'mid', '2021-12-31'],
  ['short-risk', '180', '2016-09-30'], ['short-risk', '233', '2016-09-30'],
  ['short-risk', '80', '2021-12-31'], ['short-risk', '150', '2021-12-31'], ['short-risk', '249', '2021-12-31'],
];

function filingEvidence({ inputs, data }: Loaded) {
  const byTicker = new Map<string, { id: string; start: string; end: string }[]>();
  for (const s of data.stocks) for (const [ticker, start, end] of s.spans) {
    const key = ticker.replace('.', '-');
    if (!byTicker.has(key)) byTicker.set(key, []);
    byTicker.get(key)!.push({ id: s.id, start, end });
  }
  const evidence = new Map<string, Map<string, FilingEvidence>>();
  const manifests = new Map<string, Record<string, { sha256: string }>>();
  const sources = ARCHIVES.map(([dir, tag, referenceDate]) => {
    const base = 'data/' + dir + '/filings/';
    const name = 'filings-' + tag + '.json';
    const suffix = dir === 'short-risk' || ['early', 'modern'].includes(tag) ? '' : '-' + tag;
    const file = base + 'manifest' + suffix + '.json';
    if (!manifests.has(file)) {
      const { snapshots } = inputs.json<{ snapshots: Record<string, { sha256: string }> }>(file);
      manifests.set(file, snapshots);
    }
    return { path: base + name, referenceDate, hash: manifests.get(file)![name].sha256 };
  });
  const audit = [];
  for (const source of [...sources, { path: 'public/data/short-term/earnings-filings.json', referenceDate: '', hash: '' }]) {
    const { path, hash, referenceDate } = source;
    const map = inputs.json<FilingMap>(path, hash);
    let matched = 0, rejectedIdentity = 0, rejectedFiling = 0;
    for (const event of map.events) {
      const spans = byTicker.get(event.symbol.replace('.', '-')) ?? [];
      const idsAt = (date: string) => unique(spans.filter(s => s.start <= date && date < s.end)
        .map(s => seriesId(s.id, date)));
      const ids = idsAt(event.filingDate);
      const reference = referenceDate ? idsAt(referenceDate) : [];
      const reused = new Set(spans.map(s => s.id)).size > 1;
      if (ids.length !== 1 || (referenceDate && reused && !reference.length)
        || (reference.length && (reference.length !== 1 || reference[0] !== ids[0]))) {
        rejectedIdentity++;
        continue;
      }
      const coverage = map.coverage[event.symbol];
      const proof = coverage && verifyFiling(event, coverage, path);
      if (!proof) { rejectedFiling++; continue; }
      const id = ids[0];
      if (!evidence.has(id)) evidence.set(id, new Map());
      const candidates = evidence.get(id)!;
      if (!candidates.has(proof.cik)) candidates.set(proof.cik, proof);
      matched++;
    }
    audit.push({ path, referenceDate: referenceDate || null, events: map.events.length, matched, rejectedIdentity, rejectedFiling });
  }
  return { evidence, audit };
}

export function resolveCik(filings: FilingEvidence[], changeUrls: string[], raw?: { cik: string; path: string }) {
  const candidates = unique(filings.map(e => e.cik));
  const cik = raw?.cik ?? (candidates.length === 1 ? candidates[0] : null);
  const cikSource = raw?.path ?? filings.find(e => e.cik === cik)?.path ?? null;
  const cikStatus = raw ? 'verified_local_companyfacts' : cik ? 'verified_local_filing_map'
    : candidates.length > 1 ? 'ambiguous_review' : 'missing_cik';
  const changeUrlAudit = unique(changeUrls).flatMap(url => {
    const candidate = edgarCik(url);
    return candidate ? [{ url, candidate, independentlyCorroborated: candidate === cik, usedAsIdentity: false }] : [];
  });
  return { cik, cikSource, cikStatus, secCompanyFactsLocal: !!raw, filingEvidence: filings, changeUrlAudit };
}

function seriesHistory(cohorts: Cohort[], loaded: Loaded, raw: ReturnType<typeof companyFacts>,
  evidence: ReturnType<typeof filingEvidence>['evidence']) {
  const { data, changes } = loaded;
  const appearances = new Map<string, { year: number; ticker: string; panelId: string }[]>();
  for (const cohort of cohorts) for (const { ticker, panelId } of cohort.top200) {
    const id = seriesId(panelId, cohort.anchorDate);
    if (!appearances.has(id)) appearances.set(id, []);
    appearances.get(id)!.push({ year: cohort.year, ticker, panelId });
  }
  return [...appearances.keys()].sort(compare).map(id => {
    const rows = appearances.get(id)!;
    const stock = data.stocks.find(s => s.id === id)!;
    const last = stock.spans.at(-1)!;
    const lastManifestSpanEnd = last[2];
    const status = stock.spans.some(([, a, z]) => a <= AS_OF && AS_OF < z) ? ACTIVE : REMOVED;
    const events = changes.filter(r => stock.spans.some(([ticker, start, end]) => r.ticker === ticker
      && ((r.date === start && r.action === 'add') || (r.date === end && r.action === 'remove'))));
    // A continuous ticker can mask a removal. Keep indirect evidence explicitly separate.
    const relatedEvents = changes.filter(r =>
      (id === 'FOX-OLD' && ['TFCFA', 'TFCF'].includes(r.ticker) && r.date.startsWith('2019-03-'))
      || (id === 'CB-OLD' && r.related === 'CB' && ['2016-01-15', '2016-01-19'].includes(r.date))
      || (id === 'IR-OLD' && r.related === 'IR' && r.date === '2020-03-03')
      || (id === 'JCI-OLD' && r.related === 'JCI' && r.date === lastManifestSpanEnd)
      || (id === 'NWSA-OLD' && r.related === 'NWSA' && r.date === lastManifestSpanEnd));
    const identity = resolveCik([...(evidence.get(id)?.values() ?? [])],
      [...events, ...relatedEvents].map(r => r.source), raw.get(id));
    const representatives = unique(rows.map(r => r.panelId)).flatMap(panelId =>
      unique(rows.filter(r => r.panelId === panelId).map(r => r.ticker)).map(ticker => ({
        panelId, ticker, years: rows.filter(r => r.panelId === panelId && r.ticker === ticker).map(r => r.year),
      })));
    return { id, status, lastManifestSpanEnd, spans: stock.spans, events, relatedEvents,
      removal: events.find(r => r.date === lastManifestSpanEnd && r.action === 'remove') ?? null,
      years: rows.map(r => r.year), representatives, ...identity };
  });
}

type Series = ReturnType<typeof seriesHistory>[number];

/** Retain the original series, even when two non-overlapping names share a verified registrant. */
function issuerUnion(series: Series[], { data, intervals, changes }: Loaded) {
  const groups = new Map<string, Series[]>();
  for (const item of series) {
    const key = item.cik ? 'CIK' + item.cik : 'panel:' + item.id;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(item);
  }
  return [...groups.values()].map(group => {
    group.sort((a, b) => a.years[0] - b.years[0]);
    const latest = group.at(-1)!;
    const years = group.flatMap(r => r.years).sort((a, b) => a - b);
    check(new Set(years).size === years.length, 'Duplicate issuer within cohort: ' + latest.id);
    // Two literal ticker-only changes have separate panels even though the company name is unchanged.
    const rename = latest.removal;
    let successor: Stock | undefined;
    if (rename && ['Ticker change', rename.company + ' changed its ticker symbol'].some(prefix =>
      rename.note === prefix + ' from ' + rename.ticker + ' to ' + rename.related + '.')) {
      const add = changes.find(r => r.date === rename.date && r.action === 'add' && r.ticker === rename.related
        && r.related === rename.ticker && r.company === rename.company);
      check(add && intervals.some(r => r.ticker === add.ticker && r.company === add.company && r.start_date === add.date),
        'Unconfirmed ticker-only change');
      successor = data.stocks.find(s => s.spans.some(([t, start]) => t === add.ticker && start === add.date));
      check(successor, 'Missing successor span');
    }
    const lastManifestSpanEnd = successor?.spans.at(-1)?.[2] ?? latest.lastManifestSpanEnd;
    const finalSpans = successor?.spans ?? latest.spans;
    const status = finalSpans.some(([, a, z]) => a <= AS_OF && AS_OF < z) ? ACTIVE : REMOVED;
    const removal = latest.removal ?? latest.relatedEvents.find(r =>
      r.action === 'remove' && r.ticker === 'TFCFA' && r.date === lastManifestSpanEnd) ?? null;
    return { id: latest.id, seriesIds: group.map(r => r.id), yearsInTop200: years.length, years,
      firstCohort: years[0], lastCohort: years.at(-1)!, status, lastManifestSpanEnd,
      tickerOnlySuccessor: successor ? { id: successor.id, spans: successor.spans } : null,
      removal: successor ? null : removal, relatedEvents: latest.relatedEvents,
      cik: latest.cik, cikSource: latest.cikSource,
      cikStatus: latest.cikStatus, secCompanyFactsLocal: latest.secCompanyFactsLocal };
  }).sort((a, b) => compare(a.id, b.id));
}

type Issuer = ReturnType<typeof issuerUnion>[number];

function collectorDryRun(issuers: Issuer[], raw: ReturnType<typeof companyFacts>) {
  const config = { userAgent: 'MarketPlayer PIT', minDelayMs: 125, maxRetries: 3, outputDir: 'data/shadow-value/sec' };
  let missingContactError = '';
  try { validateSecCollectorConfig(config); }
  catch (error) { missingContactError = (error as Error).message; }
  check(missingContactError.includes('contact email'), 'Collector failed open');
  const placeholder = validateSecCollectorConfig({ ...config, userAgent: 'MarketPlayer PIT offline@example.invalid' });
  const targets = issuers.flatMap(i => i.cik ? [{ symbol: i.id, cik: i.cik, expectedSha256: raw.get(i.id)?.expectedSha256 }] : []);
  const { entries, missing } = buildCollectionManifestPlan(placeholder, targets);
  for (const e of entries) {
    const legacy = raw.get(e.symbol);
    // No implicit cache overrides. The only readable companyfacts in this inventory are the seven pins.
    check(legacy ? e.status === 'verified' && e.localPath === legacy.path && e.sha256 === legacy.expectedSha256
      : e.status === 'missing' && !e.localPath, 'Unexpected local collector input ' + e.symbol);
  }
  check(entries.filter(e => e.status === 'verified').length === raw.size, 'Incomplete legacy inventory');
  return { dryRun: true, httpRequests: 0, missingContactRejected: true, missingContactError,
    placeholderAccepted: true, placeholderOnly: true, config: placeholder, targets: entries.length,
    missing: missing.length, verified: entries.length - missing.length, entries };
}

function counts(rows: { status: string }[]) {
  return { total: rows.length, active_at_20261218: rows.filter(i => i.status === ACTIVE).length,
    removed_or_delisted: rows.filter(i => i.status === REMOVED).length };
}

function coverage(rows: Issuer[]) {
  const local = rows.filter(i => i.secCompanyFactsLocal).length;
  return { ...counts(rows), secCompanyFactsLocal: local, withoutCompanyFacts: rows.length - local,
    verifiedCik: rows.filter(i => i.cik).length, verifiedFilingMap: rows.filter(i => i.cikStatus === 'verified_local_filing_map').length,
    missingCik: rows.filter(i => i.cikStatus === 'missing_cik').length,
    ambiguousReview: rows.filter(i => i.cikStatus === 'ambiguous_review').length };
}

function readiness(cohort: Cohort, lookup: Map<string, Issuer>, data: UniverseData) {
  const { calendar } = data;
  const selected = cohort.top200.map(r => ({ sector: r.sector, issuer: lookup.get(seriesId(r.panelId, cohort.anchorDate))! }));
  const exclusions = cohort.excluded.map(r => {
    const issuer = lookup.get(seriesId(r.panelId, cohort.anchorDate));
    const stock = data.stocks.find(s => s.id === r.panelId)!;
    const status = issuer?.status ?? (stock.spans.some(([, a, z]) => a <= AS_OF && AS_OF < z) ? ACTIVE : REMOVED);
    return status;
  });
  const issuers = selected.map(s => s.issuer);
  check(issuers.length === 200 && new Set(issuers).size === 200, 'Expected 200 distinct issuers');
  const local = issuers.filter(i => i.secCompanyFactsLocal).map(i => i.id).sort(compare);
  const bySector = unique([...selected, ...cohort.excluded].map(r => r.sector)).map(sector => {
    const subset = selected.filter(s => s.sector === sector).map(s => s.issuer);
    return { sector, ...coverage(subset), liquidityExclusions: cohort.excluded.filter(r => r.sector === sector).length };
  });
  // Availability of bytes is only an upper bound. The protocol also requires PIT prices, aligned
  // share counts, revisions and terminal settlements. None is certified by this inventory.
  const minimumAdditionalIssuers = Math.max(0, MINIMUM - local.length);
  const decisions = [3, 6, 9, 12].map(month => {
    const prefix = cohort.year + '-' + String(month).padStart(2, '0');
    const sessions = calendar.filter(d => d.startsWith(prefix));
    const observed = sessions.length > 0 && sessions.at(-1)! < AS_OF;
    return { quarter: prefix, decisionDate: observed ? sessions.at(-1)! : null, observed,
      verifiedCompletePitIssuers: 0, gapToVerifiedComplete: MINIMUM, minimumAdditionalIssuers, readyForHistoricalBacktest: false };
  });
  return { ...coverage(issuers), local, minimumPitIssuers: MINIMUM, minimumAdditionalIssuers,
    verifiedCompletePitIssuers: 0, gapToVerifiedComplete: MINIMUM, readyForHistoricalBacktest: false,
    byStatus: [ACTIVE, REMOVED].map(status => ({ status, ...coverage(issuers.filter(i => i.status === status)),
      liquidityExclusions: exclusions.filter(s => s === status).length })),
    bySector, decisions };
}

export function buildReadinessReport(loaded = loadUniverseData()) {
  const { data, inputs, unitProof, intervals, changes, classPairs } = loaded;
  const ranked = YEARS.map(year => buildYearEndCohort(data, year));
  const raw = companyFacts(inputs);
  const { evidence, audit } = filingEvidence(loaded);
  const series = seriesHistory(ranked, loaded, raw, evidence);
  const issuers = issuerUnion(series, loaded);
  const lookup = new Map(issuers.flatMap(i => i.seriesIds.map(id => [id, i] as const)));
  const cohorts = ranked.map(cohort => ({ ...cohort, readiness: readiness(cohort, lookup, data) }));
  const queue = issuers.filter(i => !i.secCompanyFactsLocal).sort((a, b) =>
    b.yearsInTop200 - a.yearsInTop200 || Number(b.status === REMOVED) - Number(a.status === REMOVED) || compare(a.id, b.id))
    .map(({ id, yearsInTop200, status, cik, cikStatus }) => ({ id, yearsInTop200, status, cik, cikStatus,
      next: cik ? 'collect_companyfacts' : 'verify_identity' }));
  const gaps = cohorts.map(c => c.readiness.minimumAdditionalIssuers);
  const membershipGaps = cohorts.filter(c => c.membership.membersOnly.length || c.membership.manifestOnly.length)
    .map(c => ({ anchorDate: c.anchorDate, membersOnly: c.membership.membersOnly, manifestOnly: c.membership.manifestOnly,
      unmatchedIntervals: intervals.filter(r => c.membership.membersOnly.includes(r.ticker)
        && r.start_date <= c.anchorDate && c.anchorDate < (r.end_date || '9999')) }));
  const classCounts = classPairs.map(({ tickers, ...proof }) => ({ tickers, ...proof,
    coPresent: cohorts.filter(c => c.classDecisions.some(d => d.pair[0] === tickers[0])).length,
    dropped: cohorts.filter(c => c.classDecisions.some(d => d.pair[0] === tickers[0] && d.dropped)).length }));
  const edgarChanges = changes.filter(r => edgarCik(r.source));
  return {
    protocol: 'value-quality-v1', inventoryDate: '2026-12-28', marketAsOf: AS_OF,
    mode: 'offline-universe-readiness-only', trialsSpent: 0, readyForHistoricalBacktest: false,
    survivorshipGatePassed: false, minimumPitIssuers: MINIMUM,
    methodology: {
      membership: 'Manifest [start,end) spans. Latest members snapshot on or before each anchor. Raw ticker and panel ID differences precede alias reconciliation.',
      liquidity: 'Last 60 calendar sessions through anchor inclusive, 60 valid bars required. Median USD descending, historical ticker ascending. Deduplicate eligible classes before truncation.',
      identity: 'Rank first. Retrospective series join share classes, splitting old FOXA at the 2019 spin-off. The issuer union joins non-overlapping series only on a shared verified CIK. Exact ticker-only changes with matching company names retain active successors.',
      status: 'Index membership at marketAsOf. Removed includes exits, acquisitions and historical names. It does not assert a legal delisting. 9999 denotes an open span.',
      cik: 'Collection identity only, never a backdated PIT identifier. Require hashed companyfacts or exact filing symbol, time-valid span, coverage and EDGAR archive agreement. Keep distinct CIKs for review. Companyfacts take priority without erasing predecessor evidence.',
      sector: 'Manifest sector for the selected class is diagnostic only. Historical GICS and its effective dates are unverified.',
      gap: 'minimumAdditionalIssuers assumes every local file is usable, including for earlier years. gapToVerifiedComplete counts only certified full PIT inputs. Null decision dates are outside the observed calendar.',
      queue: 'All issuers without local companyfacts, yearsInTop200 descending, removed first on ties, then ID ascending. Resolve unverified CIKs before collection.',
    },
    blockers: [
      'Unreconciled membership or liquidity exclusions can change the historical cutoff. No imputed ranks.',
      'Historical security-to-CIK and sector intervals, predecessor chains, last trades, proceeds, suspensions and settlements require independent verification.',
      'No certified PIT prices, split-aligned shares, filing revision chains or complete accounting snapshots at decision dates.',
      'Fewer than 100 local companyfacts issuers in every cohort. No backtest authorization.',
    ],
    summary: { cohorts: cohorts.length, blockedCohorts: cohorts.filter(c => !c.readiness.readyForHistoricalBacktest).length,
      selected: cohorts.reduce((n, c) => n + c.cohortSize, 0),
      distinctSelectedPanelIds: unique(cohorts.flatMap(c => c.top200.map(r => r.panelId))).length,
      liquidityExclusions: cohorts.reduce((n, c) => n + c.excludedCount, 0),
      zeroValidBars: cohorts.reduce((n, c) => n + c.excluded.filter(r => r.validBars === 0).length, 0),
      droppedClasses: cohorts.reduce((n, c) => n + c.droppedClasses, 0), manifestSeries: counts(series),
      issuerUnion: coverage(issuers),
      byStatus: [ACTIVE, REMOVED].map(status => ({ status, ...coverage(issuers.filter(i => i.status === status)) })),
      queue: counts(queue), minimumAdditionalRange: [Math.min(...gaps), Math.max(...gaps)],
      verifiedCompleteGapPerDate: MINIMUM, observedDecisions: cohorts.flatMap(c => c.readiness.decisions).filter(d => d.observed).length },
    reconciliation: { membershipGaps, classPairs: classCounts,
      aliasesAtAnchors: cohorts.reduce((sum, c) => sum + c.membership.aliases.length, 0),
      manifestOnlyAtAnchors: cohorts.reduce((sum, c) => sum + c.membership.manifestOnly.length, 0),
      membersOnlyAtAnchors: cohorts.reduce((sum, c) => sum + c.membership.membersOnly.length, 0),
      legacySymbolsOutsideAnchors: intervals.filter(r => ['AGN-201503', 'CB-201601'].includes(r.ticker)),
      classPairsAbsentAtAllAnchors: [['BRK.A', 'BRK.B'], ['BF.A', 'BF.B'], ['LBTYA', 'LBTYK']].filter(pair =>
        !cohorts.some(c => pair.every(t => data.stocks.some(s => s.spans.some(([symbol, a, z]) =>
          symbol === t && a <= c.anchorDate && c.anchorDate < z))))),
      missingPanels: data.stocks.filter(s => !data.panels.has(s.id)).map(s => s.id),
      edgarChangeRows: edgarChanges.length, ciksInferredFromChangeUrls: 0,
      filingSources: audit, companyFacts: [...raw.values()] },
    unitProof, cohorts, series, issuers, collectionQueue: queue, collector: collectorDryRun(issuers, raw),
    inputsSha256: Object.fromEntries(Object.entries(inputs.hashes).sort(([a], [b]) => compare(a, b))),
  };
}
