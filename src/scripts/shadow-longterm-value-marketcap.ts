/** Run offline from the repository root with node -r ts-node/register src/scripts/shadow-longterm-value-marketcap.ts. */
import { ok, strictEqual } from 'node:assert';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { CompanyFacts, normalizeCik, SecRow } from '../services/quant/shadow-value-pit';
import {
  COMMON, DEI, DILUTED, inspectShareBasis, instantHistory, ISSUERS, PanelBar,
  RESTATEMENT_TOLERANCE, verifyMarketCapPrefixInvariance,
} from '../services/quant/shadow-longterm-value-marketcap';

export const REPORT_PATH = 'reports/shadow-longterm/value-marketcap-alignment-20261228.json';
const ROOT = 'data/m03g-pit/';
const DATES = [
  '2014-06-30', '2015-12-31', '2018-12-31', '2020-09-30', '2020-12-31', '2021-07-30',
  '2022-06-30', '2022-07-27', '2022-07-28', '2022-09-30', '2022-12-30', '2024-06-28',
  '2024-12-31', '2025-12-31', '2026-02-27',
];
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const day = (seconds: number) => new Date(seconds * 1000).toISOString().slice(0, 10);
const relativeError = (actual: number, expected: number) => Math.abs(actual / expected - 1);
const positive = (n: number) => Number.isFinite(n) && n > 0;
const SPLIT_TAG = 'StockholdersEquityNoteStockSplitConversionRatio1';

class Inputs {
  readonly hashes: Record<string, string> = {};
  read(path: string, expected?: string) {
    let current = '';
    for (const part of path.split('/')) {
      ok(part && part !== '.' && part !== '..', 'Unsafe input path');
      current = current ? current + '/' + part : part;
      const stat = lstatSync(current);
      ok(current === path ? stat.isFile() && stat.nlink === 1 : stat.isDirectory(), 'Unsafe input ' + current);
    }
    const bytes = readFileSync(path);
    this.hashes[path] = digest(bytes);
    if (expected !== undefined) strictEqual(this.hashes[path], expected, 'SHA-256 mismatch ' + path);
    return bytes;
  }
  json<T>(path: string, expected?: string): T {
    const bytes = this.read(path, expected);
    return JSON.parse((path.endsWith('.gz') ? gunzipSync(bytes) : bytes).toString('utf8'));
  }
}

interface Manifest { calendar: string[]; stocks: { id: string; sha: string; spans: string[][] }[] }
interface Yahoo {
  chart: { result: {
    meta: { symbol: string; currency: string };
    timestamp: number[];
    events?: {
      splits?: Record<string, { date: number; numerator: number; denominator: number }>;
      dividends?: Record<string, { date: number; amount: number }>;
    };
    indicators: { quote: { close: number[] }[]; adjclose: { adjclose: number[] }[] };
  }[] };
}

/** Archive QA only. Reconstruct Yahoo nominal quotes from its own event stream.
 * No Yahoo suffix, dividend, or adjusted close enters a PIT calculation. */
