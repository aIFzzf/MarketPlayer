import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { publishDay2Report, reportPath } from '../src/scripts/shadow-longterm-forward-day2';
import { buildBalancedPortfolioCurve } from '../src/services/quant/balanced-portfolio';
import { laggedRates } from '../src/services/quant/momentum-cash';
import * as calibration from '../src/services/quant/shadow-longterm-forward-calibration';
import { buildForwardDay2, reconcileDay2Quotes } from '../src/services/quant/shadow-longterm-forward-day2';
import * as sync from '../src/services/quant/shadow-longterm-forward-sync';
import { loadVerifiedForwardRates } from '../src/services/quant/shadow-longterm-rates';

const folder = 'reports/weekly-momentum/m03h-20261227-235718/';
const prior = folder + 'forward-daily/2026-12-28/';
const daily = folder + 'forward-daily/2026-12-29/';
const calibrationPath = 'reports/shadow-longterm/forward-calibration-20261229.json';
const weekly = folder + 'forward-calibration-20261229.json';
const ledger = 'reports/long-term-track-a/forward-ledger.json';
const ledgerHash = '94c48eac5f2d06ca451384897ad91debc39f16a6c234cb5ea0ef44e5ef635691';
const calibrationHash = '4c1b2e3f9abeec14dc75d2c1c62a031e20e939bc365ef16e5452fbe90044dc1d';
const dates = ['2026-12-24', '2026-12-28', '2026-12-29'];
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const json = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));
const encode = (data: unknown) => Buffer.from(JSON.stringify(data));
const chartFiles = ['SHY-1mo.json.gz', 'SHY-3mo.json.gz', 'SPY-1mo.json.gz', 'SPY-3mo.json.gz'];
const baseline: Awaited<ReturnType<typeof calibration.buildForwardCalibration>> = json(calibrationPath);
const mark = json(daily + 'mark.json');
const parent = json(prior + 'mark.json');
const secondary = json(daily + 'secondary.json');
let report: Awaited<ReturnType<typeof buildForwardDay2>>;

beforeAll(async () => { report = await buildForwardDay2(); });
afterEach(() => { jest.restoreAllMocks(); });
afterAll(() => {
  expect(hash(fs.readFileSync(ledger))).toBe(ledgerHash);
  expect(json(ledger).entries).toEqual([]);
  expect(hash(fs.readFileSync(calibrationPath))).toBe(calibrationHash);
  expect(hash(fs.readFileSync('reports/shadow-longterm/forward-session-20261228.json')))
    .toBe('a3b79d9c95bfc060fd1de0e8dcff45a56ece8aca19fcf720b3ba68cd6c55b361');
});

test('replays 30 pinned files and matches both read-only H.15 checks apart from their timestamps', async () => {
  expect(report.inputSha256[calibrationPath]).toBe(calibrationHash);
  expect(report.inputSha256[weekly]).toBe('2c4fab46f9a97f4b7a2707db8756e8778ce253573f1c9e7918dbd8410dbd3d0c');
  expect(Object.keys(report.inputSha256)).toHaveLength(30);
  for (const [file, digest] of Object.entries(report.inputSha256)) expect(hash(fs.readFileSync(file))).toBe(digest);
  const replayed = await calibration.buildForwardCalibration();
  expect(JSON.stringify(replayed, null, 2) + '\n').toBe(fs.readFileSync(calibrationPath, 'utf8'));
  const { generatedAt: day1GeneratedAt, ...original } = json('reports/shadow-longterm/calibration-20261229-h15.json');
  const { generatedAt: weeklyGeneratedAt, ...external } = json(weekly);
  expect(original).toEqual(external);
  expect(report.externalChecks).toMatchObject({
    calibrationReplayByteMatch: true, identicalChecks: true, day1GeneratedAt, weeklyGeneratedAt, generatedAtDiffers: true,
  });
});

test('CLI and builder reproduce the exact report and the publisher refuses replacement', () => {
  const bytes = fs.readFileSync(reportPath);
  expect(bytes.toString()).toBe(JSON.stringify(report, null, 2) + '\n');
  const cli = execFileSync(process.execPath, [
    '-r', 'ts-node/register/transpile-only', 'src/scripts/shadow-longterm-forward-day2.ts',
  ]);
  expect(cli.equals(bytes)).toBe(true);
  const write = jest.spyOn(fs, 'writeFileSync').mockImplementation(() => { throw new Error('Unexpected write'); });
  expect(publishDay2Report(bytes)).toBe('unchanged');
  expect(() => publishDay2Report(Buffer.from('changed'))).toThrow(/differs/);
  expect(write).not.toHaveBeenCalled();
});

