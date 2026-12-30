/** Offline 2026-12-29 replay. Only a disposable copy of the ledger accepts writes. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { BALANCED_TEMPLATE, buildBalancedPortfolioCurve } from './balanced-portfolio';
import { CashSweepLedger } from './cash-sweep';
import {
  appendForwardDailyEntry, loadForwardLedger, type AccountSnapshot, type ForwardCashSweepAccrual,
  type ForwardDailyEntry,
} from './forward-paper-ledger';
import { laggedRates, type RateQuote } from './momentum-cash';
import { buildForwardCalibration } from './shadow-longterm-forward-calibration';
import {
  crossCheckDualSourceQuotes, syncForwardLedgerEntry, type DualSourceCrossCheckResult, type QuoteBar,
} from './shadow-longterm-forward-sync';
import { auditH15Expiry, loadVerifiedForwardRates } from './shadow-longterm-rates';

const cutoff = '2026-12-24';
const previous = '2026-12-28';
const session = '2026-12-29';
const closeTime = session + 'T21:00:00.000Z';
const symbols = ['SHY', 'SPY'] as const;
const windows = ['1mo', '3mo'] as const;
const folder = 'reports/weekly-momentum/m03h-20261227-235718/';
const daily = folder + 'forward-daily/' + session + '/';
const prior = folder + 'forward-daily/' + previous + '/';
const calibrationPath = 'reports/shadow-longterm/forward-calibration-20261229.json';
const externalPath = folder + 'forward-calibration-20261229.json';
const ledgerPath = 'reports/long-term-track-a/forward-ledger.json';
const ledgerHash = '94c48eac5f2d06ca451384897ad91debc39f16a6c234cb5ea0ef44e5ef635691';
const chartHashes: Record<string, string> = {
  'SHY-1mo.json.gz': '92b595b1e693182e7039e65475763a21d0e09005d6b0158dbeacf68109ea7ce5',
  'SHY-3mo.json.gz': 'a6c7f777c34ca8998c976cb551a040548d62e165b9daae9f1509c9669f341b85',
  'SPY-1mo.json.gz': '929c27dee70e80ae1cb78113e37beed461e3541b1f5b63457489f364dccfa9a4',
  'SPY-3mo.json.gz': '7afcc2a2757f6759747105b0f8988f8a17053e5ac6caaf114f7b1c938cf6a4b4',
};
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
type Calibration = Awaited<ReturnType<typeof buildForwardCalibration>>;
type SymbolId = typeof symbols[number];
type Quotes = Record<SymbolId, QuoteBar>;
interface Mark {
  previous: string;
  session: string;
  observations: number;
  mode: string;
  orders: number;
  newFees: number;
  interest: number;
  trialsSpent: number;
  parentSha256: string;
  yahooHashes: Record<SymbolId, [string, string]>;
  secondarySha256: string;
  previousClose: Record<SymbolId, number>;
  quotes: Quotes;
  dualSourceCheck: DualSourceCrossCheckResult['check'];
  details: DualSourceCrossCheckResult['details'];
  results: Record<'HG' | 'H1', { nav: number; change: number; returnPct: number; cumulativePct: number }>;
}
interface Secondary {
  provider: string;
  previous: string;
  session: string;
  checkedAt: string;
  sources: Record<SymbolId, { url: string; sha256: string; bars: [QuoteBar, QuoteBar] }>;
}

function iso(seconds: number) {
  assert(Number.isSafeInteger(seconds), 'Invalid Yahoo timestamp');
  return new Date(seconds * 1000).toISOString();
}

function inspectChart(bytes: Buffer, symbol: SymbolId, window: typeof windows[number]) {
  const { chart } = JSON.parse(gunzipSync(bytes).toString());
  assert(chart.error === null && chart.result.length === 1, 'Invalid Yahoo chart');
  const { meta, timestamp, indicators, events } = chart.result[0];
  assert(meta.symbol === symbol && meta.range === window && meta.dataGranularity === '1d' &&
    meta.exchangeTimezoneName === 'America/New_York', 'Wrong Yahoo series');
  const { regular } = meta.currentTradingPeriod;
  const regularMarketTime = iso(meta.regularMarketTime);
  assert(regular.timezone === 'EST' && regular.gmtoffset === -18000 && iso(regular.start) === session + 'T14:30:00.000Z' &&
    iso(regular.end) === closeTime && regularMarketTime === closeTime, 'Unconfirmed regular session');
  const dates: string[] = timestamp.map((t: number) => iso(t).slice(0, 10));
  assert(dates.every((d, i) => !i || d > dates[i - 1]) && dates.at(-2) === previous &&
    timestamp.at(-1) === regular.start, 'Missing or out-of-order Yahoo session');
  const q: Record<keyof QuoteBar, number[]> = indicators.quote[0];
  const i = dates.length - 1;
  const bar: QuoteBar = { open: q.open[i], high: q.high[i], low: q.low[i], close: q.close[i], volume: q.volume[i] };
  assert(Object.values(q).every(values => values.length === dates.length) &&
    Number(bar.close.toFixed(2)) === meta.regularMarketPrice && Number.isSafeInteger(bar.volume) &&
    bar.volume > 0 && bar.volume === meta.regularMarketVolume, 'Regular close or volume mismatch');
  assert(events && typeof events === 'object' && !Array.isArray(events), 'Missing Yahoo events');
  function eventDates(kind: 'dividends' | 'splits') {
    const group = events[kind];
    if (group === undefined) return [];
    assert(group && typeof group === 'object' && !Array.isArray(group), 'Invalid Yahoo ' + kind);
    return Object.entries<{ date: number }>(group).map(([key, event]) => {
      const date = iso(event.date).slice(0, 10);
      assert(key === String(event.date) && date <= session, 'Invalid Yahoo event date');
      return date;
    });
  }
  return {
    symbol, window, regularMarketTime, regularMarketPrice: meta.regularMarketPrice, prevClose: q.close[i - 1],
    bar, dividendDates: eventDates('dividends'), splitDates: eventDates('splits'),
  };
}

/** Check the relationships inside the evidence independently of the file pins enforced by the builder. */
export function reconcileDay2Quotes(input: {
  mark: Buffer; parent: Buffer; secondary: Buffer; priorSecondary: Buffer; charts: Record<string, Buffer>;
}) {
  const mark: Mark = JSON.parse(input.mark.toString());
  const parent: Mark = JSON.parse(input.parent.toString());
  const secondary: Secondary = JSON.parse(input.secondary.toString());
  const priorSecondary: Secondary = JSON.parse(input.priorSecondary.toString());
  const { observations, mode, orders, newFees, interest, trialsSpent, parentSha256 } = mark;
  assert(mark.previous === previous && mark.session === session && observations === 2 &&
    mode === 'passive_frozen_inventory' && orders === 0 && newFees === 0 && interest === 0 && trialsSpent === 0,
    'Invalid Day-2 passive mark');
  assert.equal(parentSha256, sha256(input.parent), 'Day-1 parent SHA-256 mismatch');
  assert(parent.session === previous && parent.observations === 1, 'Invalid parent mark');
  assert.equal(mark.secondarySha256, sha256(input.secondary), 'Day-2 secondary SHA-256 mismatch');
  assert.equal(parent.secondarySha256, sha256(input.priorSecondary), 'Day-1 secondary SHA-256 mismatch');
  assert(secondary.provider === 'S&P Global Market Intelligence' && secondary.provider === priorSecondary.provider &&
    secondary.session === session && secondary.previous === previous && priorSecondary.session === previous &&
    Date.parse(secondary.checkedAt) >= Date.parse(closeTime), 'Wrong independent source or dates');
  assert.deepEqual(Object.keys(secondary.sources).sort(), symbols);
  const quotes = symbols.flatMap(symbol => windows.map((window, index) => {
    const bytes = input.charts[symbol + '-' + window + '.json.gz'];
    assert.equal(sha256(bytes), mark.yahooHashes[symbol][index], 'Yahoo hash mismatch in mark');
    const quote = inspectChart(bytes, symbol, window);
    assert.equal(quote.prevClose, parent.quotes[symbol].close, symbol + ' Day-1 close mismatch');
    assert.equal(quote.prevClose, mark.previousClose[symbol]);
    return quote;
  }));
  const inInterval = (date: string) => date > previous && date <= session;
  const exDividends = quotes.flatMap(q => q.dividendDates).filter(inInterval).length;
  const splits = quotes.flatMap(q => q.splitDates).filter(inInterval).length;
  assert(exDividends === 0 && splits === 0, 'Unexpected ex-dividend or split');
  const bars = (window: typeof windows[number]) =>
    Object.fromEntries(quotes.filter(q => q.window === window).map(q => [q.symbol, q.bar])) as Quotes;
  const primaryQuotes = bars('1mo');
  const otherWindow = bars('3mo');
  assert.deepEqual(primaryQuotes, otherWindow, 'Yahoo 1mo/3mo OHLCV mismatch');
  assert.deepEqual(primaryQuotes, mark.quotes, 'Yahoo OHLCV differs from mark');
  const windowCheck = crossCheckDualSourceQuotes({
    symbols: [...symbols], primarySource: 'yahoo_1mo', primaryQuotes, secondarySource: 'yahoo_3mo',
    secondaryQuotes: otherWindow, maxOhlcDiffPct: 0, maxVolumeDiffPct: 0, failOnVolumeMismatch: true, checkedAt: closeTime,
  });
  const w = windowCheck.details;
  assert(!w.independentProvider && w.comparedSymbols === 2 && w.maxAbsOhlcDiffPct === 0 &&
    !w.volumeDifferences.length, 'Yahoo windows disagree');
  const secondaryQuotes = {} as Quotes;
  const sourcePages = symbols.map(symbol => {
    const { url, sha256: reportedSha256, bars } = secondary.sources[symbol];
    assert.equal(bars.length, 2);
    assert.deepEqual(bars[0], priorSecondary.sources[symbol].bars[1], symbol + ' prior secondary bar mismatch');
    secondaryQuotes[symbol] = bars[1];
    assert.equal(Number(primaryQuotes[symbol].close.toFixed(2)), bars[1].close, symbol + ' secondary close mismatch');
    return { symbol, url, reportedSha256, priorBar: bars[0] };
  });
  const { check, details } = crossCheckDualSourceQuotes({
    symbols: [...symbols], primarySource: 'Yahoo', primaryQuotes, secondarySource: secondary.provider,
    secondaryQuotes, checkedAt: secondary.checkedAt, maxOhlcDiffPct: 0.1, maxVolumeDiffPct: 5, failOnVolumeMismatch: true,
  });
  assert(check.status === 'verified' && details.independentProvider && details.comparedSymbols === 2 &&
    !details.ohlcMismatches.length && !details.volumeMismatches.length, 'Independent quote check failed');
  assert.deepEqual(check, mark.dualSourceCheck, 'Dual-source summary differs from mark');
  assert.deepEqual(details, mark.details, 'Dual-source details differ from mark');
  return {
    markAudit: { observations, mode, orders, newFees, interest, trialsSpent, parentSha256, results: mark.results },
    primaryQuotes,
    quoteAudit: {
      verifiedYahooHashes: quotes.length, quotes, windowCheck: {
        comparedSymbols: w.comparedSymbols, maxAbsOhlcDiffPct: w.maxAbsOhlcDiffPct,
        maxAbsVolumeDiffPct: Math.max(0, ...w.volumeDifferences.map(d => d.diffPct)), independentProvider: w.independentProvider,
      },
      corporateActions: { afterExclusive: previous, throughInclusive: session, exDividends, splits },
      dualSourceCheck: check, details: details as DualSourceCrossCheckResult['details'], sourcePages,
      secondaryEvidence: 'Verified the archived S&P Global extracts. Page digests are reported by the archive.',
    },
  };
}