function auditArchive(inputs: Inputs, manifest: Manifest, symbol: string) {
  const stock = manifest.stocks.find(s => s.id === symbol);
  ok(stock && /^[a-f0-9]{64}$/.test(stock.sha), 'Missing panel hash ' + symbol);
  const panel = inputs.json<number[][][]>(ROOT + 'panel/' + symbol + '.gz', stock.sha);
  const bars = panel.flat().map(row => ({
    date: manifest.calendar[row[0]], close: row[4], lotFactor: row[6], dividend: row[7],
  }));
  const yahoo = inputs.json<Yahoo>(ROOT + 'yahoo/' + symbol + '.gz').chart.result[0];
  strictEqual(yahoo.meta.symbol, symbol);
  strictEqual(yahoo.meta.currency, 'USD');
  const indices = new Map(yahoo.timestamp.map((t, i) => [day(t), i]));
  strictEqual(indices.size, yahoo.timestamp.length);
  const events = Object.values(yahoo.events?.splits ?? {}).sort((a, b) => a.date - b.date)
    .map(e => ({ date: day(e.date), numerator: e.numerator, denominator: e.denominator, ratio: e.numerator / e.denominator }));
  const dividends = new Map(Object.values(yahoo.events?.dividends ?? {}).map(e => [day(e.date), e.amount]));
  const observations = bars.map(bar => {
    const { date, close, lotFactor, dividend } = bar;
    const j = indices.get(date);
    ok(date && j !== undefined && positive(close) && positive(lotFactor), 'Missing session ' + symbol + date);
    const yahooQuoteClose = yahoo.indicators.quote[0].close[j];
    const yahooAdjClose = yahoo.indicators.adjclose[0].adjclose[j];
    const yahooMultiplier = events.reduce((n, e) => e.date > date ? n * e.ratio : n, 1);
    ok(positive(yahooQuoteClose) && relativeError(lotFactor, yahooMultiplier) < 1e-12, 'Unit mismatch ' + symbol + date);
    const yahooDividend = dividends.get(date) ?? 0;
    ok(Math.abs(dividend - yahooDividend) < 1e-10, 'Dividend mismatch ' + symbol + date);
    const yahooAsTraded = yahooQuoteClose * yahooMultiplier;
    const panelAsTraded = close * lotFactor;
    return { ...bar, yahooQuoteClose, yahooAdjClose, yahooDividend, yahooMultiplier, yahooAsTraded,
      panelAsTraded, absoluteErrorUsd: Math.abs(panelAsTraded - yahooAsTraded) };
  });
  const byDate = new Map(observations.map(o => [o.date, o]));
  const start = manifest.calendar.indexOf(bars[0].date);
  ok(start >= 0 && bars.length === manifest.calendar.length - start
    && bars.every((b, i) => b.date === manifest.calendar[i + start]), 'Incomplete panel ' + symbol);
  const transitions = bars.filter((b, i) => i && bars[i - 1].lotFactor !== b.lotFactor);
  strictEqual(transitions.length, events.length);
  const boundaries = events.map((event, i) => {
    strictEqual(transitions[i].date, event.date);
    const before = observations[bars.indexOf(transitions[i]) - 1], on = byDate.get(event.date)!;
    const panelRatio = before.lotFactor / on.lotFactor;
    ok(relativeError(panelRatio, event.ratio) < 1e-12 && before.absoluteErrorUsd <= 0.01 && on.absoluteErrorUsd <= 0.01);
    return { ...event, panelRatio, before, on };
  });
  const overOneCent = observations.filter(o => o.absoluteErrorUsd > 0.01);
  const dividendSessions = observations.filter(o => o.dividend > 0).length;
  strictEqual(dividendSessions, dividends.size);
  const evidence = { symbol, spans: stock.spans, first: bars[0].date, last: bars.at(-1)!.date,
    sessions: bars.length, dividendSessions, adjCloseDiffers: observations.filter(o =>
      Math.abs(o.yahooAdjClose - o.yahooQuoteClose) > 1e-6).length,
    maxAbsoluteErrorUsd: Math.max(...observations.map(o => o.absoluteErrorUsd)), overOneCent, boundaries };
  return { evidence, bars, byDate };
}
type Archive = ReturnType<typeof auditArchive>;

/** Inspect post-event comparatives separately, at their own first usable session.
 * Do not feed this evidence back into the earlier inter-filing window. */
function auditComparatives(raw: CompanyFacts, bars: readonly PanelBar[], calendar: string[], split: string, ratio: number) {
  const history = instantHistory(raw, COMMON, calendar.at(-1)!);
  const crossed = history.filter(r => r.end < split && r.filed >= split);
  const observations = crossed.map(shares => {
    const asOfDate = calendar.find(d => d > shares.filed)!;
    const basis = inspectShareBasis(raw, shares, bars, asOfDate, calendar);
    const before = history.filter(r => r.end === shares.end && r.filed < split)
      .map(source => ({ source, observedMultiple: shares.val / source.val,
        relativeErrorAfterSplit: relativeError(shares.val, source.val * ratio) }));
    const splitNotes = (raw.facts['us-gaap'][SPLIT_TAG]?.units.pure ?? [])
      .filter(r => r.accn === shares.accn && r.filed === shares.filed);
    return { asOfDate, shares, before, basis, splitNotes,
      observedMultiple: basis.prior ? shares.val / basis.prior.val : null };
  });
  return observations.map(o => {
    // Alphabet Q2 2022 first appeared after the split. The same accession
    // restated FY 2021, but that cannot prove a per-class count for Q2.
    const corroboration = observations.find(p => p.shares.accn === o.shares.accn
      && p.shares.end !== o.shares.end && p.basis.kind === 'restated_filing_basis');
    return { ...o, sameFilingRestatedEnd: corroboration?.shares.end ?? null };
  });
}