test('four gzip tails use regular prices, agree across windows, and connect to both Day-1 sources', () => {
  const { quoteAudit, markAudit, inputSha256 } = report;
  expect(markAudit).toMatchObject({
    observations: 2, mode: 'passive_frozen_inventory', orders: 0, newFees: 0, interest: 0, trialsSpent: 0,
    parentSha256: 'd89d49147de69a57d7700e2a6bdbdafce4e0cc8d4035b7fd05bd2ceb81f98dfd',
  });
  expect(mark.parentSha256).toBe(inputSha256[prior + 'mark.json']);
  expect(mark.secondarySha256).toBe(inputSha256[daily + 'secondary.json']);
  expect(quoteAudit.verifiedYahooHashes).toBe(4);
  expect(quoteAudit.windowCheck).toEqual({
    comparedSymbols: 2, maxAbsOhlcDiffPct: 0, maxAbsVolumeDiffPct: 0, independentProvider: false,
  });
  expect(quoteAudit.corporateActions).toEqual({
    afterExclusive: dates[1], throughInclusive: dates[2], exDividends: 0, splits: 0,
  });
  expect(quoteAudit.quotes.map(q => q.symbol + '-' + q.window + '.json.gz')).toEqual(chartFiles);
  const oldSecondary = json(prior + 'secondary.json');
  for (const q of quoteAudit.quotes) {
    const file = daily + q.symbol + '-' + q.window + '.json.gz';
    const bytes = fs.readFileSync(file);
    expect(hash(bytes)).toBe(mark.yahooHashes[q.symbol][q.window === '1mo' ? 0 : 1]);
    const raw = JSON.parse(gunzipSync(bytes).toString()).chart.result[0];
    const tape = raw.indicators.quote[0];
    const bar = Object.fromEntries(['open', 'high', 'low', 'close', 'volume'].map(k => [k, tape[k].at(-1)]));
    expect(bar).toEqual(q.bar);
    expect(q.bar).toEqual(mark.quotes[q.symbol]);
    expect(q.regularMarketTime).toBe('2026-12-29T21:00:00.000Z');
    expect(raw.meta.regularMarketTime).toBe(raw.meta.currentTradingPeriod.regular.end);
    expect(raw.timestamp.at(-1)).toBe(raw.meta.currentTradingPeriod.regular.start);
    expect(Number(q.bar.close.toFixed(2))).toBe(raw.meta.regularMarketPrice);
    expect(q.bar.close).not.toBe(raw.meta.fulldayPrice);
    expect(tape.close.at(-2)).toBe(q.prevClose);
    expect(q.prevClose).toBe(q.symbol === 'SHY' ? 81.12000274658203 : 738.5800170898438);
    expect(q.prevClose).toBe(parent.quotes[q.symbol].close);
    expect([...q.dividendDates, ...q.splitDates].every(date => date <= dates[1])).toBe(true);
    expect(secondary.sources[q.symbol].bars[0]).toEqual(oldSecondary.sources[q.symbol].bars[1]);
  }
});

test('both Yahoo windows independently reproduce every S&P difference, including nonzero volume differences', () => {
  const { dualSourceCheck, details } = report.quoteAudit;
  expect(dualSourceCheck).toEqual(mark.dualSourceCheck);
  expect(dualSourceCheck).toMatchObject({ status: 'verified', maxAbsDiffPct: 3.385825855162774e-6 });
  expect(details).toEqual(mark.details);
  expect(details).toMatchObject({
    independentProvider: true, comparedSymbols: 2, ohlcMismatches: [], volumeMismatches: [],
    volumeDifferences: [{ symbol: 'SHY', diffPct: 0.028244737955845558 }, { symbol: 'SPY', diffPct: 0.8172940013581138 }],
  });
  const symbols = ['SHY', 'SPY'];
  for (const window of ['1mo', '3mo']) {
    const quotes = report.quoteAudit.quotes.filter(q => q.window === window);
    expect(sync.crossCheckDualSourceQuotes({
      symbols, primarySource: 'Yahoo', primaryQuotes: Object.fromEntries(quotes.map(q => [q.symbol, q.bar])),
      secondarySource: 'S&P Global Market Intelligence', checkedAt: secondary.checkedAt,
      secondaryQuotes: Object.fromEntries(symbols.map(s => [s, secondary.sources[s].bars[1]])),
      maxOhlcDiffPct: 0.1, maxVolumeDiffPct: 5, failOnVolumeMismatch: true,
    })).toEqual({ check: dualSourceCheck, details });
  }
});

