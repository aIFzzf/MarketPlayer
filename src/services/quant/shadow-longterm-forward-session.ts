/** Offline, single-session reconciliation. The production ledger is only ever previewed. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { BALANCED_TEMPLATE, buildBalancedPortfolioCurve } from './balanced-portfolio';
import { CashSweepLedger, DEFAULT_SWEEP_SPREAD_BPS } from './cash-sweep';
import {
  assertRecordOnlySafety, seedForwardLedgerFromAnchor,
  type AccountSnapshot, type ForwardAnchorSource, type ForwardCashSweepAccrual,
  type ForwardDailyEntry, type ForwardPaperLedgerFile, type LedgerAccountId,
} from './forward-paper-ledger';
import { laggedRates, RATE_FILE, type RateQuote } from './momentum-cash';
import { crossCheckDualSourceQuotes, syncForwardLedgerEntry, type QuoteBar } from './shadow-longterm-forward-sync';
import { auditH15Expiry, loadVerifiedForwardRates as loadForwardH15Rates } from './shadow-longterm-rates';

const cutoff = '2026-12-24';
const session = '2026-12-28';
const nextSession = '2026-12-29';
const closeTime = session + 'T21:00:00.000Z';
const balancedId = 'balanced-20spy-80h1';
const folder = 'reports/weekly-momentum/m03h-20261227-235718';
const ledgerPath = 'reports/long-term-track-a/forward-ledger.json';
const symbols = ['SHY', 'SPY'] as const;
const windows = ['1mo', '3mo'] as const;
type SymbolId = typeof symbols[number];
type WindowId = typeof windows[number];
type Account = 'HG' | 'H1';
interface FirstMark {
  session: string;
  observations: number;
  startHash: string;
  hashes: Record<SymbolId, [string, string]>;
  results: Record<Account, { nav: number; change: number; returnPct: number }>;
}

interface Chart {
  meta: {
    symbol: string; range: string; dataGranularity: string; regularMarketTime: number;
    currentTradingPeriod: { regular: { start: number; end: number; timezone: string; gmtoffset: number } };
  };
  timestamp: number[];
  indicators: { quote: Array<Record<keyof QuoteBar, number[]>> };
  events: { dividends?: Record<string, { date: number }>; splits?: Record<string, { date: number }> };
}

function iso(seconds: number): string {
  assert(Number.isSafeInteger(seconds), 'Invalid Yahoo timestamp');
  return new Date(seconds * 1000).toISOString();
}

function inspectQuote(bytes: Buffer, symbol: SymbolId, window: WindowId) {
  const { chart } = JSON.parse(gunzipSync(bytes).toString('utf8'));
  assert(chart.error === null && chart.result.length === 1, 'Invalid Yahoo chart');
  const { meta, timestamp, indicators, events }: Chart = chart.result[0];
  assert(meta.symbol === symbol && meta.range === window && meta.dataGranularity === '1d', 'Wrong Yahoo series');
  const regular = meta.currentTradingPeriod.regular;
  const regularMarketTime = iso(meta.regularMarketTime);
  assert(regular.timezone === 'EST' && regular.gmtoffset === -18000 && iso(regular.end) === closeTime &&
    meta.regularMarketTime >= regular.end && regularMarketTime === closeTime, 'Pre-close or wrong regularMarketTime');

  const dates = timestamp.map(t => iso(t).slice(0, 10));
  assert(dates.every((d, i) => !i || d > dates[i - 1]), 'Out-of-order or duplicate Yahoo bar');
  assert(dates.at(-1) === session && dates.at(-2) === cutoff && timestamp.at(-1) === regular.start,
    'Missing 2026-12-28 bar or incorrect prior session');
  const q = indicators.quote[0];
  const i = dates.length - 1;
  const prevClose = q.close[i - 1];
  assert(Number.isFinite(prevClose) && prevClose > 0, symbol + ' invalid prior close');
  const bar: QuoteBar = { open: q.open[i], high: q.high[i], low: q.low[i], close: q.close[i], volume: q.volume[i] };
  assert(Number.isSafeInteger(bar.volume) && bar.volume > 0, 'Invalid Yahoo volume');

  assert(events && typeof events === 'object' && !Array.isArray(events), 'Missing Yahoo events evidence');
  function inspectEvents(kind: 'dividends' | 'splits') {
    const group = events[kind];
    if (group === undefined) return [];
    assert(group && typeof group === 'object' && !Array.isArray(group), 'Invalid Yahoo ' + kind);
    return Object.entries(group).map(([key, event]) => {
      const date = iso(event.date).slice(0, 10);
      assert(key === String(event.date) && date <= session, 'Invalid Yahoo ' + kind + ' date');
      return date;
    });
  }
  return {
    symbol, window, regularMarketTime, regularEnd: iso(regular.end), timezone: regular.timezone,
    prevClose, bar, dividendDates: inspectEvents('dividends'), splitDates: inspectEvents('splits'),
  };
}

// The benchmark CSV quotes index units. Reconstruct its last return with the frozen
// price tape and outstanding distribution, keeping subsequent Yahoo revisions visible.
function reconcileSpyBenchmark(csv: string, extension: Buffer, income: Buffer, forwardPrevClose: number) {
  const lines = csv.trim().split(/\r?\n/);
  const col = lines[0].split(',').indexOf('SPY · 含息指数');
  const [previous, last] = lines.slice(-2).map(line => line.split(','));
  assert(col > 0 && previous[0] === '2026-12-23' && last[0] === cutoff, 'Incorrect SPY benchmark tail');
  const { rows } = JSON.parse(extension.toString('utf8'));
  const previousClose = rows[previous[0]].SPY[3];
  const frozenClose = rows[cutoff].SPY[3];
  const distributions: [string, string, string, number][] = JSON.parse(income.toString('utf8')).events;
  const outstanding = distributions.filter(([ex, ticker, pay]) =>
    ticker === 'SPY.US' && ex <= previous[0] && pay > cutoff);
  const receivablePerShare = outstanding.reduce((sum, row) => sum + row[3], 0);
  const previousIndex = Number(previous[col]);
  const anchorIndex = Number(last[col]);
  const impliedClose = anchorIndex / previousIndex * (previousClose + receivablePerShare) - receivablePerShare;
  assert(Math.abs(impliedClose - frozenClose) < 1e-10, 'SPY TR index inconsistent with frozen close');
  assert(frozenClose === 740.2100219726562 && forwardPrevClose === 740.22998046875,
    'Unexpected SPY close revision');
  return {
    column: 'SPY · 含息指数', previousDate: previous[0], previousIndex, anchorIndex, previousClose,
    outstanding, receivablePerShare, impliedClose, frozenClose, forwardPrevClose,
    matchesFrozenClose: forwardPrevClose === frozenClose,
    revisionUsd: forwardPrevClose - frozenClose, revisionBps: (forwardPrevClose - frozenClose) / frozenClose * 10000,
    status: 'pending_review', conventionBPriceSource: 'forward-quotes SPY 2026-12-24 close',
  };
}

function accrue(accountId: LedgerAccountId, baseCash: number, cashRate: RateQuote): ForwardCashSweepAccrual {
  const ledger = new CashSweepLedger(DEFAULT_SWEEP_SPREAD_BPS);
  const { dailyAmount, cumulativeInterest } = ledger.step({ date: session, cashRate }, baseCash);
  return {
    accountId, baseCash, asOfRateDate: cashRate.asOf, yieldPct: cashRate.yieldPct,
    spreadBps: ledger.spreadBps, days: cashRate.days, amount: dailyAmount, cumulativeInterest,
  };
}

function snapshot(cash: number, positions: AccountSnapshot['positions'], interest: number): AccountSnapshot {
  const pureNav = Object.values(positions).reduce((sum, p) => sum + p.quantity * p.close, cash);
  return { cash, positions, receivables: 0, pureNav, sweepCumulativeInterest: interest, sweptNav: pureNav + interest };
}

function passiveMark(id: Account, initial: AccountSnapshot, shyClose: number, rate: RateQuote, first: FirstMark) {
  const shy = initial.positions.SHY;
  const change = shy ? shy.quantity * (shyClose - shy.close) : 0;
  const returnPct = 100 * change / initial.pureNav;
  const accrual = accrue(id, initial.cash, rate);
  const marked = snapshot(initial.cash, shy ? { SHY: { quantity: shy.quantity, close: shyClose } } : {}, accrual.amount);
  const reference = first.results[id];
  const absDiff = {
    pureNav: Math.abs(marked.pureNav - reference.nav), change: Math.abs(change - reference.change),
    returnPct: Math.abs(returnPct - reference.returnPct),
  };
  for (const [key, value] of Object.entries(reference)) assert(Number.isFinite(value), 'Invalid ' + id + ' ' + key);
  for (const [key, diff] of Object.entries(absDiff)) assert(diff < 1e-10, id + ' forward-first mismatch: ' + key);
  return { openingNav: initial.pureNav, change, returnPct, reference, absDiff, snapshot: marked, accrual };
}

function reconcileBalanced(
  initial: AccountSnapshot, h1: ReturnType<typeof passiveMark>, rate: RateQuote, spyPrev: number, spyClose: number,
) {
  const { spyWeight, h1Weight } = BALANCED_TEMPLATE;
  // Keep the original dollar allocation. Sweep credits are an overlay, never trading cash.
  const spyBudget = h1.openingNav * spyWeight;
  const h1Cash = h1.snapshot.cash * h1Weight;
  const shy = { quantity: initial.positions.SHY.quantity, close: h1.snapshot.positions.SHY.close };
  function variant(entryPrice: number, baseCash: number, feeBps: number) {
    const feeUsd = spyBudget * feeBps / 10000;
    const accrual = accrue(balancedId, baseCash, rate);
    const positions = { 'SPY.US': { quantity: spyBudget / entryPrice, close: spyClose }, SHY: shy };
    const marked = snapshot(h1Cash - feeUsd, positions, accrual.amount);
    return {
      entryPrice, feeBps, feeUsd, accrual, ...marked,
      returnPct: (marked.pureNav - initial.pureNav) / initial.pureNav * 100,
      sweptReturnPct: (marked.sweptNav - initial.pureNav) / initial.pureNav * 100,
    };
  }
  const passive = variant(spyClose, initial.cash, 0);
  const feeSensitivity = variant(spyClose, initial.cash, 5);
  const trackA = variant(spyPrev, h1Cash, 0);
  // No ex-date in this interval, so the SPY TR growth factor is the close ratio.
  function trackNav(h1End: number) {
    return buildBalancedPortfolioCurve(
      [{ date: cutoff, equity: spyPrev }, { date: session, equity: spyClose }],
      [{ date: cutoff, equity: h1.openingNav }, { date: session, equity: h1End }],
      { initialCapital: h1.openingNav },
    ).curve[1].equity;
  }
  const curve = { pureNav: trackNav(h1.snapshot.pureNav), sweptNav: trackNav(h1.snapshot.sweptNav) };
  assert(Math.abs(curve.pureNav - trackA.pureNav) < 1e-8 && Math.abs(curve.sweptNav - trackA.sweptNav) < 1e-8,
    'Track A sleeve attribution mismatch');
  function delta(a: typeof passive) {
    const pureUsd = a.pureNav - trackA.pureNav;
    const sweptUsd = a.sweptNav - trackA.sweptNav;
    const interestUsd = a.accrual.amount - trackA.accrual.amount;
    const spyMoveAvoidedUsd = trackA.positions['SPY.US'].quantity * (spyPrev - spyClose);
    assert(Math.abs(sweptUsd - (spyMoveAvoidedUsd + interestUsd - a.feeUsd)) < 1e-8, 'Unexplained balanced delta');
    return {
      spyMoveAvoidedUsd, interestUsd, feeUsd: a.feeUsd, pureUsd, pureBps: pureUsd / initial.pureNav * 10000,
      sweptUsd, sweptBps: sweptUsd / initial.pureNav * 10000,
    };
  }
  return {
    accountId: balancedId, opening: initial, spyBudget, spyWeight, h1Weight,
    budgetBasis: '20% of frozen H1 NAV, fractional SPY, fee charged to cash on the same notional',
    anchor_literal_close_entry: { passive, feeSensitivity },
    track_a_balanced_tr_anchor: { ...trackA, curve },
    aMinusB: { denominatorUsd: initial.pureNav, passive: delta(passive), feeSensitivity: delta(feeSensitivity) },
  };
}

export async function buildForwardSession(repoRoot = process.cwd()) {
  const inputSha256: Record<string, string> = {};
  function read(file: string, expected?: string): Buffer {
    const bytes = readFileSync(path.join(repoRoot, file));
    const hash = createHash('sha256').update(bytes).digest('hex');
    if (expected !== undefined) assert.equal(hash, expected, 'SHA-256 mismatch: ' + file);
    inputSha256[file] = hash;
    return bytes;
  }
  const manifest = folder + '/forward-first.json';
  const first: FirstMark = JSON.parse(read(manifest).toString('utf8'));
  assert(first.session === session && first.observations === 1, 'Out-of-order first session');
  assert.deepEqual(Object.keys(first.hashes).sort(), symbols);
  const anchor: ForwardAnchorSource = JSON.parse(read(folder + '/forward-start.json', first.startHash).toString('utf8'));
  assert(anchor.cutoff === cutoff && anchor.nextSession === session, 'Unexpected anchor dates');
  const ledger: ForwardPaperLedgerFile = JSON.parse(read(ledgerPath,
    '94c48eac5f2d06ca451384897ad91debc39f16a6c234cb5ea0ef44e5ef635691').toString('utf8'));
  assertRecordOnlySafety(ledger);
  assert.equal(ledger.entries.length, 0, 'Expected empty Day-1 ledger');
  const initial = ledger.initialSnapshots;
  assert.deepEqual(initial, seedForwardLedgerFromAnchor(anchor).initialSnapshots, 'Frozen inventory mismatch');
  assert.deepEqual(ledger.template, BALANCED_TEMPLATE);
  assert.equal(ledger.cashSpreadBps, DEFAULT_SWEEP_SPREAD_BPS);

  const quotes = symbols.flatMap(symbol => {
    const hashes = first.hashes[symbol];
    assert(Array.isArray(hashes) && hashes.length === windows.length && hashes.every(h => /^[0-9a-f]{64}$/.test(h)),
      'Invalid manifest hashes for ' + symbol);
    return windows.map((window, i) => {
      const file = folder + '/forward-quotes/' + symbol + '-' + window + '.json.gz';
      return inspectQuote(read(file, hashes[i]), symbol, window);
    });
  });
  const spyPrevClose = quotes.find(q => q.symbol === 'SPY')!.prevClose;
  for (const q of quotes) {
    const expected = q.symbol === 'SHY' ? initial.H1.positions.SHY.close : spyPrevClose;
    assert.equal(q.prevClose, expected, q.symbol + ' anchor close mismatch');
  }
  const inInterval = (date: string) => date > cutoff && date <= session;
  const exDividends = quotes.flatMap(q => q.dividendDates).filter(inInterval).length;
  const splits = quotes.flatMap(q => q.splitDates).filter(inInterval).length;
  assert(!exDividends && !splits, 'Unverified dividends or splits in the forward interval');
  const bars = (window: WindowId): Record<string, QuoteBar> =>
    Object.fromEntries(quotes.filter(q => q.window === window).map(q => [q.symbol, q.bar]));
  const recordedAt = quotes[0].regularMarketTime;
  const primaryQuotes = bars('1mo');
  const crossCheck = crossCheckDualSourceQuotes({
    symbols: [...symbols], primarySource: 'yahoo_1mo', primaryQuotes,
    secondarySource: 'yahoo_3mo', secondaryQuotes: bars('3mo'), maxOhlcDiffPct: 0,
    maxVolumeDiffPct: 0, failOnVolumeMismatch: false, checkedAt: recordedAt,
  });
  const { check, details } = crossCheck;
  const maxAbsVolumeDiffPct = Math.max(0, ...details.volumeDifferences.map(diff => diff.diffPct));
  assert(check.status === 'pending_secondary' && !details.independentProvider &&
    details.comparedSymbols === 2 && details.maxAbsOhlcDiffPct === 0 && !details.volumeDifferences.length,
    'Yahoo OHLCV mismatch or unexpected provider status');
  const spyBenchmark = reconcileSpyBenchmark(
    read(folder + '/benchmark-daily.csv', 'aaf9887a7388951a6bb3c5072dafe56722977605a192faf496b27026550093ae').toString('utf8'),
    read(folder + '/extension.json', 'ac2d261676085ffd25f075a956dc6da352a276adf4af932b34a5285d515b6ae6'),
    read('public/data/m03f-income-20261218.json', '4d3b9f2eaed8146343d1ad120b115f680a704b3e4872628c5ab5912c8bd02e04'),
    spyPrevClose,
  );

  const { rows, frozenH15 } = await loadForwardH15Rates({ repoRoot });
  inputSha256['public/data/' + RATE_FILE] = frozenH15.sha256;
  const rate = laggedRates([cutoff, session], rows)[1];
  const expiry = auditH15Expiry(rows, [session, nextSession], cutoff);
  const [current, next] = expiry.checks;
  assert(rate && rate.asOf === '2026-12-16' && rate.yieldPct === 4.39 && rate.days === 4 &&
    current.status === 'pass' && current.lagDays === 8, 'Unexpected Day-1 H.15 rate');
  assert(next.status === 'throw' && next.lagDays === 12 && expiry.minAdditionalObsRequiredForFirstFailure === 2 &&
    expiry.requiredWindowForFirstFailure?.afterExclusive === '2026-12-17' &&
    expiry.requiredWindowForFirstFailure.beforeExclusive === session, 'Unexpected H.15 expiry');
  const HG = passiveMark('HG', initial.HG, primaryQuotes.SHY.close, rate, first);
  const H1 = passiveMark('H1', initial.H1, primaryQuotes.SHY.close, rate, first);
  // Pin the manifest itself too, so re-hashing a substituted chart cannot authorize it.
  assert.equal(inputSha256[manifest], '80e610e065b58bff9a6fa307037c2ac92fd0550e23c06012a3435b6cce9dfd4a',
    'forward-first.json SHA-256 mismatch');
  const balanced = reconcileBalanced(initial[balancedId], H1, rate, spyPrevClose, primaryQuotes.SPY.close);
  const chosen = balanced.anchor_literal_close_entry.passive;
  const entry: ForwardDailyEntry = {
    date: session, recordedAt, isMonthEnd: false, rebalanceTriggeredStrict: false, rebalanceTriggeredDriftBand: false,
    signals: [], fills: [], dividends: [], cashSweepAccruals: [HG.accrual, H1.accrual, chosen.accrual],
    dualSourceCheck: check,
    snapshots: {
      HG: HG.snapshot, H1: H1.snapshot,
      [balancedId]: snapshot(chosen.cash, chosen.positions, chosen.accrual.amount),
    },
    anomalies: [
      'Quotes remain pending_secondary because both Yahoo windows share a provider.',
      'Using anchor_literal_close_entry with a zero-fee passive SPY seed at first close. Track A comparison only.',
      'SPY prior close differs from the frozen TR benchmark tape. Review the revision before use.',
      '2026-12-29 blocked by stale H.15 rates.',
    ],
  };
  const dryRun = syncForwardLedgerEntry({ repoRoot, ledgerPath, entry, dryRun: true, verifyAnchorRunHashes: true });
  assert(dryRun.action === 'would_append' && !dryRun.mutated && dryRun.entryCount === 1, 'Unexpected ledger preview');
  // The dry-run readiness check above verifies both on-disk run digests against the frozen anchor.
  for (const { run, sha256 } of Object.values(ledger.anchorRuns)) {
    inputSha256['reports/backtests/weekly-momentum-htv/' + run + '.json'] = sha256;
  }
  return {
    schemaVersion: 1, mode: 'shadow_forward_session', session, anchorCutoff: cutoff,
    trialsSpent: 0, cronEnabled: false, liveOrdersEnabled: false, inputSha256,
    quoteAudit: {
      verifiedHashes: quotes.length, quotes, crossCheck, maxAbsVolumeDiffPct,
      corporateActions: { afterExclusive: cutoff, throughInclusive: session, exDividends, splits },
      spyBenchmark,
    },
    cashSweep: {
      spreadBps: DEFAULT_SWEEP_SPREAD_BPS, netYieldPct: Math.max(0, rate.yieldPct - DEFAULT_SWEEP_SPREAD_BPS / 100),
      formula: '(baseCash + priorAccrued) * netYieldPct * intervalDays / 36500',
      priorAccrued: 0, maxLagDays: 10, expiry,
    },
    accounts: { HG, H1 }, balanced, entry, dryRun,
  };
}