function classAudit(raw: CompanyFacts, symbol: string, primary: Archive, goog: Archive) {
  if (symbol !== 'GOOGL' && symbol !== 'META') return null;
  const alphabet = symbol === 'GOOGL';
  const tags = [DEI, COMMON, 'CommonStockSharesIssued', 'WeightedAverageNumberOfSharesOutstandingBasic', DILUTED];
  const counts = tags.map(tag => {
    const taxonomy = tag === DEI ? 'dei' : 'us-gaap';
    const rows: SecRow[] = raw.facts[taxonomy]?.[tag]?.units.shares ?? [];
    return { taxonomy, tag, unit: 'shares', rows: rows.length, latest: rows.at(-1) ?? null };
  });
  const prices = ['2022-07-15', '2022-07-18', '2022-07-28', '2026-02-27'].map(date => ({
    date, classA: primary.byDate.get(date)!.panelAsTraded, classB: null,
    ...(alphabet ? { classC: goog.byDate.get(date)!.panelAsTraded } : {}),
  }));
  return {
    rankingEligibility: 'multi_class_unreconciled_blocked',
    classes: alphabet ? { A: 'GOOGL', B: null, C: 'GOOG' } : { A: 'META', B: null },
    counts, prices, perClassShares: null, totalEquityValue: null,
    finding: alphabet
      ? 'DEI absent. One undimensioned common count is consistent with aggregate issued shares. A/B/C allocation and Class B value cannot be verified.'
      : 'Neither instant tag reports shares. Basic and diluted averages cannot supply A/B outstanding counts or Class B value.',
  };
}

function auditIssuer(symbol: keyof typeof ISSUERS, raw: CompanyFacts, archive: Archive, goog: Archive,
  calendar: string[], controlDates: string[]) {
  strictEqual(normalizeCik(raw.cik), normalizeCik(ISSUERS[symbol]));
  const { bars, byDate, evidence } = archive;
  const history = [...instantHistory(raw, DEI, calendar.at(-1)!), ...instantHistory(raw, COMMON, calendar.at(-1)!)];
  const dates = new Set(DATES);
  if (symbol === 'MSFT' || symbol === 'META') controlDates.forEach(d => dates.add(d));
  const windows = evidence.boundaries.map(event => {
    const { date, ratio, before } = event;
    dates.add(before.date);
    dates.add(date);
    if (!history.some(r => r.filed < date)) {
      return { date, ratio, status: 'no_prior_instant_filing' as const, sessions: 0 };
    }
    const firstFiled = history.map(r => r.filed).filter(d => d >= date).sort()[0];
    const nextSession = calendar.find(d => d > firstFiled);
    ok(firstFiled && nextSession, 'Missing post-split filing ' + symbol);
    const window = calendar.filter(d => d >= date && d <= firstFiled);
    window.forEach(d => dates.add(d));
    dates.add(nextSession);
    return { date, ratio, status: 'observed' as const, sessions: window.length, firstFiled, nextSession,
      comparatives: auditComparatives(raw, bars, calendar, date, ratio) };
  });
  // Intern repeated source bundles without losing the raw accessions, periods or amounts.
  const financialSources: Record<string, unknown> = {};
  const checks = [...dates].sort().map(asOfDate => {
    const { full, ...prefix } = verifyMarketCapPrefixInvariance(raw, bars, asOfDate, { symbol, calendar });
    const { financialSources: sources, ...result } = full;
    const sourceId = digest(Buffer.from(JSON.stringify(sources)));
    financialSources[sourceId] = sources;
    const quote = byDate.get(asOfDate)!;
    ok(quote.absoluteErrorUsd <= 0.01, 'Unreconciled quote ' + symbol + asOfDate);
    const equivalenceError = result.alignedMarketCap === null ? null
      : relativeError(result.alignedMarketCap, result.equivalentMarketCap!);
    ok(equivalenceError === null || equivalenceError <= 1e-12);
    const basisDate = result.basis?.basisDate;
    const yahooSplitFactor = basisDate ? evidence.boundaries.reduce((n, e) =>
      e.date > basisDate && e.date <= asOfDate ? n * e.ratio : n, 1) : null;
    if (yahooSplitFactor !== null) ok(relativeError(result.splitAdjustmentFactor!, yahooSplitFactor) <= 1e-12);
    const yahooMarketCap = result.alignedMarketCap === null ? null
      : quote.yahooAsTraded * (result.rawShares! * yahooSplitFactor!);
    return { ...result, sourceId, prefix, quote, yahooSplitFactor, yahooMarketCap, equivalenceError };
  });
  for (const w of windows) {
    if (w.status !== 'observed') continue;
    const window = checks.filter(c => c.asOfDate >= w.date && c.asOfDate <= w.firstFiled);
    strictEqual(window.length, w.sessions);
    ok(window.every(c => c.shares && c.shares.filed < w.date && c.shares.end < w.date
      && c.splitAdjustmentFactor === w.ratio && c.rankingEligibility === (symbol === 'GOOGL'
        ? 'multi_class_unreconciled_blocked' : 'eligible')), 'Unexpected window basis ' + symbol + w.date);
    const next = checks.find(c => c.asOfDate === w.nextSession)!;
    strictEqual(next.shares?.filed, w.firstFiled);
    if (symbol !== 'GOOGL') strictEqual(next.splitAdjustmentFactor, 1);
  }
  return { symbol, cik: normalizeCik(raw.cik), entityName: raw.entityName,
    classAudit: classAudit(raw, symbol, archive, goog), windows, checks, financialSources };
}

