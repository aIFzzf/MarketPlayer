/** Offline replay of the 2026-12-28 close with evidence available on December 29. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { buildBalancedPortfolioCurve } from './balanced-portfolio';
import { CashSweepLedger, DEFAULT_SWEEP_SPREAD_BPS } from './cash-sweep';
import type { AccountSnapshot, ForwardCashSweepAccrual, ForwardDailyEntry } from './forward-paper-ledger';
import { laggedRates, type RateQuote } from './momentum-cash';
import { buildForwardSession } from './shadow-longterm-forward-session';
import {
  crossCheckDualSourceQuotes, syncForwardLedgerEntry, type DualSourceCrossCheckResult, type QuoteBar,
} from './shadow-longterm-forward-sync';
import {
  auditForwardLedgerReadiness, auditH15Expiry, loadVerifiedForwardRates as loadForwardH15Rates,
  parseFrozenH15Csv, parseSupplementalRateCsv, type LoadedForwardRates,
} from './shadow-longterm-rates';

const cutoff = '2026-12-24';
const session = '2026-12-28';
const nyseSessions = [
  cutoff, session, '2026-12-29', '2026-12-30', '2026-12-31',
  '2027-01-04', '2027-01-05', '2027-01-06', '2027-01-07', '2027-01-08',
];
const ratesDir = 'data/backtest-bars/htv-forward/20261229/';
const supplementPath = ratesDir + 'h15-3m-20261224.csv';
const folder = 'reports/weekly-momentum/m03h-20261227-235718/';
const daily = folder + 'forward-daily/' + session + '/';
const ledgerPath = 'reports/long-term-track-a/forward-ledger.json';
const sessionPath = 'reports/shadow-longterm/forward-session-20261228.json';
const calibrationPath = 'reports/shadow-longterm/calibration-20261229-h15.json';
const crosscheckPath = 'reports/shadow-longterm/forward-crosscheck-20261228.json';
const series = 'RIFLGFCM03_N.B';
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
type Session = Awaited<ReturnType<typeof buildForwardSession>>;
type ReadPinned = (file: string, expected: string) => Buffer;

/** Extract the actual 3M columns before consulting the supplement or provenance date list. */
export function auditRawRateWindow(h15: string, treasury: string, supplement: string) {
  const start = '2026-12-14';
  const lines = h15.trim().split(/\r?\n/);
  const header = lines.findIndex(line => line.startsWith('"Time Period",'));
  assert(header >= 0, 'Missing H.15 series header');
  const columns = lines[header].split(',').map(cell => cell.replace(/^"|"$/g, ''));
  const col = columns.indexOf(series);
  assert(col > 0 && col === columns.lastIndexOf(series), 'Missing or duplicate H.15 3M column');
  const fed = new Map<string, number>();
  const missingDates: string[] = [];
  let previous = '';
  for (const line of lines.slice(header + 1)) {
    const cells = line.split(',');
    const date = cells[0];
    if (date < start) continue;
    assert(cells.length === columns.length && date > previous, 'Malformed or duplicate H.15 row');
    previous = date;
    if (cells[col] === 'ND') missingDates.push(date);
    else {
      assert(/^\d+\.\d{2}$/.test(cells[col]), 'Invalid H.15 3M value on ' + date);
      fed.set(date, Number(cells[col]));
    }
  }
  assert.deepEqual(missingDates, ['2026-12-25']);
  const { rows } = parseSupplementalRateCsv(treasury, 'treasury_curve');
  const curve = new Map(rows.filter(r => r.date >= start).map(r => [r.date, r.yieldPct]));
  const common = [...fed].map(([date, h15Pct]) => {
    const treasuryPct = curve.get(date);
    assert.equal(treasuryPct, h15Pct, 'Treasury 3 Mo disagrees with H.15 on ' + date);
    return { date, h15Pct, treasuryPct, absDiffPctPts: Math.abs(h15Pct - treasuryPct) };
  });
  assert(common.length === 9 && common[0].date === start && common.at(-1)?.date === cutoff, 'Wrong common window');
  const treasuryOnly = [...curve].filter(([date]) => !fed.has(date));
  assert.deepEqual(treasuryOnly, [[session, 4.50]], 'Unexpected Treasury-only observations');
  assert.deepEqual(parseFrozenH15Csv(supplement), common.map(({ date, h15Pct }) => ({ date, yieldPct: h15Pct })),
    'Supplement must contain exactly the nine common quotes');
  return { series, treasuryColumn: '3 Mo', common, missingDates, treasuryOnlyExcluded: Object.fromEntries(treasuryOnly) };
}