test.each(['HG', 'H1'] as const)('%s passive NAV, change and returns exactly match the two archived marks', id => {
  const account = report.accounts[id];
  const { snapshot, change, returnPct, cumulativePct } = account;
  const anchor = json(folder + 'forward-start.json').accounts[id];
  const nav = anchor.cash + (anchor.positions.SHY?.quantity ?? 0) * mark.quotes.SHY.close;
  expect(snapshot.pureNav).toBe(nav);
  expect(change).toBe(nav - parent.results[id].nav);
  expect(returnPct).toBe(100 * change / parent.results[id].nav);
  expect(cumulativePct).toBe(100 * (nav - anchor.nav) / anchor.nav);
  expect({ nav, change, returnPct, cumulativePct }).toEqual(mark.results[id]);
});

test('lagged H.15 rates compound prior credits on five separate cash paths, including both post-seed balances', async () => {
  const { rows } = await loadVerifiedForwardRates({
    supplementPath: baseline.supplement.path, expectedSupplementSha256: baseline.supplement.sha256,
  });
  expect(laggedRates(dates, rows)).toEqual([
    undefined, { asOf: '2026-12-22', yieldPct: 4.45, days: 4 }, { asOf: '2026-12-23', yieldPct: 4.46, days: 1 },
  ]);
  expect(report.cashSweep).toMatchObject({
    spreadBps: 35, day1: baseline.cashSweep.calibrated,
    day2: { quoteAsOf: '2026-12-23', yieldPct: 4.46, netYieldPct: 4.11, lagDays: 5, intervalDays: 1, status: 'pass' },
  });
  const { HG, H1 } = report.accounts;
  const { conventionA: a, conventionB: b } = report.balanced;
  const old = baseline.balanced;
  const paths = [
    [HG, baseline.accounts.HG, 563407.5766706518, 563407.5766706518],
    [H1, baseline.accounts.H1, 455469.0033363983, 455469.0033363983],
    [a.passive, old.conventionA.passive, 472360.26876455994, 364375.20266911865],
    [a.feeSensitivity, old.conventionA.feeSensitivity, 472360.26876455994, 364321.2101360709],
    [b, old.conventionB, 364375.20266911865, 364375.20266911865],
  ] as const;
  for (const [result, previous, opening, closing] of paths) {
    const { accrual, snapshot, day1Accrual, priorAccrued, interestOnInterestUsd } = result;
    expect(day1Accrual).toEqual(previous.calibrated.accrual);
    expect(day1Accrual.baseCash).toBe(opening);
    expect(priorAccrued).toBe(opening * (4.45 - 0.35) * 4 / 36500);
    expect(priorAccrued).toBe(previous.calibrated.snapshot.sweepCumulativeInterest);
    expect(accrual).toMatchObject({ baseCash: closing, asOfRateDate: '2026-12-23', yieldPct: 4.46, spreadBps: 35, days: 1 });
    expect(snapshot.cash).toBe(closing);
    expect(snapshot.cash).toBe(previous.calibrated.snapshot.cash);
    expect(accrual.amount).toBe((closing + priorAccrued) * 4.11 / 36500);
    expect(accrual.cumulativeInterest).toBe(priorAccrued + accrual.amount);
    expect(interestOnInterestUsd).toBe(accrual.amount - closing * 4.11 / 36500);
    expect(interestOnInterestUsd).toBeCloseTo(priorAccrued * 4.11 / 36500, 12);
    expect(interestOnInterestUsd).toBeGreaterThan(0);
    expect(snapshot.sweptNav).toBe(snapshot.pureNav + accrual.cumulativeInterest);
  }
  expect(a.passive.priorAccrued).toBe(212.23858651339134);
  expect(a.feeSensitivity.priorAccrued).toBe(a.passive.priorAccrued);
  expect(a.passive.accrual.amount - a.feeSensitivity.accrual.amount).toBeCloseTo(a.feeSensitivity.feeUsd * 4.11 / 36500, 12);
});