export function buildMarketCapReport() {
  const inputs = new Inputs();
  for (const path of ['docs/value-quality-v1-protocol.md', 'src/services/quant/shadow-value-pit.ts',
    'src/services/quant/shadow-longterm-value-marketcap.ts', 'src/scripts/shadow-longterm-value-marketcap.ts']) {
    inputs.read(path);
  }
  const manifest = inputs.json<Manifest>(ROOT + 'manifest.json');
  const { calendar } = manifest;
  ok(calendar.at(-1) === '2026-12-18' && calendar.every((d, i) => !i || calendar[i - 1] < d));
  const symbols = Object.keys(ISSUERS) as (keyof typeof ISSUERS)[];
  const archives = new Map([...symbols, 'GOOG'].map(s => [s, auditArchive(inputs, manifest, s)]));
  const prices = [...archives.values()].map(a => a.evidence);
  const boundaries = prices.flatMap(a => a.boundaries);
  const controlDates = boundaries.filter(b => b.date >= '2014-06-01').flatMap(b => [b.before.date, b.date]);
  const issuers = symbols.map(symbol => auditIssuer(symbol, inputs.json<CompanyFacts>('data/sec/' + symbol + '_raw.json'),
    archives.get(symbol)!, archives.get('GOOG')!, calendar, controlDates));
  const checks = issuers.flatMap(i => i.checks);
  const windows = issuers.flatMap(i => i.windows).filter(w => w.status === 'observed');
  const comparatives = windows.flatMap(w => w.comparatives);
  const eligible = checks.filter(c => c.rankingEligibility === 'eligible');
  const summary = {
    issuers: issuers.length, priceSeries: prices.length, dailyQuoteChecks: prices.reduce((n, a) => n + a.sessions, 0),
    dividendSessions: prices.reduce((n, a) => n + a.dividendSessions, 0),
    archiveQuoteDifferencesOverOneCent: prices.flatMap(a => a.overOneCent).length,
    splitEvents: boundaries.length, observedWindows: windows.length,
    interFilingSessions: windows.reduce((n, w) => n + w.sessions, 0),
    crossedCommonFacts: comparatives.length,
    verifiedRestatements: comparatives.filter(c => c.basis.kind === 'restated_filing_basis').length,
    unverifiedComparatives: comparatives.filter(c => c.basis.kind === 'unverified').length,
    prefixChecks: checks.length, prefixMismatches: checks.filter(c => !c.prefix.prefixInvariant).length,
    bitIdentical: checks.filter(c => c.prefix.bitIdentical).length,
    rebasedNonUnitPrefixes: checks.filter(c => c.lotFactorAsOf !== 1).length,
    eligible: eligible.length, multiClassBlocked: checks.filter(c => c.multiClass).length,
    dilutedProxyVetoes: checks.filter(c => c.dilutedProxyBlocked).length,
    missingPriceOrShares: checks.filter(c => c.rankingEligibility === 'missing_price_or_shares').length,
    ambiguousBasis: checks.filter(c => c.rankingEligibility === 'split_basis_ambiguous_blocked').length,
    withFcfYield: eligible.filter(c => c.alignedFcfYield !== null).length,
    withEv: eligible.filter(c => c.alignedEv !== null).length,
    maxEquivalenceRelativeError: Math.max(...eligible.map(c => c.equivalenceError!)),
    maxQuoteDifferenceUsd: Math.max(...checks.map(c => c.quote.absoluteErrorUsd)),
    maxYahooCapRelativeError: Math.max(...eligible.map(c => relativeError(c.alignedMarketCap!, c.yahooMarketCap!))),
    maxUnderstatementMultiple: Math.max(...eligible.map(c => c.lotFactorAtBasis!)),
  };
  return {
    protocol: 'value-quality-v1', gate: 4, inventoryDate: '2026-12-28', mode: 'offline-alignment-audit',
    trialsSpent: 0, readyForHistoricalBacktest: false, httpRequests: 0, inputsSha256: inputs.hashes, summary,
    methods: {
      cutoff: 'filed < asOfDate, bars <= asOfDate. Include the filing session in the old-share window.',
      basis: 'Use end unless a split intervened before filing. Require a matching pre-split same-tag, same-end comparative to distinguish unchanged and restated counts.',
      restatementRelativeTolerance: RESTATEMENT_TOLERANCE,
      identity: 'close(t) * lot(t) * [shares * lot(basis) / lot(t)] = close(t) * [shares * lot(basis)]',
      prefix: 'Drop later rows, multiply retained closes by lot(t) and divide retained factors by lot(t). Compare economic outputs and eligibility.',
      relativeTolerance: 1e-12, sampleQuoteToleranceUsd: 0.01,
      prices: 'USD. Yahoo quote.close is split-scaled. Independently restore it using subsequent Yahoo events for archive QA only. Never use dividend-adjusted adjclose for valuation.',
      eligibility: 'Gate 4 market-cap input only. Multi-class veto takes precedence over diluted proxy. Missing FCF or net debt remains null.',
    },
    blockers: ['Only seven issuers. Historical universe and delisting coverage remain unverified.',
      'Alphabet and Meta lack a reconciled per-class equity value. Review unverified comparatives and archive quote discrepancies before historical use.'],
    comparativeExceptions: [
      'AAPL 2013-09-28 common shares fell from 899213000 to 899213 in the last pre-split revision. Both post-split comparatives fit the earlier scale, but the latest anchor conflicts. The selected DEI cover count is separate.',
      'GOOGL 2022-06-30 first appeared in the July 27 filing alongside a restated 2021-12-31 comparative. Post-split scale is indicated but the June count lacks its own pre-split comparator. No class value is inferred.',
    ],
    commonDates: DATES, prices, issuers,
  };
}