async function auditRates(repoRoot: string, read: ReadPinned) {
  // provenance.json commits to the downloaded CSV bytes. Pin the archive containers separately.
  const provenance = JSON.parse(read(ratesDir + 'provenance.json',
    'b2b70e81396c009132fbb29330f81c5d28034515e01c3933bc2ecbc047e278dc').toString());
  function unpack(name: string, compressedSha256: string) {
    const file = ratesDir + name + '.gz';
    const csv = gunzipSync(read(file, compressedSha256));
    const { url, fetchedAt, sha256: provenanceSha256 } = provenance[name];
    const decompressedSha256 = sha256(csv);
    assert.equal(decompressedSha256, provenanceSha256, 'Decompressed SHA-256 mismatch: ' + name);
    return {
      csv: csv.toString(),
      evidence: { file, url, fetchedAt, compressedSha256, decompressedSha256, provenanceSha256 },
    };
  }
  const fed = unpack('h15.csv', '4c9e293d9aee8540aad22d0fb1bab44e68139ac9329cf5d17bf76e57d6a6b4fa');
  const treasury = unpack('treasury.csv', '164962323703964c43e72e328873fd3237a31180b57771316659e8156e00a008');
  const raw = auditRawRateWindow(fed.csv, treasury.csv, read(supplementPath, provenance.supplementSha256).toString());
  assert.equal(provenance.series, series);
  assert.deepEqual(raw.common.map(r => r.date), provenance.matchedTreasuryDates);
  assert.equal(raw.common.at(-1)?.date, provenance.latestCommonDate);
  assert.deepEqual(provenance.treasuryOnlyExcluded, { [session]: raw.treasuryOnlyExcluded[session].toFixed(2) });

  const { rows, frozenH15, supplement } = await loadForwardH15Rates({
    repoRoot, supplementPath, supplementFormat: 'h15', expectedSupplementSha256: provenance.supplementSha256,
  });
  assert(supplement && supplement.addedCount === 5 && supplement.overlaps.length === 4 &&
    supplement.overlaps.every(o => o.absDiffPctPts === 0), 'Expected five new and four identical frozen quotes');
  assert.equal(rows.at(-1)?.date, cutoff, 'Treasury-only rate leaked into H.15');
  const h15ExpiryAudit = auditH15Expiry(rows, nyseSessions, '2026-12-23');
  const { checks, firstFailureDate, minAdditionalObsRequiredForFirstFailure, requiredWindowForFirstFailure } = h15ExpiryAudit;
  assert(checks.slice(0, 6).every(c => c.status === 'pass') && firstFailureDate === '2027-01-05' &&
    checks[6].lagDays === 12 && minAdditionalObsRequiredForFirstFailure === 2, 'Unexpected H.15 expiry');
  assert.deepEqual(requiredWindowForFirstFailure, { afterExclusive: cutoff, beforeExclusive: '2027-01-04' });
  const rate = laggedRates([cutoff, session], rows)[1];
  assert(rate && rate.asOf === '2026-12-22' && rate.yieldPct === 4.45 && rate.days === 4 && checks[1].lagDays === 2,
    'Unexpected calibrated Day-1 rate');
  return {
    rate, frozenH15, supplement: supplement as NonNullable<LoadedForwardRates['supplement']>, h15ExpiryAudit,
    rawRateAudit: { provenanceHashScope: 'decompressed CSV', archives: [fed.evidence, treasury.evidence], ...raw },
  };
}

interface Secondary {
  provider: string;
  previous: string;
  session: string;
  checkedAt: string;
  sources: Record<'SHY' | 'SPY', { url: string; sha256: string; bars: [QuoteBar, QuoteBar] }>;
}