async function verifyRates(repoRoot: string, baseline: Calibration) {
  const { rows, frozenH15, supplement } = await loadVerifiedForwardRates({
    repoRoot, supplementPath: baseline.supplement.path, supplementFormat: 'h15',
    expectedSupplementSha256: baseline.supplement.sha256,
  });
  assert.deepEqual(frozenH15, baseline.frozenH15);
  assert.deepEqual(supplement, baseline.supplement);
  const [, first, second] = laggedRates([cutoff, previous, session], rows);
  assert(first && second);
  assert.deepEqual(first, { asOf: '2026-12-22', yieldPct: 4.45, days: 4 });
  assert.deepEqual(second, { asOf: '2026-12-23', yieldPct: 4.46, days: 1 });
  const { checks } = auditH15Expiry(rows, [previous, session], cutoff);
  assert.deepEqual(checks, baseline.h15ExpiryAudit.checks.slice(1, 3));
  assert(checks[1].status === 'pass' && checks[1].lagDays === 5);
  const { spreadBps, formula, calibrated: day1 } = baseline.cashSweep;
  const netYieldPct = second.yieldPct - spreadBps / 100;
  assert(spreadBps === 35 && netYieldPct === 4.11);
  return { first, second, cashSweep: { spreadBps, formula, day1, day2: { ...checks[1], netYieldPct } } };
}

