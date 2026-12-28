import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { CompanyFacts, SecRow } from '../src/services/quant/shadow-value-pit';
import {
  causalSplitRatio, COMMON, computePitAlignedMarketCapAndFactors as compute, DEI, DILUTED, ISSUERS,
  PanelBar, verifyMarketCapPrefixInvariance,
} from '../src/services/quant/shadow-longterm-value-marketcap';
import {
  buildMarketCapReport, publishReport, REPORT_PATH, reportBytes,
} from '../src/scripts/shadow-longterm-value-marketcap';

const digest = (input: Buffer) => createHash('sha256').update(input).digest('hex');
const read = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
const gzip = (path: string) => JSON.parse(gunzipSync(readFileSync(path)).toString('utf8'));
const calendar: string[] = read('data/m03g-pit/manifest.json').calendar;
function load(symbol: string) {
  const raw: CompanyFacts = read('data/sec/' + symbol + '_raw.json');
  const rows: number[][][] = gzip('data/m03g-pit/panel/' + symbol + '.gz');
  const bars = rows.flat().map(b => ({ date: calendar[b[0]], close: b[4], lotFactor: b[6] }));
  return { raw, bars };
}

let report: ReturnType<typeof buildMarketCapReport>;
beforeAll(() => { report = buildMarketCapReport(); }, 90_000);
const issuer = (symbol: string) => report.issuers.find(i => i.symbol === symbol)!;
const check = (symbol: string, date: string) => issuer(symbol).checks.find(c => c.asOfDate === date)!;
const blocked = { alignedSharesAsOf: null, alignedMarketCap: null, alignedFcfYield: null, alignedEv: null,
  naiveUnalignedMarketCap: null, distortionRatio: null };