function auditQuotes(preview: Session, read: ReadPinned, markHash: string) {
  const mark = JSON.parse(read(daily + 'mark.json', markHash).toString());
  const secondary: Secondary = JSON.parse(read(daily + 'secondary.json', mark.secondarySha256).toString());
  const symbols = ['SHY', 'SPY'] as const;
  assert(mark.previous === cutoff && mark.session === session && mark.observations === 1 &&
    mark.orders === 0 && mark.newFees === 0 && mark.interest === 0 && mark.trialsSpent === 0, 'Invalid passive mark');
  assert(secondary.previous === cutoff && secondary.session === session &&
    secondary.provider === 'S&P Global Market Intelligence' &&
    Date.parse(secondary.checkedAt) >= Date.parse(preview.entry.recordedAt), 'Unexpected secondary source or date');
  assert.deepEqual(Object.keys(secondary.sources).sort(), symbols);
  assert.equal(mark.parentSha256, preview.inputSha256[folder + 'forward-first.json']);
  for (const account of ['HG', 'H1'] as const) {
    const reference = preview.accounts[account].reference;
    assert.deepEqual(mark.results[account], { ...reference, cumulativePct: reference.returnPct });
  }

  // buildForwardSession has already decompressed, validated, and reconciled both Yahoo windows.
  const { quotes, spyBenchmark, verifiedHashes } = preview.quoteAudit;
  const primaryQuotes: Record<string, QuoteBar> = {};
  const secondaryQuotes: Record<string, QuoteBar> = {};
  const priorCloses = symbols.map(symbol => {
    const source = secondary.sources[symbol];
    assert.equal(source.bars.length, 2);
    const [prior, current] = source.bars;
    const windows = quotes.filter(q => q.symbol === symbol);
    assert.deepEqual(mark.yahooHashes[symbol], windows.map(q =>
      preview.inputSha256[folder + 'forward-quotes/' + symbol + '-' + q.window + '.json.gz']));
    for (const q of windows) {
      assert.deepEqual(q.bar, mark.quotes[symbol]);
      assert.equal(q.prevClose, mark.previousClose[symbol]);
    }
    primaryQuotes[symbol] = windows[0].bar;
    secondaryQuotes[symbol] = current;
    const yahoo = windows[0].prevClose;
    const frozen = symbol === 'SPY' ? spyBenchmark.frozenClose : preview.balanced.opening.positions.SHY.close;
    const confirmedCloseUsd = Number(yahoo.toFixed(2));
    assert.equal(confirmedCloseUsd, prior.close);
    assert.equal(confirmedCloseUsd, symbol === 'SPY' ? 740.23 : 81.13);
    assert.equal(yahoo === frozen, symbol === 'SHY');
    assert.equal(Number(windows[0].bar.close.toFixed(2)), current.close);
    return { date: cutoff, symbol, yahoo, secondary: prior.close, frozen, confirmedCloseUsd, matchesFrozen: yahoo === frozen };
  });
  const { check, details } = crossCheckDualSourceQuotes({
    symbols: [...symbols], primarySource: 'Yahoo', primaryQuotes, secondarySource: secondary.provider,
    secondaryQuotes, maxOhlcDiffPct: 0.1, maxVolumeDiffPct: 5, failOnVolumeMismatch: true, checkedAt: secondary.checkedAt,
  });
  assert(check.status === 'verified' && details.independentProvider && details.comparedSymbols === 2 &&
    !details.ohlcMismatches.length && !details.volumeMismatches.length, 'Dual-source verification failed');
  assert.deepEqual(check, mark.dualSourceCheck);
  assert.deepEqual(details, mark.details);
  return {
    verifiedYahooHashes: verifiedHashes, dualSourceCheck: check, details: details as DualSourceCrossCheckResult['details'],
    priorCloses, spyBenchmark,
    secondaryEvidence: 'Verified the archived secondary.json extract. Its page hashes identify the original HTML, which is not archived here.',
    sourcePages: symbols.map(symbol => {
      const { url, sha256: reportedSha256 } = secondary.sources[symbol];
      return { symbol, url, reportedSha256 };
    }),
  };
}

/** Change only the sweep overlay on the independently replayed closing inventory. */
function resweep(old: ForwardCashSweepAccrual, prior: AccountSnapshot, openingNav: number, rate: RateQuote) {
  const { accountId, baseCash } = old;
  const { cash, positions, receivables, pureNav } = prior;
  const ledger = new CashSweepLedger(DEFAULT_SWEEP_SPREAD_BPS);
  const { dailyAmount, cumulativeInterest } = ledger.step({ date: session, cashRate: rate }, baseCash);
  const accrual: ForwardCashSweepAccrual = {
    accountId, baseCash, asOfRateDate: rate.asOf, yieldPct: rate.yieldPct,
    spreadBps: ledger.spreadBps, days: rate.days, amount: dailyAmount, cumulativeInterest,
  };
  const snapshot: AccountSnapshot = {
    cash, positions, receivables, pureNav, sweepCumulativeInterest: cumulativeInterest, sweptNav: pureNav + cumulativeInterest,
  };
  const interestUsd = dailyAmount - old.amount;
  const sweptNavUsd = snapshot.sweptNav - prior.sweptNav;
  assert(Math.abs(interestUsd - baseCash * 6 / 10000 * 4 / 365) < 1e-10 &&
    Math.abs(sweptNavUsd - interestUsd) < 1e-8, 'Unexplained sweep change for ' + accountId);
  return {
    openingNav, preCalibration: { accrual: old, sweptNav: prior.sweptNav }, calibrated: { accrual, snapshot },
    delta: { interestUsd, sweptNavUsd, sweptNavBps: sweptNavUsd / openingNav * 10000 },
  };
}