type PriorState = Calibration['accounts']['H1'];
type Rates = { first: RateQuote; second: RateQuote };

/** Interest stays in the overlay. The second cash base is the first closing inventory, after any seed and fee. */
function rollForward(state: PriorState, quotes: Quotes, rates: Rates) {
  const { accrual: day1Accrual, snapshot: start } = state.calibrated;
  const { accountId } = day1Accrual;
  const ledger = new CashSweepLedger(35);
  const first = ledger.step({ date: previous, cashRate: rates.first }, day1Accrual.baseCash);
  assert.equal(first.dailyAmount, day1Accrual.amount);
  assert.equal(first.cumulativeInterest, day1Accrual.cumulativeInterest);
  assert.equal(first.cumulativeInterest, start.sweepCumulativeInterest);
  const { cash, receivables } = start;
  const { dailyAmount, cumulativeInterest } = ledger.step({ date: session, cashRate: rates.second }, cash);
  const priorAccrued = first.cumulativeInterest;
  assert.equal(dailyAmount, (cash + priorAccrued) * 4.11 / 36500, accountId + ' compounding mismatch');
  assert.equal(cumulativeInterest, priorAccrued + dailyAmount);
  const interestOnInterestUsd = dailyAmount - cash * 4.11 / 36500;
  assert(interestOnInterestUsd > 0 && Math.abs(interestOnInterestUsd - priorAccrued * 4.11 / 36500) < 1e-12);
  const accrual: ForwardCashSweepAccrual = {
    accountId, asOfRateDate: rates.second.asOf, yieldPct: rates.second.yieldPct, spreadBps: ledger.spreadBps,
    days: rates.second.days, baseCash: cash, amount: dailyAmount, cumulativeInterest,
  };
  const positions: AccountSnapshot['positions'] = {};
  let pureNav = cash + receivables;
  for (const [symbol, { quantity }] of Object.entries(start.positions)) {
    assert(symbol === 'SHY' || symbol === 'SPY.US', 'Unexpected frozen position');
    const close = quotes[symbol === 'SHY' ? 'SHY' : 'SPY'].close;
    positions[symbol] = { quantity, close };
    pureNav += quantity * close;
  }
  const snapshot: AccountSnapshot = {
    cash, positions, receivables, pureNav, sweepCumulativeInterest: cumulativeInterest, sweptNav: pureNav + cumulativeInterest,
  };
  const change = pureNav - start.pureNav;
  const cumulativeChange = pureNav - state.openingNav;
  return {
    openingNav: state.openingNav, previousNav: start.pureNav, change, returnPct: 100 * change / start.pureNav,
    cumulativeChange, cumulativePct: 100 * cumulativeChange / state.openingNav,
    day1Accrual, priorAccrued, interestOnInterestUsd, accrual, snapshot,
  };
}

