import { createHash } from 'node:crypto';
import fs, { readFileSync } from 'node:fs';
import { buildPitReadinessAudit } from '../src/scripts/shadow-value-pit-audit';
import {
  buildCollectionManifestPlan, computeFundamentalFactors, extractPitSnapshot, normalizeCik,
  validateSecCollectorConfig, verifyPitPrefixInvariance, type CompanyFacts, type SecRow,
} from '../src/services/quant/shadow-value-pit';

function company(gaap: Record<string, SecRow[]>, dei: SecRow[] = []): CompanyFacts {
  return {
    cik: 42, entityName: 'Fixture',
    facts: {
      'us-gaap': Object.fromEntries(Object.entries(gaap).map(([tag, rows]) =>
        [tag, { units: { [tag.endsWith('SharesOutstanding') ? 'shares' : 'USD']: rows } }])),
      dei: { EntityCommonStockSharesOutstanding: { units: { shares: dei } } },
    },
  };
}

const instant = (val: number, edits: Partial<SecRow> = {}): SecRow =>
  ({ end: '2023-12-31', filed: '2024-02-01', form: '10-K', accn: '0001', val, ...edits });
const annual = (val: number, edits: Partial<SecRow> = {}) => instant(val, { start: '2023-01-01', ...edits });
const q = (start: string, end: string, val: number, filed: string) =>
  instant(val, { start, end, filed, form: '10-Q' });
const extract = (rows: SecRow[], date = '2024-11-15') =>
  extractPitSnapshot(company({ NetIncomeLoss: rows }), date).ttm.netIncome;

describe('PIT eligibility, version ordering and provenance', () => {
  test('filing day is excluded even months after the period end, including amendments', () => {
    const edits = { form: '10-K/A', filed: '2024-03-15', accn: '0003' };
    const raw = company({
      NetIncomeLoss: [annual(70, edits), annual(20), annual(60, { ...edits, accn: '0002' })],
      StockholdersEquity: [instant(400, edits), instant(100), instant(300, { ...edits, accn: '0002' })],
    });
    const original = JSON.stringify(raw);
    expect(extractPitSnapshot(raw, '2024-02-01').periodEnd).toBeNull();
    const check = verifyPitPrefixInvariance(raw, '2024-03-15');
    expect(check).toMatchObject({ prefixInvariant: true, excludedFacts: 4, excludedLaterVersions: 4,
      excludedChangedValues: 4, lateSources: 0, supersededSources: 0 });
    expect(check.snapshotSha256).toBe(check.prefixSha256);
    expect(check.snapshot.ttm.netIncome).toMatchObject({ value: 20, sources: [{ filed: '2024-02-01', accn: '0001' }] });
    expect(check.snapshot.balance.equity?.val).toBe(100);
    expect(JSON.stringify(raw)).toEqual(original);
    const revised = extractPitSnapshot(raw, '2024-03-16');
    expect(revised.ttm.netIncome).toMatchObject({ value: 70, sources: [{ ...edits, taxonomy: 'us-gaap',
      tag: 'NetIncomeLoss', unit: 'USD', start: '2023-01-01', end: '2023-12-31' }] });
    expect(revised.balance.equity).toEqual({ ...instant(400, edits), tag: 'StockholdersEquity', unit: 'USD',
      taxonomy: 'us-gaap' });
    raw.facts['us-gaap'].NetIncomeLoss.units.USD.reverse();
    expect(extractPitSnapshot(raw, '2024-03-16')).toStrictEqual(revised);
  });

  test('rejects malformed dates, intervals, non-finite amounts, invalid forms, namespaces and units', () => {
    const raw = company({
      NetIncomeLoss: [annual(1, { filed: '2024-02-30' }), annual(2, { end: '2023-12-32' }),
        annual(3, { start: '2023-02-29' }), annual(4, { filed: '2023-12-30' }), annual(5, { form: '8-K' }),
        annual(6, { form: '10-Q' }), annual(7, { form: '10-KT' }), annual(8, { accn: '' }),
        annual(9, { start: '2023-12-01' }), annual(NaN), annual(Infinity), instant(1)],
      StockholdersEquity: [annual(44), instant(45, { form: '20-F' })],
    });
    raw.facts.us_gaap = { NetIncomeLoss: { units: { USD: [annual(100)] } } };
    raw.facts['us-gaap'].NetIncomeLoss.units.EUR = [annual(200)];
    expect(extractPitSnapshot(raw, '2024-03-01')).toMatchObject({ periodEnd: null, balance: { equity: null },
      ttm: { netIncome: { value: null, ttmMethod: null, completeFourQuarters: false } } });
    for (const date of ['2023-02-29', '2024-01-1', '2024-02-01T12:00:00Z', 'bad']) {
      expect(() => verifyPitPrefixInvariance(raw, date)).toThrow(/asOfDate/);
    }
    expect(extract([annual(1, { filed: '2024-02-29' })], '2024-03-01').value).toBe(1);
  });

  test('uses the freshest revision and breaks filing ties by alias priority, never by array order', () => {
    const raw = company({
      RevenueFromContractWithCustomerExcludingAssessedTax: [annual(5)],
      Revenues: [annual(6), annual(7, { accn: '0000', filed: '2024-02-15', form: '10-K/A' })],
      SalesRevenueNet: [annual(8)],
    });
    const first = extractPitSnapshot(raw, '2024-02-15').ttm.revenue;
    expect(first.value).toBe(5);
    expect(first.sources[0].tag).toBe('RevenueFromContractWithCustomerExcludingAssessedTax');
    expect(extractPitSnapshot(raw, '2024-02-16').ttm.revenue).toMatchObject({ value: 7, sources: [{ tag: 'Revenues' }] });
    expect(extract([annual(1), annual(2)]).value).toBeNull();
  });
});