function recalibrate(preview: Session, rate: RateQuote) {
  const { accounts, balanced: b } = preview;
  const account = (a: typeof accounts.HG) => resweep(a.accrual, a.snapshot, a.openingNav, rate);
  const HG = account(accounts.HG);
  const H1 = account(accounts.H1);
  const openingNav = b.opening.pureNav;
  const variant = (v: typeof b.anchor_literal_close_entry.passive) => ({
    entryPrice: v.entryPrice, feeBps: v.feeBps, feeUsd: v.feeUsd, ...resweep(v.accrual, v, openingNav, rate),
  });
  const passive = variant(b.anchor_literal_close_entry.passive);
  const feeSensitivity = variant(b.anchor_literal_close_entry.feeSensitivity);
  const trackA = variant(b.track_a_balanced_tr_anchor);
  const spy = trackA.calibrated.snapshot.positions['SPY.US'];
  function trackNav(h1End: number) {
    return buildBalancedPortfolioCurve(
      [{ date: cutoff, equity: trackA.entryPrice }, { date: session, equity: spy.close }],
      [{ date: cutoff, equity: H1.openingNav }, { date: session, equity: h1End }],
      { initialCapital: H1.openingNav },
    ).curve[1].equity;
  }
  const curve = { pureNav: trackNav(H1.calibrated.snapshot.pureNav), sweptNav: trackNav(H1.calibrated.snapshot.sweptNav) };
  const track = trackA.calibrated;
  assert(Math.abs(curve.pureNav - track.snapshot.pureNav) < 1e-8 && Math.abs(curve.sweptNav - track.snapshot.sweptNav) < 1e-8 &&
    Math.abs(track.accrual.amount - b.h1Weight * H1.calibrated.accrual.amount) < 1e-10, 'Track A attribution mismatch');
  function difference(a: typeof passive) {
    const spyMoveAvoidedUsd = spy.quantity * (trackA.entryPrice - spy.close);
    const interestUsd = a.calibrated.accrual.amount - track.accrual.amount;
    const pureUsd = a.calibrated.snapshot.pureNav - track.snapshot.pureNav;
    const sweptUsd = a.calibrated.snapshot.sweptNav - track.snapshot.sweptNav;
    assert(Math.abs(sweptUsd - (spyMoveAvoidedUsd + interestUsd - a.feeUsd)) < 1e-8, 'Unexplained A minus B');
    return {
      spyMoveAvoidedUsd, interestUsd, feeUsd: a.feeUsd, pureUsd, pureBps: pureUsd / openingNav * 10000,
      sweptUsd, sweptBps: sweptUsd / openingNav * 10000,
    };
  }
  const balanced = {
    accountId: b.accountId, spyBudget: b.spyBudget, spyWeight: b.spyWeight, h1Weight: b.h1Weight,
    conventionA: { passive, feeSensitivity }, conventionB: { ...trackA, curve },
    preCalibrationAMinusB: b.aMinusB,
    aMinusB: { denominatorUsd: openingNav, passive: difference(passive), feeSensitivity: difference(feeSensitivity) },
  };
  return { accounts: { HG, H1 }, balanced };
}