describe('raw inter-filing observations', () => {
  // Symbol, cutoff, cover end, filing, cover count, split since cover, total scale error, FCF, net debt.
  const examples = [
    ['AAPL', '2014-06-30', '2014-04-11', '2014-04-24', 861381000, 7, 28, 46737000000, null],
    ['AAPL', '2020-09-30', '2020-07-17', '2020-07-31', 4275634000, 4, 4, 71706000000, 68174000000],
    ['AMZN', '2022-06-30', '2022-04-20', '2022-04-29', 508720481, 20, 20, -24598000000, 13844000000],
    ['NVDA', '2021-07-30', '2021-05-21', '2021-05-26', 623000000, 4, 40, null, 5985000000],
    ['NVDA', '2024-06-28', '2024-05-24', '2024-05-29', 2460000000, 10, 10, 39334000000, 2123000000],
    ['TSLA', '2020-09-30', '2020-07-20', '2020-07-28', 186361726, 5, 15, 907000000, null],
    ['TSLA', '2022-09-30', '2022-07-19', '2022-07-25', 1044490015, 3, 3, 6952000000, null],
    ['MSFT', '2024-06-28', '2024-04-22', '2024-04-25', 7432305794, 1, 1, 70576000000, 45808000000],
  ] as const;
  test.each(examples)('%s at %s uses the last public cover and nominal close',
    (symbol, date, end, filed, val, factor, distortion, fcf, debt) => {
      const { raw, bars } = load(symbol);
      const r = compute(raw, bars, date);
      expect(r).toMatchObject({ rankingEligibility: 'eligible', shares: { tag: DEI, end, filed, val },
        rawShares: val, basis: { kind: 'end_basis', basisDate: end }, splitAdjustmentFactor: factor,
        alignedSharesAsOf: val * factor, ttmFcf: fcf, netDebt: debt });
      const close = bars.find(b => b.date === date)!.close;
      const cap = r.unadjustedCloseAsOf! * (val * factor);
      expect(r.alignedMarketCap).toBe(cap);
      expect(r.naiveUnalignedMarketCap).toBe(close * val);
      expect(r.distortionRatio).toBeCloseTo(1 / distortion, 14);
      expect(cap / (close * (val * distortion))).toBeCloseTo(1, 14);
      expect(r.alignedFcfYield).toBe(fcf === null ? null : fcf / cap);
      expect(r.alignedEv).toBe(debt === null ? null : cap + debt);

      // Derive both multipliers from Yahoo events, independently of the panel and report builder.
      const y = gzip('data/m03g-pit/yahoo/' + symbol + '.gz').chart.result[0];
      const day = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);
      const i = y.timestamp.map(day).indexOf(date);
      const events: { date: number; numerator: number; denominator: number }[] = Object.values(y.events?.splits ?? {});
      const scale = (from: string) => events.filter(e => day(e.date) > from)
        .reduce((n, e) => n * e.numerator / e.denominator, 1);
      expect(scale(end) / scale(date)).toBe(factor);
      const yahooNominal = y.indicators.quote[0].close[i] * scale(date);
      expect(Math.abs(yahooNominal - r.unadjustedCloseAsOf!)).toBeLessThan(0.01);
      expect(cap / (yahooNominal * val * factor)).toBeCloseTo(1, 6);
    });

  test('all Yahoo transitions, including pre-SEC history and GOOG-specific events, are accounted for', () => {
    const events = Object.fromEntries(report.prices.map(a => [a.symbol, a.boundaries.map(b => [b.date, b.ratio])]));
    expect(events).toEqual({
      AAPL: [['2005-02-28', 2], ['2014-06-09', 7], ['2020-08-31', 4]],
      AMZN: [['2022-06-06', 20]], GOOGL: [['2014-04-03', 1.998], ['2022-07-18', 20]],
      GOOG: [['2014-03-27', 2.002], ['2015-04-27', 1.0027455], ['2022-07-18', 20]],
      NVDA: [['2006-04-07', 2], ['2007-09-11', 1.5], ['2021-07-20', 4], ['2024-06-10', 10]],
      TSLA: [['2020-08-31', 5], ['2022-08-25', 3]], MSFT: [], META: [],
    });
    expect(report.summary).toMatchObject({ dailyQuoteChecks: 42165, dividendSessions: 239, splitEvents: 15,
      observedWindows: 8, interFilingSessions: 284, archiveQuoteDifferencesOverOneCent: 4 });
    for (const archive of report.prices) {
      for (const event of archive.boundaries) {
        expect(event.before.lotFactor / event.on.lotFactor).toBeCloseTo(event.ratio, 12);
        expect(event.on.date).toBe(event.date);
      }
      for (const diff of archive.overOneCent) expect(check(archive.symbol, diff.date)).toBeUndefined();
    }
    expect(check('AAPL', '2005-02-28')).toMatchObject({ ...blocked, rankingEligibility: 'missing_price_or_shares' });
    expect(check('AAPL', '2014-06-30').quote.yahooAdjClose).not.toBe(check('AAPL', '2014-06-30').quote.yahooQuoteClose);
  });

  test('same-day filings are excluded for every session up through the first post-split filing', () => {
    for (const i of report.issuers) for (const w of i.windows) {
      if (w.status !== 'observed') continue;
      const sessions = calendar.filter(d => d >= w.date && d <= w.firstFiled);
      expect(sessions).toHaveLength(w.sessions);
      const on = check(i.symbol, w.date);
      for (const d of sessions) {
        const c = check(i.symbol, d);
        expect(c.shares).toEqual(on.shares);
        expect(c.splitAdjustmentFactor).toBe(w.ratio);
        expect(c.yahooSplitFactor).toBe(w.ratio);
      }
      const next = check(i.symbol, w.nextSession);
      expect(next.shares!.filed).toBe(w.firstFiled);
      if (i.symbol !== 'GOOGL') expect(next.splitAdjustmentFactor).toBe(1);
    }
  });
});