describe('non-overlapping fiscal periods', () => {
  const first = q('2023-01-01', '2023-03-31', 10, '2023-05-01');
  const half = q('2023-01-01', '2023-06-30', 30, '2023-08-01');
  const nine = q('2023-01-01', '2023-09-30', 60, '2023-11-01');
  const next = q('2024-01-01', '2024-03-31', 15, '2024-05-01');

  test('annual is sufficient until next Q1, then Q2/Q3/Q4 come from YTD differences', () => {
    const rows = [annual(100), next, nine, half, first];
    expect(extract(rows, '2024-05-01')).toMatchObject({ value: 100, ttmMethod: 'annual', completeFourQuarters: true });
    const t = extract(rows, '2024-05-02');
    expect(t).toMatchObject({ value: 105, start: '2023-04-01', end: '2024-03-31',
      ttmMethod: 'four-quarters', completeFourQuarters: true });
    expect(t.bridgeCheck).toMatchObject({ value: 105, quartersMinusBridge: 0 });
    expect(t.quarters.map(qtr => [qtr.start, qtr.end, qtr.value, qtr.method, qtr.sources.map(s => s.val)])).toEqual([
      ['2023-04-01', '2023-06-30', 20, 'ytd-difference', [30, 10]],
      ['2023-07-01', '2023-09-30', 30, 'ytd-difference', [60, 30]],
      ['2023-10-01', '2023-12-31', 40, 'ytd-difference', [100, 60]],
      ['2024-01-01', '2024-03-31', 15, 'reported', [15]],
    ]);
  });

  test('retains same-window differences without cherry-picking or using a future correction', () => {
    const direct = { ...half, start: '2023-04-01', val: 21 };
    const corrected = { ...direct, val: 20, filed: '2024-06-01', form: '10-Q/A' };
    const raw = company({ NetIncomeLoss: [first, half, direct, corrected, nine, annual(100), next] });
    const before = verifyPitPrefixInvariance(raw, '2024-06-01').snapshot.ttm.netIncome;
    expect(before).toMatchObject({ value: 106, bridgeCheck: { value: 105, quartersMinusBridge: 1 } });
    expect(before.bridgeCheck?.sources.map(s => s.val)).toEqual([100, 15, 10]);
    const after = verifyPitPrefixInvariance(raw, '2024-06-02').snapshot.ttm.netIncome;
    expect(after).toMatchObject({ value: 105, bridgeCheck: { value: 105, quartersMinusBridge: 0 } });
  });

  test('10-Q/A changes the eligible period only after its filing day', () => {
    const amendment = { ...first, val: 11, filed: '2024-06-03', accn: '0100', form: '10-Q/A' };
    const raw = company({ NetIncomeLoss: [amendment, first, half, nine, annual(100), next] });
    const before = verifyPitPrefixInvariance(raw, amendment.filed).snapshot.ttm.netIncome;
    const after = verifyPitPrefixInvariance(raw, '2024-06-04').snapshot.ttm.netIncome;
    expect(before.value).toBe(105);
    expect(after.value).toBe(104);
    expect(after.quarters[0].sources[1]).toMatchObject(amendment);
  });

  test('annual bridge needs contiguous FY and matching prior YTD, without inventing quarter data', () => {
    const current = q('2024-01-01', '2024-06-30', 45, '2024-08-01');
    const result = extract([current, annual(100), half]);
    expect(result).toMatchObject({ value: 115, start: '2023-07-01', end: '2024-06-30',
      ttmMethod: 'annual-plus-ytd-minus-prior-ytd', completeFourQuarters: true, quarters: [] });
    expect(result.sources.map(s => s.val)).toEqual([100, 45, 30]);
    for (const rows of [
      [annual(100), current], [annual(100), first, current],
      [annual(100), half, { ...current, start: '2024-01-02' }],
      [annual(100), { ...half, end: '2023-06-15' }, current],
      [annual(100), half, { ...current, start: '2024-04-01' }],
    ]) expect(extract(rows)).toMatchObject({ value: null, ttmMethod: null, completeFourQuarters: false });
  });

  test('requires exact adjacency of four standalone quarters and never drops an incomplete newest quarter', () => {
    const second = { ...half, start: '2023-04-01', val: 20 };
    const third = { ...nine, start: '2023-07-01', val: 30 };
    const fourth = q('2023-10-01', '2023-12-31', 40, '2024-02-01');
    const rows = [first, second, third, fourth];
    expect(extract(rows).value).toBe(100);
    for (const start of ['2023-06-30', '2023-07-02']) {
      expect(extract([first, second, { ...third, start }, fourth]).value).toBeNull();
    }
    expect(extract([...rows, { ...next, start: '2024-01-02' }]).value).toBeNull();
  });
});