export async function buildForwardCalibration(repoRoot = process.cwd()) {
  const inputSha256: Record<string, string> = {};
  const read: ReadPinned = (file, expected) => {
    const bytes = readFileSync(path.join(repoRoot, file));
    const hash = sha256(bytes);
    assert.equal(hash, expected, 'SHA-256 mismatch: ' + file);
    inputSha256[file] = hash;
    return bytes;
  };
  const cross = JSON.parse(read(crosscheckPath,
    '65c2bcc20a5bbc26cd395022cebd8c7f66d7e5c64a2defa9bce2d0171b37e4d0').toString());
  read(ledgerPath, cross.inputSha256[ledgerPath]);
  const before = inputSha256[ledgerPath];
  const original = read(sessionPath, cross.inputSha256[sessionPath]);
  const external = JSON.parse(read(calibrationPath, cross.inputSha256[calibrationPath]).toString());
  const { rate, ...rates } = await auditRates(repoRoot, read);
  // Replay the entire old report, including its anchor hashes, pure marks, fee scenarios and stale sweep.
  const preview = await buildForwardSession(repoRoot);
  assert(original.equals(Buffer.from(JSON.stringify(preview, null, 2) + '\n')), 'Day-1 preview replay mismatch');
  Object.assign(inputSha256, preview.inputSha256);
  const quoteAudit = auditQuotes(preview, read, cross.inputSha256[daily + 'mark.json']);
  const { frozenH15, supplement, h15ExpiryAudit } = rates;
  const readiness = auditForwardLedgerReadiness({ repoRoot, ledgerPath, latestAvailableMarketDate: session, verifyAnchorRunHashes: true });
  assert.deepEqual(readiness, external.forwardLedgerReadiness);
  assert.deepEqual(frozenH15, external.frozenH15);
  assert.deepEqual(supplement, external.supplement);
  const decemberChecks = h15ExpiryAudit.checks.filter(c => c.date < '2027-01-01');
  assert.deepEqual({
    ...h15ExpiryAudit, checks: decemberChecks, firstFailureDate: null,
    minAdditionalObsRequiredForFirstFailure: 0, requiredWindowForFirstFailure: null,
  }, external.h15ExpiryAudit);
  assert.deepEqual(supplement, cross.rateSupplement);
  assert.deepEqual(h15ExpiryAudit.checks[2], cross.lag);
  assert.deepEqual(quoteAudit.dualSourceCheck, cross.dualSourceCheck);
  assert.deepEqual(quoteAudit.details, cross.details);
  assert.deepEqual(preview.dryRun, cross.dryRun);
  assert(cross.session === session && cross.unchangedLedger && external.exitReason === 'ok');

  const old = preview.cashSweep.expiry.checks[0];
  const current = h15ExpiryAudit.checks[1];
  assert(old.quoteAsOf === '2026-12-16' && old.yieldPct === 4.39 && old.lagDays === 8 && old.intervalDays === 4);
  const spreadBps = DEFAULT_SWEEP_SPREAD_BPS;
  // Both annual rates are quoted in whole bp. Retain full CashSweepLedger precision for dollar amounts.
  const yieldDeltaBps = Math.round(rate.yieldPct * 100) - Math.round(old.yieldPct * 100);
  const cashSweep = {
    spreadBps, priorAccrued: 0, formula: preview.cashSweep.formula, deltaBasis: 'Calibrated minus pre-calibration, bp of opening NAV',
    preCalibration: { ...old, netYieldPct: preview.cashSweep.netYieldPct },
    calibrated: { ...current, netYieldPct: (Math.round(rate.yieldPct * 100) - spreadBps) / 100 }, yieldDeltaBps,
  };
  const { accounts, balanced } = recalibrate(preview, rate);
  const { HG, H1 } = accounts;
  const seed = balanced.conventionA.passive.calibrated;
  const entry: ForwardDailyEntry = {
    ...preview.entry, recordedAt: quoteAudit.dualSourceCheck.checkedAt!, dualSourceCheck: quoteAudit.dualSourceCheck,
    cashSweepAccruals: [HG.calibrated.accrual, H1.calibrated.accrual, seed.accrual],
    snapshots: { HG: HG.calibrated.snapshot, H1: H1.calibrated.snapshot, 'balanced-20spy-80h1': seed.snapshot },
    anomalies: [
      'P1 user sign-off pending on balanced-20spy-80h1 opening convention A (first close, passive 0 bp preview, 5 bp sensitivity) vs B (Track A anchor).',
      'P1 user sign-off pending on the SPY 2026-12-24 revision from frozen 740.21 to 740.23 confirmed by both vendors.',
      'P1 user approval required before any production ledger append. This entry is a shadow preview only.',
    ],
  };
  const dryRun = syncForwardLedgerEntry({ repoRoot, ledgerPath, entry, dryRun: true, verifyAnchorRunHashes: true });
  assert(dryRun.action === 'would_append' && dryRun.dryRun && !dryRun.mutated && dryRun.entryCount === 1);
  const after = sha256(readFileSync(path.join(repoRoot, ledgerPath)));
  assert.equal(after, before, 'Production ledger changed during calibration');
  return {
    schemaVersion: 1, mode: 'shadow_forward_calibration', session, anchorCutoff: cutoff,
    trialsSpent: 0, cronEnabled: false, liveOrdersEnabled: false, inputSha256,
    ...rates, quoteAudit, cashSweep, accounts, balanced, entry, dryRun,
    ledgerAudit: { path: ledgerPath, beforeSha256: before, afterSha256: after, unchanged: before === after, readiness },
    externalChecks: {
      calibrationPath, matchedDecemberChecks: decemberChecks.length,
      crosscheckPath, exactQuoteMatch: true, originalSessionReplayByteMatch: true,
      note: 'forward-crosscheck-20261228.json reused the stale 4.39% preview for ledger validation. This replay recalculates all Day-1 sweep credits at 4.45%.',
    },
  };
}