test('Track A reproduces both three-point curves and exactly 80% of H1 daily interest', () => {
  const b = report.balanced.conventionB;
  const h1 = report.accounts.H1;
  expect(b.accrual.amount).toBe(0.8 * h1.accrual.amount);
  expect(b.accrual.cumulativeInterest).toBeCloseTo(0.8 * h1.accrual.cumulativeInterest, 10);
  const prices = [parent.previousClose.SPY, parent.quotes.SPY.close, mark.quotes.SPY.close];
  for (const key of ['pureNav', 'sweptNav'] as const) {
    const values = [baseline.accounts.H1.openingNav, baseline.entry.snapshots.H1[key], h1.snapshot[key]];
    const { curve, rebalanceEvents } = buildBalancedPortfolioCurve(
      dates.map((date, i) => ({ date, equity: prices[i] })), dates.map((date, i) => ({ date, equity: values[i] })),
      { initialCapital: values[0] },
    );
    expect(rebalanceEvents).toEqual([]);
    expect(b.curve[key]).toEqual(curve);
    expect(Math.abs(b.snapshot[key] - curve[2].equity)).toBeLessThan(1e-8);
    expect(b.snapshot[key]).toBeCloseTo(0.8 * values[2] + 0.2 * values[0] * prices[2] / prices[0], 8);
  }
});

test('all SPY weights use the original fractional positions and remain inside the five-point band', () => {
  const { conventionA: a, conventionB: b, spyBudget } = report.balanced;
  expect(report.balanced).toMatchObject({ isMonthEnd: false, nextSession: '2026-12-30', driftBandPct: 5, spyWeight: 0.2 });
  for (const [variant, price] of [
    [a.passive, parent.quotes.SPY.close], [a.feeSensitivity, parent.quotes.SPY.close], [b, parent.previousClose.SPY],
  ] as const) {
    const spyValue = spyBudget / price * mark.quotes.SPY.close;
    expect(variant.snapshot.positions['SPY.US'].quantity).toBe(spyBudget / price);
    expect(variant.spyWeightPure).toBe(spyValue / variant.snapshot.pureNav);
    expect(variant.spyWeightSwept).toBe(spyValue / variant.snapshot.sweptNav);
    expect(variant.maxAbsDrift).toBe(Math.max(Math.abs(variant.spyWeightPure - 0.2), Math.abs(variant.spyWeightSwept - 0.2)));
    expect(variant.maxAbsDrift).toBeLessThan(0.05);
    expect(variant.rebalanceTriggeredStrict).toBe(false);
    expect(variant.rebalanceTriggeredDriftBand).toBe(false);
  }
});

test.each(['passive', 'feeSensitivity'] as const)('A minus B %s separates the extra SPY exposure, interest and one-time fee', key => {
  const { conventionA, conventionB: b, aMinusB, spyBudget } = report.balanced;
  const a = conventionA[key];
  const first = baseline.balanced.aMinusB[key];
  const { day2, cumulative } = aMinusB[key];
  const shares = spyBudget / parent.quotes.SPY.close - spyBudget / parent.previousClose.SPY;
  expect(day2.spyMoveAvoidedUsd).toBe(shares * (mark.quotes.SPY.close - parent.quotes.SPY.close));
  expect(cumulative.spyMoveAvoidedUsd).toBeCloseTo(shares * mark.quotes.SPY.close, 8);
  expect(day2.feeUsd).toBe(0);
  expect(cumulative.feeUsd).toBe(key === 'passive' ? 0 : spyBudget * 5 / 10000);
  expect(day2.interestDiffUsd).toBe(a.accrual.amount - b.accrual.amount);
  expect(cumulative.interestDiffUsd).toBe(a.accrual.cumulativeInterest - b.accrual.cumulativeInterest);
  expect(cumulative.interestDiffUsd).toBeCloseTo(first.interestUsd + day2.interestDiffUsd, 10);
  expect(cumulative.pureUsd).toBe(a.snapshot.pureNav - b.snapshot.pureNav);
  expect(cumulative.sweptUsd).toBe(a.snapshot.sweptNav - b.snapshot.sweptNav);
  expect(day2.pureUsd).toBe(cumulative.pureUsd - first.pureUsd);
  expect(day2.sweptUsd).toBe(cumulative.sweptUsd - first.sweptUsd);
  for (const delta of [day2, cumulative]) {
    expect(delta.pureUsd).toBeCloseTo(delta.spyMoveAvoidedUsd - delta.feeUsd, 8);
    expect(delta.sweptUsd).toBeCloseTo(delta.pureUsd + delta.interestDiffUsd, 8);
    expect(delta.pureBps).toBe(delta.pureUsd / a.openingNav * 10000);
    expect(delta.sweptBps).toBe(delta.sweptUsd / a.openingNav * 10000);
  }
});