describe('fundamental factors and aligned balances', () => {
  function fixture(overrides: Record<string, SecRow[]> = {}, dei = [instant(10, { end: '2024-01-18' })]) {
    return extractPitSnapshot(company({
      SalesRevenueNet: [annual(500)], OperatingIncomeLoss: [annual(60)], GrossProfit: [annual(200)],
      NetIncomeLoss: [annual(40)], NetCashProvidedByUsedInOperatingActivities: [annual(80)],
      PaymentsToAcquireProductiveAssets: [annual(30)], StockholdersEquity: [instant(200)],
      CashAndCashEquivalentsAtCarryingValue: [instant(30)], ShortTermBorrowings: [instant(20)],
      LongTermDebtNoncurrent: [instant(50)], CommonStockSharesOutstanding: [instant(9)],
      WeightedAverageNumberOfDilutedSharesOutstanding: [annual(8)], ...overrides,
    }, dei), '2024-03-01');
  }

  test('calculates cash flows, pre-tax ROIC, positive-denominator ratios and valuation in consistent units', () => {
    const s = fixture();
    expect(s.shares).toMatchObject({ val: 10, unit: 'shares', taxonomy: 'dei', end: '2024-01-18' });
    expect(s.ttm.capex.sources[0].tag).toBe('PaymentsToAcquireProductiveAssets');
    expect(computeFundamentalFactors(s, 50)).toEqual({
      marketCap: 500, enterpriseValue: 540, fcf: 50, fcfYield: 0.1, ebitToEv: 60 / 540,
      investedCapital: 240, roic: 0.25, roicBasis: expect.stringContaining('pre-tax'),
      roe: 0.2, grossMargin: 0.4, ocfToNetIncome: 2, totalDebt: 70, netDebt: 40,
      debtTags: ['ShortTermBorrowings', 'LongTermDebtNoncurrent'], debtToEquity: 0.35, netDebtToEbit: 40 / 60,
    });
    for (const price of [undefined, null, 0, -1, Infinity, NaN]) {
      expect(computeFundamentalFactors(s, price)).toMatchObject({
        marketCap: null, enterpriseValue: null, fcfYield: null, ebitToEv: null, netDebt: 40, roic: 0.25,
      });
    }
  });

  test('share fallbacks respect the statement cutoff, unit and availability', () => {
    expect(fixture({}, [instant(99, { filed: '2024-03-01' })]).shares).toMatchObject({
      val: 9, tag: 'CommonStockSharesOutstanding', taxonomy: 'us-gaap',
    });
    expect(fixture({ CommonStockSharesOutstanding: [] }, []).shares).toMatchObject({
      val: 8, tag: 'WeightedAverageNumberOfDilutedSharesOutstanding', start: '2023-01-01',
    });
    const noShares = fixture({ CommonStockSharesOutstanding: [instant(-1)],
      WeightedAverageNumberOfDilutedSharesOutstanding: [] }, [instant(0)]);
    expect(computeFundamentalFactors(noShares, 50).marketCap).toBeNull();
  });

  test('avoids counting current maturities twice and distinguishes reported zeros from missing items', () => {
    const all = { LongTermDebtCurrent: [instant(5)], LongTermDebt: [instant(55)], CommercialPaper: [instant(10)] };
    expect(computeFundamentalFactors(fixture(all)).totalDebt).toBe(75);
    expect(computeFundamentalFactors(fixture({ ...all, DebtCurrent: [instant(25)] }))).toMatchObject({
      totalDebt: 75, debtTags: ['DebtCurrent', 'LongTermDebtNoncurrent'],
    });
    expect(computeFundamentalFactors(fixture({ ShortTermBorrowings: [instant(0)],
      LongTermDebtNoncurrent: [instant(0)], PaymentsToAcquireProductiveAssets: [annual(0)] }))).toMatchObject({
      totalDebt: 0, netDebt: -30, debtToEquity: 0, netDebtToEbit: -0.5, fcf: 80,
    });
    const missing = fixture({ ShortTermBorrowings: [], PaymentsToAcquireProductiveAssets: [],
      GrossProfit: [annual(50, { start: '2022-01-01', end: '2022-12-31' })] });
    expect(computeFundamentalFactors(missing, 50)).toMatchObject({
      marketCap: 500, fcf: null, fcfYield: null, grossMargin: null, totalDebt: null, netDebt: null,
      debtToEquity: null, enterpriseValue: null, ebitToEv: null, roic: null, netDebtToEbit: null,
    });
    const noCash = fixture({ CashAndCashEquivalentsAtCarryingValue: [instant(90, { end: '2023-09-30' })] });
    expect(computeFundamentalFactors(noCash)).toMatchObject({ netDebt: null, debtToEquity: 0.35 });
  });

  test('invalid denominators do not generate ratios', () => {
    const s = fixture({ StockholdersEquity: [instant(-60)], OperatingIncomeLoss: [annual(0)],
      NetIncomeLoss: [annual(-1)], SalesRevenueNet: [annual(0)] });
    expect(computeFundamentalFactors(s)).toMatchObject({ roic: null, roe: null, ocfToNetIncome: null,
      grossMargin: null, debtToEquity: null, netDebtToEbit: null });
    expect(computeFundamentalFactors(fixture({ CashAndCashEquivalentsAtCarryingValue: [instant(100)] }), 3))
      .toMatchObject({ enterpriseValue: 0, ebitToEv: null });
  });
});

