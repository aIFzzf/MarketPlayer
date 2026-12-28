/** Deterministic offline evidence for the fixed 2026-12-28 inventory. */
import { lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import {
  computeFundamentalFactors, filingRange, normalizeCik, readLocalCompanyFacts, verifyPitPrefixInvariance,
} from '../services/quant/shadow-value-pit';

const issuerCiks = {
  AAPL: 320193, AMZN: 1018724, GOOGL: 1652044, META: 1326801, MSFT: 789019, NVDA: 1045810, TSLA: 1318605,
};
const asOfDates = [
  '2015-12-31', '2018-12-31', '2020-12-31', '2022-12-31', '2024-12-31', '2025-12-31', '2026-03-01',
];
const reportDir = 'reports/shadow-value';
const output = reportDir + '/pit-readiness-20261228.json';

export function buildPitReadinessAudit() {
  const issuers = Object.entries(issuerCiks).map(([symbol, id]) => {
    const path = 'data/sec/' + symbol + '_raw.json';
    const { raw, sha256 } = readLocalCompanyFacts(path, id);
    const checks = asOfDates.map(asOfDate => {
      const { snapshot, ...verification } = verifyPitPrefixInvariance(raw, asOfDate);
      const factors = computeFundamentalFactors(snapshot);
      const missingTtm = Object.entries(snapshot.ttm).filter(([, t]) => t.value === null).map(([key]) => key);
      const missingInputs = [
        ...missingTtm, ...(!snapshot.shares ? ['shares'] : []), ...(!snapshot.balance.cash ? ['cash'] : []),
        ...(!snapshot.balance.equity ? ['equity'] : []), ...(factors.totalDebt === null ? ['totalDebt'] : []),
      ];
      return { asOfDate, ...verification, missingInputs, factors, snapshot };
    });
    return { symbol, path, sha256, cik: normalizeCik(raw.cik), entityName: raw.entityName, ...filingRange(raw), checks };
  });
  const all = issuers.flatMap(i => i.checks);
  const bridges = issuers.flatMap(i => i.checks.flatMap(c => Object.entries(c.snapshot.ttm)
    .flatMap(([item, t]) => t.bridgeCheck ? [{
      symbol: i.symbol, asOfDate: c.asOfDate, item, quartersMinusBridge: t.bridgeCheck.quartersMinusBridge,
    }] : [])));
  const differences = bridges.filter(b => b.quartersMinusBridge !== 0);
  const minimumPitIssuers = 100;
  const issuerCount = new Set(issuers.map(i => i.cik)).size;
  const coverage = asOfDates.map((asOfDate, index) => {
    const checks = issuers.map(i => i.checks[index]);
    return {
      asOfDate,
      withAllSixTtm: checks.filter(c => Object.values(c.snapshot.ttm).every(t => t.completeFourQuarters)).length,
      withAllAccountingInputs: checks.filter(c => !c.missingInputs.length).length,
      withFcf: checks.filter(c => c.factors.fcf !== null).length,
      withNetDebt: checks.filter(c => c.factors.netDebt !== null).length,
      withOutstandingShares: checks.filter(c => c.snapshot.shares && !c.snapshot.shares.start).length,
      withDilutedShareProxy: checks.filter(c => c.snapshot.shares?.start !== undefined).length,
      withPitPrice: checks.filter(c => c.factors.marketCap !== null).length,
    };
  });
  return {
    protocol: 'value-quality-v1', inventoryDate: '2026-12-28', mode: 'offline-readiness-only',
    trialsSpent: 0, readyForHistoricalBacktest: false, issuerCount, minimumPitIssuers,
    minimumAdditionalIssuers: Math.max(0, minimumPitIssuers - issuerCount),
    survivorshipGatePassed: false, priceAndSplitAlignmentVerified: false,
    blockers: [
      'Reconstruct prior-year-end S&P 500 membership and liquidity ranks with historical ticker, share class, CIK and effective dates, including delisted and acquired issuers and terminal proceeds.',
      'Collect and hash historical SEC companyfacts for the full eligible pool. Require >=100 distinct PIT-complete issuers at each decision date and resolve the per-snapshot missing inputs below.',
      'Review differences between quarterly sums and annual bridges against the underlying filings before historical use.',
      'Supply historical PIT prices, corporate actions and split-aligned outstanding share counts. Reconcile share classes and diluted share proxies before valuation.',
    ],
    asOfDates, filedRule: 'filed < asOfDate', filingRangeScope: 'all valid filed dates in the raw file',
    comparisonScope: 'Deep equality of full and truncated snapshots including all provenance. Counts of later versions and changed values are across all tags and units, not classifications of formal amendments.',
    verification: {
      comparisons: all.length,
      prefixMismatches: all.filter(c => !c.prefixInvariant || c.snapshotSha256 !== c.prefixSha256).length,
      sourceReferences: all.reduce((sum, c) => sum + c.sourceReferences, 0),
      lateSources: all.reduce((sum, c) => sum + c.lateSources, 0),
      supersededSources: all.reduce((sum, c) => sum + c.supersededSources, 0),
      checksWithFutureVersions: all.filter(c => c.excludedLaterVersions > 0).length,
      checksWithChangedFutureValues: all.filter(c => c.excludedChangedValues > 0).length,
    },
    ttmReconciliation: {
      rule: 'Prefer four consecutive quarters. Compare against FY + YTD - prior YTD for identical dates, in USD.',
      compared: bridges.length, exactMatches: bridges.length - differences.length,
      maxAbsoluteDifferenceUsd: Math.max(0, ...differences.map(b => Math.abs(b.quartersMinusBridge))),
      differences,
    },
    coverage, issuers,
  };
}

if (require.main === module) {
  const report = buildPitReadinessAudit();
  for (const dir of ['reports', reportDir]) {
    const stat = lstatSync(dir, { throwIfNoEntry: false });
    if (!stat) mkdirSync(dir);
    else if (!stat.isDirectory()) throw new Error('Unsafe audit directory: ' + dir);
  }
  const existing = lstatSync(output, { throwIfNoEntry: false });
  if (existing && (!existing.isFile() || existing.nlink !== 1)) throw new Error('Unsafe audit target');
  writeFileSync(output, JSON.stringify(report, null, 2) + '\n');
  const { issuerCount, verification, readyForHistoricalBacktest, trialsSpent } = report;
  console.log(JSON.stringify({ output, issuerCount, verification, readyForHistoricalBacktest, trialsSpent }));
}