test('the calibrated ledger continues in a temporary copy and rejects conflicts, gaps and pre-start backdating', () => {
  const { entry, dryRun, ledgerAudit, accounts, balanced } = report;
  expect(report).toMatchObject({ trialsSpent: 0, cronEnabled: false, liveOrdersEnabled: false });
  expect(entry).toMatchObject({
    date: dates[2], recordedAt: secondary.checkedAt, dualSourceCheck: mark.dualSourceCheck,
    signals: [], fills: [], dividends: [], isMonthEnd: false, rebalanceTriggeredStrict: false, rebalanceTriggeredDriftBand: false,
    anomalies: baseline.entry.anomalies,
  });
  expect(entry.anomalies).toHaveLength(3);
  const chosen = [accounts.HG, accounts.H1, balanced.conventionA.passive];
  expect(entry.cashSweepAccruals).toEqual(chosen.map(c => c.accrual));
  for (const { accrual, snapshot } of chosen) {
    expect(entry.snapshots[accrual.accountId]).toEqual(snapshot);
    const old = baseline.entry.snapshots[accrual.accountId];
    expect(accrual.baseCash).toBe(old.cash);
    expect(accrual.cumulativeInterest).toBe(old.sweepCumulativeInterest + accrual.amount);
  }
  for (const [index, step] of [dryRun.day1, dryRun.day2].entries()) {
    expect(step.preview).toMatchObject({ entryCount: index + 1, action: 'would_append', mutated: false, dryRun: true });
    expect(step.saved).toMatchObject({
      entryCount: index + 1, action: 'appended', mutated: true, dryRun: false, date: dates[index + 1],
      safety: { cronEnabled: false, liveOrdersEnabled: false },
    });
  }
  expect(dryRun).toMatchObject({
    isolation: 'temporary_copy', entryDates: dates.slice(1), entriesSha256: hash(encode([baseline.entry, entry])),
    duplicate: { action: 'skipped_duplicate', syncAction: 'already_recorded_noop', mutated: false, entryCount: 2 },
    preStart: { action: 'no_new_session_skip', mutated: false, entryCount: 2 },
    backdatedConflictRejected: true, backdatedAppendRejected: true, unchangedAfterRetries: true,
    gapProbe: { outOfOrder: { action: 'out_of_order_reject', mutated: false }, chronologicalAppendRejected: true },
  });
  expect(ledgerAudit).toEqual({ path: ledger, beforeSha256: ledgerHash, afterSha256: ledgerHash, unchanged: true, entryCount: 0 });
});

test.each([false, true])('only disposable copies receive write calls and cleanup runs even on failure (%s)', async fail => {
  const original = sync.syncForwardLedgerEntry;
  const dirs = new Set<string>();
  jest.spyOn(sync, 'syncForwardLedgerEntry').mockImplementation(options => {
    if (options.dryRun === false) {
      const dir = path.dirname(options.ledgerPath);
      expect(path.dirname(dir)).toBe(path.resolve(tmpdir()));
      expect(path.basename(dir)).toMatch(/^shadow-forward-day2-/);
      expect(options.allowProductionLedgerWrite).toBeUndefined();
      expect(options.verifyAnchorRunHashes).toBe(true);
      dirs.add(dir);
      if (fail && options.entry?.date === dates[2]) throw new Error('Simulated Day-2 append failure');
    }
    return original(options);
  });
  if (fail) await expect(buildForwardDay2()).rejects.toThrow(/Simulated Day-2/);
  else expect(await buildForwardDay2()).toEqual(report);
  expect(dirs.size).toBe(1);
  for (const dir of dirs) expect(fs.existsSync(dir)).toBe(false);
  expect(hash(fs.readFileSync(ledger))).toBe(ledgerHash);
});