describe('offline SEC collection guardrails', () => {
  const config = { userAgent: 'MarketPlayer/1.0 pit@example.org', minDelayMs: 125,
    maxRetries: 3, outputDir: 'data/shadow-value/sec' };
  test('normalizes only valid positive ten-digit or shorter CIKs', () => {
    expect(normalizeCik(320193)).toBe('0000320193');
    expect(normalizeCik('0000320193')).toBe('0000320193');
    for (const value of [0, -1, 1.2, NaN, Infinity, '', ' 123', 'CIK123', '000', '12345678901', '../12']) {
      expect(() => normalizeCik(value)).toThrow();
    }
  });
  test('requires app and contact, global throttle, bounded retries and a strictly isolated directory', () => {
    expect(validateSecCollectorConfig(config)).toEqual(config);
    const withComment = { ...config, userAgent: 'MarketPlayer/1.0 (pit@example.org)', maxRetries: 0 };
    expect(validateSecCollectorConfig(withComment)).toEqual(withComment);
    for (const userAgent of ['', 'bot', 'ops@example.org', 'App ops@invalid', 'App x@.org',
      'App x@invalid-.org', 'App a..b@example.org', 'App x@example.org\r\nOther: header']) {
      expect(() => validateSecCollectorConfig({ ...config, userAgent })).toThrow(/User-Agent/);
    }
    for (const minDelayMs of [0, 124, 125.5, NaN, Infinity, 2 ** 31]) {
      expect(() => validateSecCollectorConfig({ ...config, minDelayMs })).toThrow(/minDelay/);
    }
    for (const maxRetries of [-1, 0.5, 4, Infinity, NaN]) {
      expect(() => validateSecCollectorConfig({ ...config, maxRetries })).toThrow(/maxRetries/);
    }
    for (const outputDir of ['data/sec', 'reports/shadow-longterm', 'data/shadow-value/sec-other',
      'data/shadow-value/sec/../sec', '/data/shadow-value/sec', 'data/shadow-value/sec\\test', '']) {
      expect(() => validateSecCollectorConfig({ ...config, outputDir })).toThrow(/outputDir/);
    }
  });
  test('fails closed on an ancestor symlink without creating a filesystem fixture', () => {
    const stat = jest.spyOn(fs, 'lstatSync').mockReturnValueOnce({ isDirectory: () => false } as fs.Stats);
    try {
      expect(() => validateSecCollectorConfig(config)).toThrow(/Unsafe SEC path/);
    } finally {
      stat.mockRestore();
    }
  });
  test('checks actual bytes, CIK identity, duplicate issuers and missing files without fetching', () => {
    const apple = { symbol: 'AAPL', cik: 320193,
      expectedSha256: 'af4991143f28d3ef37f12126819ee14e0a49362edfb4cebd379e66ffba4d62d5' };
    const missing = { symbol: 'MISSING', cik: 42 };
    const plan = buildCollectionManifestPlan(config, [apple, missing]);
    expect(plan.entries[0]).toMatchObject({ sha256: apple.expectedSha256, status: 'verified',
      localPath: 'data/sec/AAPL_raw.json', outputPath: 'data/shadow-value/sec/CIK0000320193.json' });
    expect(plan.missing).toEqual([expect.objectContaining({ ...missing, cik: '0000000042', sha256: null })]);
    expect(() => buildCollectionManifestPlan(config, [{ ...apple, expectedSha256: '0'.repeat(64) }])).toThrow(/mismatch/);
    expect(() => buildCollectionManifestPlan(config, [{ ...apple, cik: 100 }])).toThrow(/CIK mismatch/);
    expect(() => buildCollectionManifestPlan(config, [missing, missing])).toThrow(/Duplicate/);
    expect(() => buildCollectionManifestPlan(config, [{ ...missing, symbol: '../AAPL' }])).toThrow(/symbol/);
  });
});