describe('historical comparatives and class vetoes', () => {
  test('real same-end revisions do not receive the split twice, even when selected in isolation', () => {
    const { raw, bars } = load('AAPL');
    const rows = raw.facts['us-gaap'][COMMON].units.shares.filter(r => r.end === '2019-09-28');
    const facts = { ...raw, facts: { 'us-gaap': { [COMMON]: { units: { shares: rows } } } } };
    const old = compute(facts, bars, '2020-10-30'), next = compute(facts, bars, '2020-11-02');
    expect(old).toMatchObject({ rawShares: 4443236000, splitAdjustmentFactor: 4, alignedSharesAsOf: 17772944000 });
    expect(next).toMatchObject({ rawShares: 17772945000, splitAdjustmentFactor: 1, alignedSharesAsOf: 17772945000,
      basis: { kind: 'restated_filing_basis', basisDate: '2020-10-30', prior: { val: 4443236000 } } });
    expect(verifyMarketCapPrefixInvariance(facts, bars, '2020-10-30').bitIdentical).toBe(true);
    expect(report.summary).toMatchObject({ crossedCommonFacts: 16, verifiedRestatements: 13, unverifiedComparatives: 3 });
    const ambiguous = issuer('AAPL').windows.find(w => w.date === '2014-06-09')!.comparatives![0];
    expect(ambiguous.basis).toMatchObject({ kind: 'unverified', prior: { val: 899213 } });
    expect(ambiguous.before[0].source.val).toBe(899213000);
    expect(ambiguous.before[0].observedMultiple).toBeCloseTo(7, 4);
    delete raw.facts.dei[DEI];
    expect(compute(raw, bars, '2014-06-30')).toMatchObject({ ...blocked, rawShares: 861745,
      rankingEligibility: 'split_basis_ambiguous_blocked', basis: { reason: 'unexplained_same_tag_revision' } });
  });

  test('Alphabet Q2 first disclosed after the split stays blocked despite the comparative in the same filing', () => {
    expect(check('GOOGL', '2022-07-27')).toMatchObject({ ...blocked, splitAdjustmentFactor: 20, rawShares: 658763000 });
    expect(check('GOOGL', '2022-07-28')).toMatchObject({ ...blocked, rawShares: 13078000000,
      shares: { end: '2022-06-30', filed: '2022-07-27', accn: '0001652044-22-000071' },
      basis: { kind: 'unverified', reason: 'no_unique_pre_split_comparative' } });
    const w = issuer('GOOGL').windows.find(w => w.date === '2022-07-18')!;
    expect(w.comparatives!.find(c => c.shares.end === '2022-06-30')!.sameFilingRestatedEnd).toBe('2021-12-31');
    expect(w.comparatives![0].basis).toMatchObject({ kind: 'restated_filing_basis', prior: { val: 662121000 } });
    const audit = issuer('GOOGL').classAudit!;
    expect(audit.classes).toEqual({ A: 'GOOGL', B: null, C: 'GOOG' });
    expect(audit.counts.slice(0, 2).map(t => t.rows)).toEqual([0, 84]);
    expect(audit.prices.every(p => p.classA !== p.classC && p.classB === null)).toBe(true);
  });

  test('META has neither instant count. Its diluted average is diagnostic only and cannot override the class veto', () => {
    expect(issuer('META').classAudit!.counts.slice(0, 2).map(t => t.rows)).toEqual([0, 0]);
    expect(check('META', '2024-06-28')).toMatchObject({ ...blocked, shares: { tag: DILUTED },
      dilutedProxyBlocked: true, lotFactorAsOf: 1, rankingEligibility: 'multi_class_unreconciled_blocked' });
    for (const symbol of ['META', 'GOOGL']) {
      const { raw, bars } = load(symbol);
      expect(compute(raw, bars, '2024-06-28', { multiClass: false, symbol: 'MSFT' }))
        .toMatchObject({ ...blocked, rankingEligibility: 'multi_class_unreconciled_blocked' });
      expect(issuer(symbol).checks.every(c => c.rankingEligibility === 'multi_class_unreconciled_blocked'
        && c.alignedMarketCap === null && c.alignedFcfYield === null && c.alignedEv === null)).toBe(true);
    }
    const { raw, bars } = load('MSFT');
    delete raw.facts.dei[DEI];
    delete raw.facts['us-gaap'][COMMON];
    expect(compute(raw, bars, '2024-06-28')).toMatchObject({ ...blocked, shares: { tag: DILUTED },
      rankingEligibility: 'diluted_proxy_blocked' });
  });
});

