import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import {
  buildReadinessReport, buildYearEndCohort, dollarVolume, edgarCik, loadUniverseData, resolveCik,
  verifyFiling, type UniverseData,
} from '../src/services/quant/shadow-longterm-value-universe';
import { publishReport, reportBytes, REPORT_PATH } from '../src/scripts/shadow-longterm-value-universe';
import { buildCollectionManifestPlan, validateSecCollectorConfig } from '../src/services/quant/shadow-value-pit';

const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
let loaded: ReturnType<typeof loadUniverseData>;
let report: ReturnType<typeof buildReadinessReport>;

beforeAll(() => {
  const fetch = jest.spyOn(global, 'fetch').mockImplementation(() => { throw new Error('Network forbidden'); });
  try {
    loaded = loadUniverseData();
    report = buildReadinessReport(loaded);
    expect(fetch).not.toHaveBeenCalled();
  } finally { fetch.mockRestore(); }
}, 60_000);

describe('historical membership and causal liquidity', () => {
  test.each(Array.from({ length: 20 }, (_, i) => 2006 + i))('real %i ranks survive truncating future bars, spans and removals', year => {
    const { data } = loaded;
    const full = buildYearEndCohort(data, year);
    const end = data.calendar.indexOf(full.anchorDate);
    const prefix: UniverseData = {
      calendar: data.calendar.slice(0, end + 1),
      snapshots: data.snapshots.filter(s => s.date <= full.anchorDate),
      stocks: data.stocks.map(s => ({
        ...s, spans: s.spans.filter(([, start]) => start <= full.anchorDate)
          .map(([t, start, stop, why]) => stop > full.anchorDate ? [t, start, '9999', ''] : [t, start, stop, why]),
      })),
      panels: new Map([...data.panels].map(([id, panel]) =>
        [id, new Map([...panel].filter(([i]) => i <= end))])),
    };
    expect(full.top200).toHaveLength(200);
    expect(buildYearEndCohort(prefix, year)).toStrictEqual(full);
    expect(full.top200).toStrictEqual(report.cohorts.find(c => c.year === year + 1)!.top200);
  });

  test('closed-open spans, exact 60-session median, no backfill, invalid bars and absent files', () => {
    const calendar = loaded.data.calendar.filter(d => d.startsWith('2020')).slice(-61);
    const anchor = calendar[60];
    const tickers = ['A', 'B', 'C', 'D', 'E'];
    const panels = new Map<string, Map<number, number | null>>();
    for (const t of tickers.slice(0, 4)) {
      panels.set(t, new Map(Array.from({ length: 62 }, (_, i) => [i, i === 0 || i === 61 ? 1e12 : i])));
    }
    panels.get('B')!.delete(60);
    panels.get('C')!.set(45, null);
    const data: UniverseData = {
      calendar, panels, snapshots: [{ date: anchor, tickers }],
      stocks: tickers.map(id => ({ id, sha: '', sector: '', spans: [
        [id, id === 'A' ? anchor : calendar[0], id === 'D' ? anchor : '9999', ''],
      ] })),
    };
    const strict = buildYearEndCohort(data, 2020);
    expect(strict.top200.map(r => [r.ticker, r.medianDollarVolume])).toEqual([['A', 30.5]]);
    expect(strict.excluded.map(r => [r.ticker, r.reason, r.validBars, r.invalidBars])).toEqual([
      ['B', 'insufficient_valid_bars', 59, 0], ['C', 'insufficient_valid_bars', 59, 1], ['E', 'missing_panel', 0, 0],
    ]);
    expect(buildYearEndCohort(data, 2020, 59).top200.map(r => r.ticker)).toEqual(['A', 'B', 'C']);
    for (const n of [0, 1.5, 61]) expect(() => buildYearEndCohort(data, 2020, n)).toThrow(/minValidBars/);
  });

  test('dedup happens before truncation, higher dollar volume wins and exact ties use the PIT ticker', () => {
    const calendar = loaded.data.calendar.filter(d => d.startsWith('2020')).slice(-60);
    const tickers = ['GOOGL', 'GOOG', 'Z', 'A', 'BF.B', 'BRK.B'];
    const panels = new Map(tickers.map(t => [t, new Map(calendar.map((_, i) => [i, t.startsWith('GOOG') ? 2 : 1]))]));
    const data: UniverseData = { calendar, panels, snapshots: [{ date: calendar[0], tickers }],
      stocks: tickers.map(id => ({ id, sector: '', sha: '', spans: [[id, calendar[0], '9999', '']] })) };
    const tied = buildYearEndCohort(data, 2020);
    expect(tied.top200.map(r => r.ticker)).toEqual(['GOOG', 'A', 'BF.B', 'BRK.B', 'Z']);
    expect(tied.classDecisions[0].dropped?.ticker).toBe('GOOGL');
    panels.set('GOOGL', new Map(calendar.map((_, i) => [i, 3])));
    expect(buildYearEndCohort(data, 2020).top200[0].ticker).toBe('GOOGL');
    expect(report.reconciliation.classPairs.map(p => [p.coPresent, p.dropped])).toEqual([
      [12, 12], [8, 8], [11, 9], [11, 11], [6, 6],
    ]);
    for (const c of report.cohorts) {
      expect(c.eligibleIssuers + c.droppedClasses + c.excludedCount).toBe(c.memberCount);
      for (const d of c.classDecisions) {
        if (d.dropped) expect(d.kept!.medianDollarVolume).toBeGreaterThanOrEqual(d.dropped.medianDollarVolume);
        expect(c.top200.filter(s => d.pair.some(t => t === s.ticker)).length).toBeLessThanOrEqual(1);
      }
    }
  });

  test('raw aliases are distinct from substantive membership gaps', () => {
    const first = report.cohorts[0];
    expect(first).toMatchObject({ anchorDate: '2006-12-29', memberCount: 499, excludedCount: 110,
      membership: { snapshotDate: '2006-12-27', snapshotCount: 500, membersOnly: ['PMTC'], manifestOnly: [] } });
    expect(report.reconciliation.membershipGaps).toHaveLength(1);
    expect(report.reconciliation.legacySymbolsOutsideAnchors.map(s => s.ticker)).toEqual(['AGN-201503', 'CB-201601']);
    expect(first.membership.aliases).toEqual(expect.arrayContaining([
      { ticker: 'AGN', panelId: 'AGN-OLD' }, { ticker: 'CB', panelId: 'CB-OLD' }, { ticker: 'ACE', panelId: 'CB' },
      { ticker: 'BF.B', panelId: 'BF-B' }, { ticker: 'GOOG', panelId: 'GOOGL' },
    ]));
    expect(report.cohorts.at(-1)!.membership.aliases).toContainEqual({ ticker: 'BRK.B', panelId: 'BRK-B' });
    expect(report.cohorts.at(-1)!.anchorDate).toBe('2025-12-31');
    expect(report.cohorts.map(c => c.top200[199].ticker)).toEqual(
      'INTU ZMH SYK XRX MAR PCG CCL DHI STX DFS APD D TRV KHC MCHP SO WYNN EXC STZ EQIX'.split(' '));
    for (const c of report.cohorts) {
      expect(c.top200[199].medianDollarVolume).toBe(c.cutoff200);
      expect(c.top200.every((r, i) => r.rank === i + 1 && r.validBars === 60
        && (i === 0 || r.medianDollarVolume <= c.top200[i - 1].medianDollarVolume))).toBe(true);
    }
  });
});