// All substitutions below exist in memory only.
test.each([
  ...chartFiles.map(file => daily + file), daily + 'mark.json', daily + 'secondary.json',
  prior + 'mark.json', prior + 'secondary.json', calibrationPath, weekly, ledger,
])('rejects a byte change in %s', async file => {
  const read = fs.readFileSync;
  const changed = Buffer.concat([read(file), Buffer.from(' ')]);
  jest.spyOn(fs, 'readFileSync').mockImplementation((name, options) =>
    name === path.resolve(file) ? changed : read(name, options));
  await expect(buildForwardDay2()).rejects.toThrow(/SHA-256 mismatch/);
});

test('rejects a calibration replay that disagrees with the pinned bytes', async () => {
  jest.spyOn(calibration, 'buildForwardCalibration').mockResolvedValueOnce({ ...baseline, session: dates[2] });
  await expect(buildForwardDay2()).rejects.toThrow(/calibration replay mismatch/);
});

function evidence() {
  return {
    mark: fs.readFileSync(daily + 'mark.json'), parent: fs.readFileSync(prior + 'mark.json'),
    secondary: fs.readFileSync(daily + 'secondary.json'), priorSecondary: fs.readFileSync(prior + 'secondary.json'),
    charts: Object.fromEntries(chartFiles.map(file => [file, fs.readFileSync(daily + file)])),
  };
}

test('rejects a broken parent, an inconsistent chart manifest or an active mark', () => {
  const raw = evidence();
  const check = (patch: object) => reconcileDay2Quotes({ ...raw, mark: encode({ ...mark, ...patch }) });
  expect(() => check({ parentSha256: mark.secondarySha256 })).toThrow(/parent SHA-256/);
  expect(() => check({ yahooHashes: parent.yahooHashes })).toThrow(/Yahoo hash/);
  for (const key of ['observations', 'orders', 'interest', 'newFees', 'trialsSpent']) {
    expect(() => check({ [key]: 1 })).toThrow(/passive mark/);
  }
});

test.each([
  ['prior', /prior secondary bar/], ['close', /secondary close/], ['volume', /Independent quote/],
  ['provider', /independent source/], ['within tolerance but different from mark', /details differ from mark/],
] as const)('rejects a rehashed secondary extract with altered %s', (issue, expected) => {
  const raw = evidence();
  const altered = JSON.parse(raw.secondary.toString());
  const [priorBar, current] = altered.sources.SPY.bars;
  if (issue === 'prior') priorBar.volume++;
  else if (issue === 'close') current.close += 0.01;
  else if (issue === 'volume') current.volume *= 2;
  else if (issue === 'provider') altered.provider = 'yahoo_3mo';
  else current.volume++;
  raw.secondary = encode(altered);
  raw.mark = encode({ ...mark, secondarySha256: hash(raw.secondary) });
  expect(() => reconcileDay2Quotes(raw)).toThrow(expected);
});

test.each([
  ['after hours', /regular session/], ['full-day price', /Regular close/], ['previous close', /Day-1 close/],
  ['window mismatch', /OHLCV mismatch/], ['dividends', /ex-dividend/], ['splits', /split/],
] as const)('rejects a rehashed Yahoo chart with %s', (issue, expected) => {
  const raw = evidence();
  const name = 'SPY-3mo.json.gz';
  const altered = JSON.parse(gunzipSync(raw.charts[name]).toString());
  const chart = altered.chart.result[0];
  const tape = chart.indicators.quote[0];
  const i = chart.timestamp.length - 1;
  if (issue === 'after hours') chart.meta.regularMarketTime += 3600;
  else if (issue === 'full-day price') tape.close[i] = chart.meta.fulldayPrice;
  else if (issue === 'previous close') tape.close[i - 1] += 0.01;
  else if (issue === 'window mismatch') tape.open[i] += 0.01;
  else chart.events[issue] = { [chart.timestamp[i]]: { date: chart.timestamp[i] } };
  raw.charts[name] = gzipSync(encode(altered));
  const revised = JSON.parse(raw.mark.toString());
  revised.yahooHashes.SPY[1] = hash(raw.charts[name]);
  raw.mark = encode(revised);
  expect(() => reconcileDay2Quotes(raw)).toThrow(expected);
});