describe('strict causality and failure modes', () => {
  const dates = ['2020-08-26', '2020-08-27', '2020-08-28', '2020-08-31', '2020-09-01', '2020-09-02'];
  const bars: PanelBar[] = dates.map((date, i) => ({ date, close: 10, lotFactor: i < 3 ? 12 : 3 }));
  const row = (val: number, filed: string): SecRow => ({ end: dates[0], val, filed, accn: filed, form: '10-Q' });
  const facts = (...shares: SecRow[]): CompanyFacts => ({ cik: ISSUERS.AAPL, entityName: 'fixture',
    facts: { 'us-gaap': { [COMMON]: { units: { shares } } } } });
  const old = row(100, dates[1]), cutoff = dates[5];
  test('an unchanged comparative needs the split, a restated one does not, and absent/conflicting anchors fail closed', () => {
    expect(compute(facts(old, row(100, dates[4])), bars, cutoff)).toMatchObject({
      basis: { kind: 'confirmed_end_basis' }, alignedSharesAsOf: 400, alignedMarketCap: 12000 });
    expect(compute(facts(old, row(400, dates[4])), bars, cutoff)).toMatchObject({
      basis: { kind: 'restated_filing_basis' }, splitAdjustmentFactor: 1, alignedMarketCap: 12000 });
    for (const raw of [facts(row(400, dates[4])), facts(old, row(200, dates[4])),
      facts(old, row(99, dates[1]), row(400, dates[4]))]) {
      expect(compute(raw, bars, cutoff)).toMatchObject({ ...blocked, rankingEligibility: 'split_basis_ambiguous_blocked' });
    }
    expect(compute(facts(old, row(400, cutoff)), bars, cutoff)).toMatchObject({ rawShares: 100, splitAdjustmentFactor: 4 });
  });

  test('missing observations, duplicates, invalid multipliers and mismatched identifiers cannot qualify', () => {
    for (const bad of [bars.slice(1), [...bars, bars[5]], bars.filter((_, i) => i !== 3),
      bars.map((b, i) => i === 2 ? { ...b, lotFactor: 0 } : b)]) {
      expect(compute(facts(old), bad, cutoff, { calendar: dates })).toMatchObject({
        ...blocked, rankingEligibility: 'split_basis_ambiguous_blocked' });
    }
    expect(compute(facts(old), bars, cutoff, { symbol: 'TSLA' })).toMatchObject(blocked);
    expect(compute(facts(old), bars.slice(0, -1), cutoff)).toMatchObject({ ...blocked, rankingEligibility: 'missing_price_or_shares' });
    expect(compute(facts(), bars, cutoff)).toMatchObject({ ...blocked, rankingEligibility: 'missing_price_or_shares' });
    expect(causalSplitRatio(bars, dates[0], dates[3])).toBe(4);
    expect(causalSplitRatio(bars, dates[3], dates[3])).toBe(1);
    expect(causalSplitRatio(bars, cutoff, dates[3])).toBeNull();
  });

  test('an extra future split, quote and later filing cannot move historical factors', () => {
    const { raw, bars } = load('AAPL');
    const date = '2020-09-30', original = compute(raw, bars, date);
    const scaled = bars.filter(b => b.date <= date).map(b => ({ date: b.date, close: b.close / 8, lotFactor: b.lotFactor * 8 }));
    scaled.push({ date: '2020-10-01', lotFactor: 1, close: 9999 });
    raw.facts.dei[DEI].units.shares.push({ ...row(1, '2020-10-01'), end: date });
    const proof = verifyMarketCapPrefixInvariance(raw, scaled, date);
    expect(proof.prefixLotFactorAsOf).toBe(1);
    expect(proof.excludedBars).toBe(1);
    expect(proof.excludedFacts).toBeGreaterThan(0);
    expect(proof.full.naiveUnalignedMarketCap).toBe(original.naiveUnalignedMarketCap! / 8);
    expect(proof.replay).toMatchObject({ alignedMarketCap: original.alignedMarketCap,
      alignedFcfYield: original.alignedFcfYield, alignedEv: original.alignedEv, rankingEligibility: 'eligible' });
  });

  test('every issuer and inter-filing cutoff replays after physical truncation and rebasing', () => {
    expect(report.summary).toMatchObject({ prefixChecks: 434, bitIdentical: 434, prefixMismatches: 0,
      rebasedNonUnitPrefixes: 148, eligible: 372, multiClassBlocked: 56, dilutedProxyVetoes: 31,
      missingPriceOrShares: 6, withFcfYield: 335, withEv: 239, maxUnderstatementMultiple: 40 });
    expect(report.summary.maxEquivalenceRelativeError).toBeLessThan(1e-12);
    for (const symbol of Object.keys(ISSUERS)) {
      const i = issuer(symbol);
      expect(i.checks.map(c => c.asOfDate)).toEqual(expect.arrayContaining(report.commonDates));
      for (const c of i.checks) {
        expect(c.prefix.prefixLotFactorAsOf).toBe(1);
        expect(c.prefix.excludedBars).toBeGreaterThan(0);
        expect(c.prefix.replay).toMatchObject({ alignedMarketCap: c.alignedMarketCap,
          alignedFcfYield: c.alignedFcfYield, alignedEv: c.alignedEv, rankingEligibility: c.rankingEligibility });
        expect(i.financialSources[c.sourceId]).toBeDefined();
        if (c.shares) expect(c.shares.filed < c.asOfDate).toBe(true);
      }
    }
  });
});

test('published bytes reproduce with all input hashes, zero trials and exclusive path protection', () => {
  expect(report).toMatchObject({ trialsSpent: 0, readyForHistoricalBacktest: false, httpRequests: 0 });
  expect(Object.keys(report.inputsSha256)).toHaveLength(28);
  for (const [path, hash] of Object.entries(report.inputsSha256)) expect(digest(readFileSync(path))).toBe(hash);
  const bytes = reportBytes(report);
  const saved = readFileSync(REPORT_PATH);
  expect(bytes.equals(saved)).toBe(true);
  expect(publishReport(bytes)).toBe('identical');
  expect(() => publishReport(Buffer.from('different'))).toThrow(/Refusing/);
  for (const path of ['/tmp/other.json', '../' + REPORT_PATH, REPORT_PATH + '/..', 'reports/shadow-longterm/other.json']) {
    expect(() => publishReport(bytes, path)).toThrow(/Unsafe report path/);
  }
  expect(digest(readFileSync(REPORT_PATH))).toBe(digest(saved));
});