test('real companyfacts reproduce all 49 full vs prefix checks and the entire offline artifact', () => {
  const audit = buildPitReadinessAudit();
  expect(audit).toMatchObject({ readyForHistoricalBacktest: false, trialsSpent: 0, issuerCount: 7,
    minimumPitIssuers: 100, minimumAdditionalIssuers: 93, survivorshipGatePassed: false,
    priceAndSplitAlignmentVerified: false, verification: { comparisons: 49, prefixMismatches: 0,
      lateSources: 0, supersededSources: 0, checksWithChangedFutureValues: 42 } });
  expect(audit.asOfDates).toEqual(['2015-12-31', '2018-12-31', '2020-12-31', '2022-12-31',
    '2024-12-31', '2025-12-31', '2026-03-01']);
  expect(audit.issuers.map(i => i.symbol)).toEqual(['AAPL', 'AMZN', 'GOOGL', 'META', 'MSFT', 'NVDA', 'TSLA']);
  expect(audit.ttmReconciliation).toMatchObject({ compared: 200, exactMatches: 175, maxAbsoluteDifferenceUsd: 2e6 });
  expect(audit.ttmReconciliation.differences).toHaveLength(25);
  for (const issuer of audit.issuers) {
    const bytes = readFileSync(issuer.path);
    const raw: CompanyFacts = JSON.parse(bytes.toString('utf8'));
    expect(issuer.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(issuer.cik).toMatch(/^\d{10}$/);
    expect(issuer.earliestFiled < issuer.latestFiled).toBe(true);
    expect(issuer.checks.map(c => c.asOfDate)).toEqual(audit.asOfDates);
    for (const check of issuer.checks) {
      expect(check.prefixInvariant).toBe(true);
      expect(check.snapshotSha256).toBe(check.prefixSha256);
      expect(check.sourceReferences).toBeGreaterThan(0);
      expect(check.factors.marketCap).toBeNull();
      expect(check.snapshot.periodEnd! < check.asOfDate).toBe(true);
      // Walk the serialized evidence independently of the normalizer's source index.
      let references = 0;
      JSON.stringify(check.snapshot, (_key, value) => {
        if (value?.filed) {
          references++;
          const { taxonomy, tag, unit, start, end, filed, form, accn, val } = value;
          expect(filed < check.asOfDate).toBe(true);
          expect(['10-K', '10-Q', '10-K/A', '10-Q/A']).toContain(form);
          const candidates = raw.facts[taxonomy][tag].units[unit].filter(r =>
            r.start === start && r.end === end && r.filed < check.asOfDate && /^10-[KQ](\/A)?$/.test(r.form));
          const latest = candidates.sort((a, b) => b.filed.localeCompare(a.filed) || b.accn.localeCompare(a.accn))[0];
          expect(latest).toMatchObject({ end, filed, form, accn, val });
        }
        return value;
      });
      expect(references).toBe(check.sourceReferences);
    }
  }
  const latest = audit.issuers.map(i => i.checks[6]);
  expect(latest.map(c => c.snapshot.ttm.revenue.value! / 1e6)).toEqual([
    435617, 716924, 402836, 200966, 305453, 215938, 94827,
  ]);
  expect(latest[0].snapshot.ttm.ocf.quarters.map(qtr => qtr.value / 1e6)).toEqual([23952, 27867, 29728, 53925]);
  expect(latest[1].snapshot.ttm.grossProfit.value).toBeNull();
  expect(latest[2].snapshot.shares?.tag).toBe('CommonStockSharesOutstanding');
  expect(latest[3].snapshot.shares?.tag).toBe('WeightedAverageNumberOfDilutedSharesOutstanding');
  expect(audit.issuers[2].checks[0].snapshot.ttm.netIncome.value).toBeNull();
  expect(JSON.stringify(audit, null, 2) + '\n').toBe(readFileSync('reports/shadow-value/pit-readiness-20261228.json', 'utf8'));
}, 60_000);