test('Yahoo quote.close × volume across real splits, including a non-splitting control', () => {
  const { comparisons, maxRelativeError } = report.unitProof;
  expect(maxRelativeError).toBeLessThan(1e-6);
  expect(comparisons.map(c => [c.symbol, c.yahooSplitRatio])).toEqual([
    ['AAPL', 7], ['AAPL', 4], ['MSFT', 1], ['GOOGL', 1], ['GOOGL', 20], ['AMZN', 1], ['AMZN', 20],
  ]);
  const yahoo = JSON.parse(gunzipSync(readFileSync('data/m03g-pit/yahoo/AAPL.gz')).toString()).chart.result[0];
  const quote = yahoo.indicators.quote[0];
  const samples = comparisons[1].samples;
  expect(samples.map(s => s.date)).toEqual(['2020-08-28', '2020-08-31']);
  for (const s of samples) {
    const i = yahoo.timestamp.findIndex((ts: number) => new Date(ts * 1000).toISOString().startsWith(s.date));
    expect(s.usd / (quote.close[i] * quote.volume[i])).toBeCloseTo(1, 8);
    expect(s.usd).toBe(dollarVolume(s.close, s.volume, s.lotFactor));
  }
  expect(samples[0].multipliedRatio).toBeCloseTo(4, 8);
  expect(samples[1].multipliedRatio).toBeCloseTo(1, 8);
  expect(dollarVolume(8, 50, 0.1)).toBe(400);
  for (const n of [0, -1, NaN, Infinity]) {
    expect(dollarVolume(1, 10, n)).toBeNull();
    expect(dollarVolume(n, 10, 1)).toBeNull();
    expect(dollarVolume(1, n, 1)).toBeNull();
  }
});