export function reportBytes(report: ReturnType<typeof buildMarketCapReport>) {
  return Buffer.from(JSON.stringify(report, null, 2) + '\n');
}

/** Exclusive creation at the sole authorized path, with read-only verification on reruns. */
export function publishReport(bytes: Buffer, path = REPORT_PATH) {
  if (path !== REPORT_PATH) throw new Error('Unsafe report path');
  for (const dir of ['reports', 'reports/shadow-longterm']) {
    if (!lstatSync(dir).isDirectory()) throw new Error('Unsafe report directory');
  }
  let fd: number;
  try {
    fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('Unsafe report target');
    const existing = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const current = fstatSync(existing);
      if (current.dev !== stat.dev || current.ino !== stat.ino || current.nlink !== 1) throw new Error('Report changed');
      if (!readFileSync(existing).equals(bytes)) throw new Error('Refusing to replace different report bytes');
      return 'identical';
    } finally { closeSync(existing); }
  }
  try {
    writeFileSync(fd, bytes);
    fsyncSync(fd);
  } finally { closeSync(fd); }
  return 'created';
}

if (require.main === module) {
  if (process.argv.length !== 2) throw new Error('This offline audit accepts no arguments');
  const report = buildMarketCapReport();
  const bytes = reportBytes(report);
  const result = publishReport(bytes);
  console.log(JSON.stringify({ output: REPORT_PATH, result, bytes: bytes.length, sha256: digest(bytes),
    inputs: Object.keys(report.inputsSha256).length, ...report.summary, trialsSpent: report.trialsSpent,
    readyForHistoricalBacktest: report.readyForHistoricalBacktest }));
}