function reconcileBalanced(
  baseline: Calibration, quotes: Quotes, rates: Rates, h1: ReturnType<typeof rollForward>,
) {
  const { conventionA: a, conventionB: b, spyBudget, spyWeight, h1Weight, accountId } = baseline.balanced;
  const { driftBandPct } = BALANCED_TEMPLATE;
  const nextSession = baseline.h15ExpiryAudit.checks[3].date;
  assert.equal(nextSession, '2026-12-30');
  const isMonthEnd = session.slice(0, 7) !== nextSession.slice(0, 7);
  function variant(seed: typeof a.passive) {
    const { entryPrice, feeBps, feeUsd } = seed;
    const rolled = rollForward(seed, quotes, rates);
    const { positions, pureNav, sweptNav } = rolled.snapshot;
    const spyValueUsd = positions['SPY.US'].quantity * quotes.SPY.close;
    const spyWeightPure = spyValueUsd / pureNav;
    const spyWeightSwept = spyValueUsd / sweptNav;
    const maxAbsDrift = Math.max(Math.abs(spyWeightPure - spyWeight), Math.abs(spyWeightSwept - spyWeight));
    const rebalanceTriggeredStrict = isMonthEnd;
    const rebalanceTriggeredDriftBand = isMonthEnd && maxAbsDrift > driftBandPct / 100 + 1e-12;
    assert(maxAbsDrift < driftBandPct / 100, 'SPY weight outside drift band');
    assert(!rebalanceTriggeredStrict && !rebalanceTriggeredDriftBand, 'Unexpected balanced rebalance');
    return {
      entryPrice, feeBps, feeUsd, ...rolled, spyValueUsd, spyWeightPure, spyWeightSwept, maxAbsDrift,
      rebalanceTriggeredStrict, rebalanceTriggeredDriftBand,
    };
  }
  const passive = variant(a.passive);
  const feeSensitivity = variant(a.feeSensitivity);
  const track = variant(b);
  const h1Cash = h1Weight * h1.snapshot.cash;
  assert.equal(passive.day1Accrual.baseCash, h1Cash + spyBudget);
  assert.deepEqual(passive.day1Accrual, feeSensitivity.day1Accrual);
  assert.equal(passive.accrual.baseCash, h1Cash);
  assert.equal(feeSensitivity.accrual.baseCash, h1Cash - feeSensitivity.feeUsd);
  assert.equal(track.day1Accrual.baseCash, h1Cash);
  assert.equal(track.accrual.baseCash, h1Cash);
  assert.equal(track.accrual.amount, h1Weight * h1.accrual.amount, 'Track A interest attribution mismatch');

  // With no intervening SPY ex-date, the close ratio is the TR growth factor.
  const priorSpy = b.calibrated.snapshot.positions['SPY.US'].close;
  const spyCurve = [
    { date: cutoff, equity: b.entryPrice }, { date: previous, equity: priorSpy }, { date: session, equity: quotes.SPY.close },
  ];
  function trackCurve(key: 'pureNav' | 'sweptNav') {
    const result = buildBalancedPortfolioCurve(spyCurve, [
      { date: cutoff, equity: h1.openingNav },
      { date: previous, equity: baseline.accounts.H1.calibrated.snapshot[key] },
      { date: session, equity: h1.snapshot[key] },
    ], { initialCapital: h1.openingNav });
    assert.equal(result.rebalanceEvents.length, 0);
    assert(Math.abs(result.curve[1].equity - b.calibrated.snapshot[key]) < 1e-8 &&
      Math.abs(result.curve[2].equity - track.snapshot[key]) < 1e-8, 'Track A curve mismatch: ' + key);
    return result.curve;
  }
  const curve = { pureNav: trackCurve('pureNav'), sweptNav: trackCurve('sweptNav') };
  const denominatorUsd = baseline.balanced.aMinusB.denominatorUsd;
  function difference(key: 'passive' | 'feeSensitivity', current: typeof passive) {
    const day1 = baseline.balanced.aMinusB[key];
    const extraShares = current.snapshot.positions['SPY.US'].quantity - track.snapshot.positions['SPY.US'].quantity;
    const spyPnl = extraShares * (quotes.SPY.close - priorSpy);
    const pureGap = current.snapshot.pureNav - track.snapshot.pureNav;
    const sweptGap = current.snapshot.sweptNav - track.snapshot.sweptNav;
    function components(spyMoveAvoidedUsd: number, interestDiffUsd: number, feeUsd: number, pureUsd: number, sweptUsd: number) {
      assert(Math.abs(pureUsd - (spyMoveAvoidedUsd - feeUsd)) < 1e-8 &&
        Math.abs(sweptUsd - (pureUsd + interestDiffUsd)) < 1e-8, 'Unexplained A minus B: ' + key);
      return {
        spyMoveAvoidedUsd, interestDiffUsd, feeUsd, pureUsd, pureBps: pureUsd / denominatorUsd * 10000,
        sweptUsd, sweptBps: sweptUsd / denominatorUsd * 10000,
      };
    }
    const day2 = components(spyPnl, current.accrual.amount - track.accrual.amount, 0,
      pureGap - day1.pureUsd, sweptGap - day1.sweptUsd);
    const cumulative = components(day1.spyMoveAvoidedUsd + spyPnl,
      current.accrual.cumulativeInterest - track.accrual.cumulativeInterest, current.feeUsd, pureGap, sweptGap);
    assert(Math.abs(cumulative.interestDiffUsd - day1.interestUsd - day2.interestDiffUsd) < 1e-10);
    return { day2, cumulative };
  }
  return {
    accountId, spyBudget, spyWeight, h1Weight, driftBandPct, nextSession, isMonthEnd,
    conventionA: { name: 'anchor_literal_close_entry', passive, feeSensitivity },
    conventionB: { name: 'track_a_balanced_tr_anchor', ...track, curve },
    aMinusB: {
      denominatorUsd, basis: 'Both periods use frozen opening NAV. Day-2 measures the change in the A minus B gap.',
      passive: difference('passive', passive), feeSensitivity: difference('feeSensitivity', feeSensitivity),
    },
  };
}