describe('survivorship and local identity evidence', () => {
  test('retain removals and reused tickers, coalesce only verified registrants across years', () => {
    expect(report.summary).toMatchObject({ cohorts: 20, selected: 4000, droppedClasses: 46, liquidityExclusions: 339,
      manifestSeries: { total: 480, active_at_20261218: 326, removed_or_delisted: 154 },
      issuerUnion: { total: 472, active_at_20261218: 328, removed_or_delisted: 144, verifiedCik: 433,
        verifiedFilingMap: 426, secCompanyFactsLocal: 7, missingCik: 25, ambiguousReview: 14 } });
    const issuer = (id: string) => report.issuers.find(i => i.id === id)!;
    expect(issuer('AGN-OLD')).toMatchObject({ cik: '0000850693', lastManifestSpanEnd: '2015-03-23',
      removal: { action: 'remove', ticker: 'AGN', reason: 'acquired' } });
    expect(issuer('AGN').cik).toBe('0001578845');
    expect(issuer('CB-OLD').cik).toBe('0000020171');
    expect(issuer('CB').cik).toBe('0000896159');
    expect(issuer('FOX-OLD')).toMatchObject({ seriesIds: ['NWSA-OLD', 'FOX-OLD'], status: 'removed_or_delisted',
      removal: { date: '2019-03-20', related: 'DIS', reason: 'acquired' } });
    expect(issuer('BK').tickerOnlySuccessor?.id).toBe('BNY');
    expect(issuer('WLTW').tickerOnlySuccessor?.id).toBe('WTW');
    expect(report.issuers.reduce((n, i) => n + i.yearsInTop200, 0)).toBe(4000);
    expect(new Set(report.issuers.flatMap(i => i.seriesIds)).size).toBe(report.series.length);
    for (const i of report.issuers) {
      expect(i.yearsInTop200).toBe(new Set(i.years).size);
      expect(i.firstCohort).toBe(i.years[0]);
      expect(i.lastCohort).toBe(i.years.at(-1));
    }
  });

  test('never infer a target CIK from an acquirer, replacement or conflicting filing', () => {
    const acquisition = loaded.changes.find(r => r.ticker === 'RATL' && r.action === 'remove')!;
    expect(edgarCik(acquisition.source)).toBe('0000051143');
    expect(resolveCik([], [acquisition.source])).toMatchObject({ cik: null, cikSource: null, cikStatus: 'missing_cik' });
    expect(edgarCik('https://www.sec.gov.other/Archives/edgar/data/123/')).toBeNull();
    const old = report.series.find(r => r.id === 'JCI-OLD')!;
    expect(old.cik).toBe('0000053669');
    expect(old.changeUrlAudit).toContainEqual(expect.objectContaining({ candidate: '0000833444',
      independentlyCorroborated: false, usedAsIdentity: false }));
    const ambiguous = report.series.find(s => s.id === 'AVGO')!;
    expect(ambiguous.filingEvidence).toHaveLength(3);
    expect(ambiguous).toMatchObject({ cik: null, cikSource: null, cikStatus: 'ambiguous_review' });
    const { path, symbol, filingDate, url } = old.filingEvidence[0];
    const accession = url.split('/').at(-1)!.slice(0, 20);
    expect(verifyFiling({ symbol, filingDate, url, accession }, { ciks: [833444] }, path)).toBeNull();
    expect(verifyFiling({ symbol, filingDate, url, accession }, { ciks: [53669] }, path)?.cik).toBe(old.cik);
    for (const s of report.series) {
      if (s.cikStatus === 'verified_local_filing_map') {
        expect(s.filingEvidence).toHaveLength(1);
        expect(edgarCik(s.filingEvidence[0].url)).toBe(s.cik);
      } else if (!s.secCompanyFactsLocal) expect(s.cik).toBeNull();
    }
  });

  test('queue keeps all removed issuers and never treats local files as complete PIT snapshots', () => {
    expect(report).toMatchObject({ trialsSpent: 0, readyForHistoricalBacktest: false, survivorshipGatePassed: false });
    expect(report.summary.queue).toEqual({ total: 465, active_at_20261218: 321, removed_or_delisted: 144 });
    expect(report.collectionQueue.map(q => q.id).sort()).toEqual(report.issuers.filter(i => !i.secCompanyFactsLocal).map(i => i.id));
    const sorted = [...report.collectionQueue].sort((a, b) => b.yearsInTop200 - a.yearsInTop200
      || (a.status !== b.status ? (a.status === 'removed_or_delisted' ? -1 : 1) : a.id < b.id ? -1 : 1));
    expect(report.collectionQueue).toEqual(sorted);
    for (const { year, readiness: r } of report.cohorts) {
      expect(r.minimumAdditionalIssuers).toBe(year <= 2015 ? 95 : year <= 2020 ? 94 : 93);
      expect(r.verifiedCompletePitIssuers).toBe(0);
      expect(r.gapToVerifiedComplete).toBe(100);
      expect(r.readyForHistoricalBacktest).toBe(false);
      expect(r.bySector.reduce((n, s) => n + s.total, 0)).toBe(200);
      expect(r.byStatus.reduce((n, s) => n + s.total, 0)).toBe(200);
    }
    expect(report.summary.observedDecisions).toBe(79);
    expect(report.cohorts.at(-1)!.readiness.decisions.at(-1)!.decisionDate).toBeNull();
  });

  test('collector validates the contact, rejects legacy output and dry-runs only verified targets', () => {
    const { config, entries } = report.collector;
    expect(() => validateSecCollectorConfig({ ...config, userAgent: 'MarketPlayer PIT' })).toThrow(/contact email/);
    expect(() => validateSecCollectorConfig({ ...config, outputDir: 'data/sec' })).toThrow(/outputDir/);
    expect(validateSecCollectorConfig(config)).toEqual(config);
    expect(report.collector).toMatchObject({ httpRequests: 0, missingContactRejected: true, verified: 7, missing: 426 });
    expect(new Set(entries.map(e => e.cik)).size).toBe(433);
    expect(entries.every(e => e.outputPath.startsWith('data/shadow-value/sec/CIK'))).toBe(true);
    const verified = entries.filter(e => e.status === 'verified');
    expect(verified.map(e => e.symbol)).toEqual(['AAPL', 'AMZN', 'GOOGL', 'META', 'MSFT', 'NVDA', 'TSLA']);
    for (const e of verified) {
      expect(e.localPath).toBe('data/sec/' + e.symbol + '_raw.json');
      expect(e.sha256).toBe(e.expectedSha256);
      expect(e.sha256).toBe(report.inputsSha256[e.localPath!]);
    }
    expect(() => buildCollectionManifestPlan(config, [{ symbol: 'AAPL', cik: 320193, expectedSha256: '0'.repeat(64) }]))
      .toThrow(/SHA-256 mismatch/);
  });
});

test('every input hash and every report byte reproduce, with no replacement or path escape', () => {
  expect(Object.keys(report.inputsSha256)).toHaveLength(993);
  for (const [file, sha] of Object.entries(report.inputsSha256)) expect(digest(readFileSync(file))).toBe(sha);
  const bytes = reportBytes(report);
  const original = readFileSync(REPORT_PATH);
  expect(bytes.equals(original)).toBe(true);
  expect(publishReport(bytes)).toBe('identical');
  expect(() => publishReport(Buffer.from('different'))).toThrow(/Refusing/);
  for (const path of ['/tmp/test.json', '../reports/test.json', REPORT_PATH + '/../x', 'reports/shadow-longterm/other.json']) {
    expect(() => publishReport(bytes, path)).toThrow(/Unsafe report path/);
  }
  expect(digest(readFileSync(REPORT_PATH))).toBe(digest(original));
}, 30_000);