function verifySequence(repoRoot: string, seed: Buffer, day1: ForwardDailyEntry, day2: ForwardDailyEntry) {
  const dir = mkdtempSync(path.join(tmpdir(), 'shadow-forward-day2-'));
  try {
    const file = path.resolve(dir, 'ledger.json');
    writeFileSync(file, seed, { flag: 'wx' });
    const sync = (entry: ForwardDailyEntry, dryRun = false) =>
      syncForwardLedgerEntry({ repoRoot, ledgerPath: file, entry, dryRun, verifyAnchorRunHashes: true });
    function append(entry: ForwardDailyEntry, count: number) {
      const preview = sync(entry, true);
      assert(preview.action === 'would_append' && !preview.mutated && preview.entryCount === count);
      const saved = sync(entry);
      assert(saved.action === 'appended' && saved.mutated && saved.entryCount === count);
      return { preview, saved };
    }
    const first = append(day1, 1);
    const second = append(day2, 2);
    const ledger = loadForwardLedger(file);
    assert.deepEqual(ledger.entries, [day1, day2]);
    for (const credit of day2.cashSweepAccruals) {
      const priorSnapshot = day1.snapshots[credit.accountId];
      assert.equal(credit.baseCash, priorSnapshot.cash);
      assert.equal(credit.cumulativeInterest, priorSnapshot.sweepCumulativeInterest + credit.amount);
      assert.equal(credit.cumulativeInterest, day2.snapshots[credit.accountId].sweepCumulativeInterest);
    }
    const savedBytes = readFileSync(file);
    const duplicate = sync(day2);
    assert(duplicate.action === 'already_recorded_noop' && !duplicate.mutated && duplicate.entryCount === 2);
    // Both dates are occupied. Backdating the second payload onto the first must throw.
    assert.throws(() => sync({ ...day2, date: previous }), /Idempotency conflict for date 2026-12-28/);
    // Sync skips pre-start dates. The underlying in-memory append guard rejects them explicitly.
    const backdated = { ...day2, date: cutoff };
    const preStart = sync(backdated);
    assert(preStart.action === 'no_new_session_skip' && !preStart.mutated && preStart.entryCount === 2);
    assert.throws(() => appendForwardDailyEntry(ledger, backdated), /Cannot record backdated entry/);
    assert(savedBytes.equals(readFileSync(file)), 'Duplicate or backdated attempt changed temporary ledger');
    // Exercise chronological rejection separately from duplicate detection by leaving a gap in a second copy.
    const gapFile = path.resolve(dir, 'gap.json');
    const gapLedger = { ...ledger, entries: [day2] };
    const gapBytes = Buffer.from(JSON.stringify(gapLedger));
    writeFileSync(gapFile, gapBytes, { flag: 'wx' });
    const outOfOrder = syncForwardLedgerEntry({
      repoRoot, ledgerPath: gapFile, entry: day1, dryRun: false, verifyAnchorRunHashes: true,
    });
    assert(outOfOrder.action === 'out_of_order_reject' && !outOfOrder.mutated && outOfOrder.entryCount === 1);
    assert.throws(() => appendForwardDailyEntry(gapLedger, day1), /strictly chronological/);
    assert(gapBytes.equals(readFileSync(gapFile)), 'Out-of-order attempt changed temporary ledger');
    return {
      isolation: 'temporary_copy', day1: first, day2: second,
      duplicate: { ...duplicate, syncAction: duplicate.action, action: 'skipped_duplicate' },
      backdatedConflictRejected: true, preStart, backdatedAppendRejected: true,
      gapProbe: { outOfOrder, chronologicalAppendRejected: true }, unchangedAfterRetries: true,
      entryDates: ledger.entries.map(entry => entry.date), entriesSha256: sha256(Buffer.from(JSON.stringify(ledger.entries))),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function buildForwardDay2(repoRoot = process.cwd()) {
  const inputSha256: Record<string, string> = {};
  function read(file: string, expected: string) {
    const bytes = readFileSync(path.join(repoRoot, file));
    const digest = sha256(bytes);
    assert.equal(digest, expected, 'SHA-256 mismatch: ' + file);
    inputSha256[file] = digest;
    return bytes;
  }
  const seed = read(ledgerPath, ledgerHash);
  const beforeSha256 = inputSha256[ledgerPath];
  assert.deepEqual(JSON.parse(seed.toString()).entries, []);
  const archived = read(calibrationPath, '4c1b2e3f9abeec14dc75d2c1c62a031e20e939bc365ef16e5452fbe90044dc1d');
  const external = read(externalPath, '2c4fab46f9a97f4b7a2707db8756e8778ce253573f1c9e7918dbd8410dbd3d0c');
  const mark = read(daily + 'mark.json', 'b4118813597a73281ad2f715f277c6f9a5d374748430194b4db2522b309ca47a');
  const secondary = read(daily + 'secondary.json', '2a4d2356fbcd287559c7c273a80f9bf0d06808ec9e9966d532fcfcea6ae09cbc');
  const charts = Object.fromEntries(Object.entries(chartHashes).map(([file, hash]) => [file, read(daily + file, hash)]));
  const baseline = await buildForwardCalibration(repoRoot);
  assert(archived.equals(Buffer.from(JSON.stringify(baseline, null, 2) + '\n')), 'Day-1 calibration replay mismatch');
  Object.assign(inputSha256, baseline.inputSha256);
  const readPrior = (file: string) => read(file, baseline.inputSha256[file]);
  const h15Path = baseline.externalChecks.calibrationPath;
  const { generatedAt: day1GeneratedAt, ...day1Checks } = JSON.parse(readPrior(h15Path).toString());
  const { generatedAt: weeklyGeneratedAt, ...weeklyChecks } = JSON.parse(external.toString());
  assert.deepEqual(weeklyChecks, day1Checks, 'Weekly and shadow H.15 checks differ');
  const { markAudit, primaryQuotes, quoteAudit } = reconcileDay2Quotes({
    mark, secondary, charts, parent: readPrior(prior + 'mark.json'), priorSecondary: readPrior(prior + 'secondary.json'),
  });
  const rates = await verifyRates(repoRoot, baseline);
  function account(id: 'HG' | 'H1') {
    const result = rollForward(baseline.accounts[id], primaryQuotes, rates);
    const { change, returnPct, cumulativePct, snapshot } = result;
    assert.deepEqual({ nav: snapshot.pureNav, change, returnPct, cumulativePct }, markAudit.results[id],
      id + ' passive mark mismatch');
    return result;
  }
  const HG = account('HG');
  const H1 = account('H1');
  const balanced = reconcileBalanced(baseline, primaryQuotes, rates, H1);
  const chosen = balanced.conventionA.passive;
  const entry: ForwardDailyEntry = {
    date: session, recordedAt: quoteAudit.dualSourceCheck.checkedAt!, isMonthEnd: balanced.isMonthEnd,
    rebalanceTriggeredStrict: chosen.rebalanceTriggeredStrict, rebalanceTriggeredDriftBand: chosen.rebalanceTriggeredDriftBand,
    signals: [], fills: [], dividends: [], cashSweepAccruals: [HG.accrual, H1.accrual, chosen.accrual],
    dualSourceCheck: quoteAudit.dualSourceCheck,
    snapshots: { HG: HG.snapshot, H1: H1.snapshot, 'balanced-20spy-80h1': chosen.snapshot },
    anomalies: [...baseline.entry.anomalies],
  };
  const dryRun = verifySequence(repoRoot, seed, baseline.entry, entry);
  const afterSha256 = sha256(readFileSync(path.join(repoRoot, ledgerPath)));
  assert.equal(afterSha256, ledgerHash, 'Production ledger changed during Day-2 replay');
  return {
    schemaVersion: 1, mode: 'shadow_forward_session', session, previous, anchorCutoff: cutoff,
    trialsSpent: 0, cronEnabled: false, liveOrdersEnabled: false, inputSha256,
    externalChecks: {
      calibrationPath, calibrationReplayByteMatch: true, h15Path, externalPath, day1GeneratedAt, weeklyGeneratedAt,
      generatedAtDiffers: day1GeneratedAt !== weeklyGeneratedAt, identicalChecks: true,
    },
    markAudit, quoteAudit, cashSweep: rates.cashSweep, accounts: { HG, H1 }, balanced, entry, dryRun,
    ledgerAudit: { path: ledgerPath, beforeSha256, afterSha256, unchanged: beforeSha256 === afterSha256, entryCount: 0 },
  };
}
