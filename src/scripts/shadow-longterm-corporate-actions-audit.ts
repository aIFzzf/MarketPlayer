/** Fixed, offline Track 1 data audit. Only the new evidence JSON may be created. */
import { createHash } from 'crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'fs';
import path from 'path';
import { gunzipSync } from 'zlib';
import type { BacktestRunRecord } from '../services/quant/backtest-registry';
import { buildBalancedPortfolioCurve, type TrackAReport } from '../services/quant/balanced-portfolio';
import { loadH15RatesForDates } from '../services/quant/cash-sweep';
import { RATE_FILE, RATE_HASH } from '../services/quant/momentum-cash';
import { INCOME_FILE, INCOME_HASH } from '../services/quant/momentum-income';
import { assertFrozenBaselineNoSwitch } from '../services/quant/momentum-replacement';
import {
  auditDividendLedger, detectCorporateActionGap, eventExposure, eventKey, GAP_RULES, indexDividends,
  measureIncomeScenario, metricChange, reconcileLegacyJson, unconfirmed, type ActionBar, type DividendSource,
} from '../services/quant/shadow-longterm-corporate-actions';

const TRACK = 'reports/long-term-track-a/';
const ROUND = TRACK + 'audit-round-1/';
const LEGACY_LOG = 'reports/dual-loop/runs/track-a-longterm-20261228/rounds/round-01/events.jsonl';
const RECON = TRACK + 'reconciliation-20261228';
const HTV = 'reports/weekly-momentum/m03h-20261227-235718/';
const PIT = 'data/m03g-pit/';
const BUILT = PIT + 'h/built/';
const OUTPUT = 'reports/shadow-longterm/corporate-actions-audit-20261228.json';
const FULL = '2007–2026';
const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

// All of the pinned CSVs are single-line records. Evidence tuples and issuer notes contain commas.
function csv(text: string, header: string) {
  const [first, ...lines] = text.trim().split(/\r?\n/);
  check(first === header, 'Unexpected header ' + first);
  return lines.map((line, i) => {
    const fields = (line + ',').match(/(?:"(?:[^"]|"")*"|[^",]*),/g) ?? [];
    check(fields.join('') === line + ',' && fields.length === first.split(',').length, 'Invalid CSV row ' + (i + 2));
    return fields.map(f => f.slice(0, -1).replace(/^"|"$/g, '').replace(/""/g, '"'));
  });
}

function evidenceReader() {
  const hashes: Record<string, string> = {};
  function read(file: string, expected?: string) {
    check(!path.isAbsolute(file) && !file.split('/').includes('..'), 'Invalid evidence path');
    const bytes = readFileSync(file), hash = sha(bytes);
    check((!expected || hash === expected) && (!hashes[file] || hashes[file] === hash), 'Fingerprint mismatch ' + file);
    hashes[file] = hash;
    return bytes;
  }
  return { hashes, read, text: (file: string, expected?: string) => read(file, expected).toString('utf8') };
}
type Evidence = ReturnType<typeof evidenceReader>;
type IncomeRow = [string, string, string, number, string];
interface BuiltInputs { income: IncomeRow[]; panels: Record<string, string>; source: string; cal: string[] }
interface Manifest { calendar: string[]; stocks: { id: string; sha: string }[]; sha: { events: string } }

function dividendTable(e: Evidence, built: BuiltInputs) {
  const income = csv(e.text(HTV + 'income.csv'), 'ex,symbol,pay,amount,source');
  const unresolved = csv(e.text(HTV + 'unconfirmed.csv'), 'symbol,ex,cash,evidence');
  for (const file of ['income.csv', 'unconfirmed.csv']) e.read(BUILT + file, e.hashes[HTV + file]);
  const issues = new Map(unresolved.map(([s, ex, cash, evidence], i) =>
    [eventKey(s, ex), { amount: Number(cash), evidence: evidence === '[]' ? [] : evidence, evidenceRow: i + 2 }]));
  check(issues.size === unresolved.length && income.length === built.income.length, 'Dividend table size mismatch');
  const sources: DividendSource[] = income.map(([ex, symbol, payable, amount, source], i) => {
    const perShare = Number(amount), issue = issues.get(eventKey(symbol, ex));
    check(JSON.stringify(built.income[i]) === JSON.stringify([ex, symbol, payable, perShare, source]), 'M03H input drift');
    check(!!issue === ['estimate45', 'estimatedEx'].includes(source) && (!issue || issue.amount === perShare),
      'Unconfirmed dividend mismatch ' + symbol + ex);
    if (source === 'estimate45') check(Date.parse(payable) - Date.parse(ex) === 45 * 86400000, 'Invalid estimated date');
    issues.delete(eventKey(symbol, ex));
    return { ex, symbol, payable, perShare, source, sourceRow: i + 2,
      evidence: issue?.evidence, evidenceRow: issue?.evidenceRow };
  });
  check(!issues.size, 'Unmatched evidence rows');
  const verified: { events: [string, string, string, number][] } = JSON.parse(e.text('public/data/' + INCOME_FILE, INCOME_HASH));
  for (const [ex, symbol, payable, perShare] of verified.events) {
    sources.push({ symbol, ex, payable, perShare, source: 'verified' });
  }
  return { table: indexDividends(sources), counts: { verified: verified.events.length, m03h: income.length,
    estimate45: sources.filter(d => d.source === 'estimate45').length, estimatedEx: sources.filter(d => d.source === 'estimatedEx').length,
    unconfirmed: unresolved.length } };
}

function reconcile(e: Evidence, unsweptEnd: number) {
  const entries = e.text(ROUND + 'inputs.sha256').trim().split(/\r?\n/).map(line => {
    const match = /^([0-9a-f]{64})  (.+)$/.exec(line);
    check(match, 'Malformed Round 1 hash');
    const [, legacy, file] = match;
    e.read(file);
    return { file, legacy, current: e.hashes[file], matches: legacy === e.hashes[file] };
  });
  const legacy = (file: string) => {
    const row = entries.find(r => r.file === file);
    check(row, 'Missing Round 1 entry ' + file);
    return row;
  };
  const csvHash = legacy(RECON + '.csv');
  check(csvHash.matches && entries.every(r => r.matches || !r.file.startsWith('reports/') || r.file === RECON + '.json'),
    'Round 1 frozen evidence drift');
  const current = e.text(RECON + '.json');
  check(sha(current) === '6401969b4f566c887550ff66802ca0c5607970e1944c988b8eefe5b389e65c87' &&
    legacy(RECON + '.json').legacy === 'dc7b508407adfa77025457d3997663e16b91cde8fad6642322c7a8ecf180b8e5',
    'Unexpected Track A vintage');
  const { report }: { report: TrackAReport } = JSON.parse(current);
  const columns = ['cagrPct', 'maxDrawdownPct', 'annualVolPct', 'excessSharpe', 'zeroSharpe', 'totalReturnPct'] as const;
  const rows = csv(e.text(RECON + '.csv'), 'window,strategy,' + columns.join(','));
  const seen = new Set<string>();
  for (const [window, strategy, ...values] of rows) {
    const metrics = report.strategies[strategy][window];
    check(columns.every((c, i) => metrics[c].toFixed(4) === values[i]), 'Track A CSV mismatch');
    seen.add(window + '/' + strategy);
  }
  check(seen.size === rows.length && rows.length === report.windows.length * Object.keys(report.strategies).length,
    'Incomplete Track A CSV');
  const outputs: string[] = e.text(LEGACY_LOG).trim().split('\n').map(line => JSON.parse(line).item?.aggregated_output ?? '');
  const timestampLine = outputs.findIndex(s => /"generatedAt": ".*?Z"/.test(s) && s.includes('reconciliationTargets'));
  const oldTime = outputs[timestampLine]?.match(/"generatedAt": "([^"]+Z)"/)?.[1];
  const formulaLine = outputs.findIndex(s => s.includes('h1Ov.totalInterest * BALANCED_TEMPLATE.h1Weight'));
  const log = e.text(ROUND + 'compare.log');
  const totals = log.split('\n').find(s => s.startsWith('20% SPY + 80% H1 stored sensitivity totals'));
  check(oldTime && totals && formulaLine >= 0, 'Incomplete historical evidence');
  const oldInterest = new Map([...totals.matchAll(/\((\d+), ([\d.]+)\)/g)].map(m => [Number(m[1]), Number(m[2])]));
  const proof = reconcileLegacyJson(current, legacy(RECON + '.json').legacy, oldTime, oldInterest, unsweptEnd);
  return { report, audit: { json: proof, csv: { ...csvHash, verifiedNumericFields: rows.length * columns.length },
    evidence: { legacyLog: LEGACY_LOG, formulaLine: formulaLine + 1, generatedAtLine: timestampLine + 1,
      totals: ROUND + 'compare.log', fix: 'docs/long-term-track-a-20261228.md#L113' },
    manifest: ROUND + 'inputs.sha256', matches: entries.filter(r => r.matches).length, entries } };
}

type Gap = NonNullable<ReturnType<typeof detectCorporateActionGap>>;
function scanPanel(e: Evidence, dir: string, calendar: string[], files: Record<string, string>,
  dividends: ReadonlyMap<string, DividendSource>) {
  const names = Object.keys(files).sort();
  check(JSON.stringify(names.map(s => s + '.gz').sort()) === JSON.stringify(readdirSync(dir).filter(f => f.endsWith('.gz')).sort()),
    'Panel inventory mismatch ' + dir);
  check(calendar.every((d, i) => !i || d > calendar[i - 1]), 'Calendar order');
  let bars = 0, pairs = 0, segments = 0, lotChanges = 0, confirmed = 0, estimates = 0, unverifiedPanelCash = 0;
  const alerts: Gap[] = [], emptyFiles: string[] = [];
  const byYear: Record<string, { critical: number; warning: number }> = {};
  for (const symbol of names) {
    check(/^[A-Z0-9.-]+$/.test(symbol), 'Invalid panel symbol');
    const parts: number[][][] = JSON.parse(gunzipSync(e.read(dir + symbol + '.gz', files[symbol])).toString());
    if (!parts.length) emptyFiles.push(symbol);
    let lastIndex = -1;
    for (const part of parts) {
      segments++;
      let prior: ActionBar | undefined;
      for (const [k, open, high, low, close, volume, lotFactor, panelCash] of part) {
        check(calendar[k] && k > lastIndex && (!prior || k === lastIndex + 1), 'Nonadjacent or duplicate quote ' + symbol);
        lastIndex = k;
        const bar = { symbol, date: calendar[k], open, high, low, close, volume, lotFactor, panelCash };
        bars++;
        if (prior) {
          pairs++;
          if (prior.lotFactor !== lotFactor) lotChanges++;
          const dividend = dividends.get(eventKey(symbol, bar.date));
          if (dividend) {
            if (unconfirmed(dividend)) estimates++;
            else confirmed++;
          } else if (panelCash > 0) unverifiedPanelCash++;
          // The M03G/M03H panel already incorporates each factor into OHLC. It is not a raw split.
          const gap = detectCorporateActionGap(prior, bar, dividend);
          if (gap) {
            alerts.push(gap);
            const counts = byYear[bar.date.slice(0, 4)] ??= { critical: 0, warning: 0 };
            if (gap.severity === 'critical_spinoff_suspect') counts.critical++;
            else counts.warning++;
          }
        }
        prior = bar;
      }
    }
  }
  const critical = alerts.filter(a => a.severity === 'critical_spinoff_suspect').length;
  const summary = { dir, calendarStart: calendar[0], calendarEnd: calendar.at(-1), filesVerified: names.length,
    symbolsWithBars: names.length - emptyFiles.length, emptyFiles, bars, segments, adjacentPairs: pairs, lotChanges,
    confirmedSourceMatches: confirmed, unconfirmedSourceMatches: estimates, panelCashWithoutSourceMatch: unverifiedPanelCash,
    alerts: alerts.length, critical_spinoff_suspect: critical, warning_corporate_action_gap: alerts.length - critical,
    flaggedSymbols: new Set(alerts.map(g => g.symbol)).size, byYear,
    alertsSha256: sha(JSON.stringify(alerts)), digestOrder: 'JSON.stringify in sorted symbol, then chronological session order',
    largestDrops: [...alerts].sort((a, b) => Math.min(a.residualOpenPct, a.residualClosePct) -
      Math.min(b.residualOpenPct, b.residualClosePct)).slice(0, 10) };
  return { summary, alerts };
}

function eventEvidence(e: Evidence, manifest: Manifest, alerts: Gap[], hg: BacktestRunRecord, h1: BacktestRunRecord) {
  const notes = e.text(PIT + 'sp500_changes.csv', manifest.sha.events).split(/\r?\n/);
  function note(prefix: string) {
    const i = notes.findIndex(line => line.startsWith(prefix));
    check(i >= 0, 'Missing issuer context ' + prefix);
    return { file: PIT + 'sp500_changes.csv', line: i + 1, raw: notes[i] };
  }
  function hit(symbol: string, date: string) {
    const gap = alerts.find(g => g.symbol === symbol && g.date === date);
    check(gap, 'Missing panel alert ' + symbol + date);
    return gap;
  }
  function exposure(symbol: string, date: string) {
    return { HG: eventExposure(hg, symbol, date), H1: eventExposure(h1, symbol, date) };
  }
  function regression(symbol: string, child: string, date: string, expected: number, severity: Gap['severity']) {
    const gap = hit(symbol, date);
    const parentExposure = exposure(symbol, date), childExposure = exposure(child, date);
    const zeroExposure = [...Object.values(parentExposure), ...Object.values(childExposure)].every(row =>
      row.priorCloseShares === 0 && row.sameDayTrades === 0 && row.allPeriodTrades === 0 && row.incomeRows === 0);
    check(+gap.closeToClosePct.toFixed(2) === expected && gap.severity === severity && zeroExposure,
      'Regression or frozen exposure mismatch ' + symbol);
    return { symbol, child, expectedCloseToClosePct: expected, gap, parentExposure, childExposure, zeroExposure };
  }
  function yahoo(symbol: string, kind: 'splits' | 'dividends', day: string) {
    const file = PIT + 'yahoo/' + symbol + '.gz';
    const raw = JSON.parse(gunzipSync(e.read(file)).toString());
    const events: { date: number; amount?: number; splitRatio?: string }[] = Object.values(raw.chart.result[0].events[kind]);
    const event = events.find(r => new Date(r.date * 1000).toISOString().slice(0, 10) === day);
    check(event, 'Missing archived event ' + symbol);
    return { file, event };
  }
  function wiki(symbol: string, day: string) {
    const file = PIT + 'wiki/' + symbol + '.gz';
    const row = gunzipSync(e.read(file)).toString().split(/\r?\n/).find(line => line.startsWith(day + ','));
    check(row, 'Missing wiki quote ' + symbol);
    return { file, row, distribution: Number(row.split(',')[6]), split: Number(row.split(',')[7]) };
  }
  return {
    regressions: [
      { ...regression('DF', 'WWAV', '2013-05-24', -50.51, 'critical_spinoff_suspect'),
        context: note('2013-05-24,remove,DF,'), wiki: wiki('DF', '2013-05-24') },
      { ...regression('CAG', 'LW', '2016-11-10', -7.87, 'warning_corporate_action_gap'),
        yahoo: yahoo('CAG', 'splits', '2016-11-10'), wiki: wiki('CAG', '2016-11-10'),
        context: 'LW is the supplied fixture label. Local Yahoo records 1285:1000, wiki records 1. The panel already scales the prior close. The residual decline is a review flag, not proof of a missing adjustment.' },
    ],
    uncertainDistributions: [
      { gap: hit('MO', '2007-04-02'), exposure: exposure('MO', '2007-04-02'), context: note('2007-04-02,add,KFT,'),
        yahoo: yahoo('MO', 'dividends', '2007-04-02'), wiki: wiki('MO', '2007-04-02'),
        interpretation: 'Kraft spin-off. The ledger uses 21.909 from the Yahoo series. The wiki amount differs. Neither establishes a cash payment on the imputed date.' },
      { gap: hit('TYC', '2012-10-01'), exposure: exposure('TYC', '2012-10-01'),
        context: [note('2012-10-01,add,ADT,'), note('2012-10-01,add,PNR,')], wiki: wiki('TYC', '2012-10-01'),
        interpretation: 'Tyco separated ADT and flow control, which combined with Pentair. The wiki amount of 28.68 does not verify cash settlement or the estimated payable date.' },
    ],
  };
}

export async function buildCorporateActionAudit() {
  const e = evidenceReader();
  const built: BuiltInputs = JSON.parse(e.text(BUILT + 'inputs.json'));
  const manifest: Manifest = JSON.parse(e.text(PIT + 'manifest.json', built.source));
  const { table, counts } = dividendTable(e, built);
  const estimates = csv(e.text(HTV + 'estimated.csv'), '记录,版本,股票,除息,到账,金额');
  function loadRun(label: 'HG' | 'H1', id: string) {
    const file = 'reports/backtests/weekly-momentum-htv/' + id + '.json';
    const run: BacktestRunRecord = JSON.parse(e.text(file));
    const pit = run.params?.pit as { fingerprint: string; estimatedCount: number; estimatedUSD: number };
    check(run.runId === id && run.initialCapital === 100000 && run.params?.payoutPct === 100 &&
      pit.fingerprint === e.hashes[BUILT + 'inputs.json'], 'Frozen run mismatch ' + label);
    assertFrozenBaselineNoSwitch(run.params, label);
    const review = auditDividendLedger(run, table);
    const rows = estimates.filter(r => r[0] === id);
    check(rows.length === review.hits.length && pit.estimatedCount === rows.length &&
      pit.estimatedUSD === review.unconfirmed.net, 'HTV estimate totals differ ' + label);
    const hits = review.hits.map(d => {
      const matches = rows.filter(r => r[2] === d.symbol && r[3] === d.ex && r[4] === d.payable && Number(r[5]) === d.net);
      check(matches.length === 1, 'Estimated ledger row differs ' + d.symbol + d.ex);
      return { ...d, estimatedRow: estimates.indexOf(matches[0]) + 2 };
    });
    return { run, audit: { file, id, ...review, hits } };
  }
  const hg = loadRun('HG', '20261227-235719'), h1 = loadRun('H1', '20261227-235831');
  const spy = csv(e.text(HTV + 'benchmark-daily.csv'),
    'date,SPY · 含息指数,SPY · 整股扣费,60% SPY / 40% IEF · 含息指数,60% SPY / 40% IEF · 整股扣费')
    .map(([date, tr]) => ({ date, equity: Number(tr) }));
  check(spy.length === 5027 && spy[0].date === '2007-01-03' && spy.at(-1)?.date === '2026-12-24', 'Calendar drift');
  e.read('public/data/' + RATE_FILE, RATE_HASH);
  const rates = await loadH15RatesForDates(spy.map(p => p.date));
  const noSweep = buildBalancedPortfolioCurve(spy, h1.run.equityCurve);
  const { audit: reconciliation, report } = reconcile(e, noSweep.curve.at(-1)!.equity);
  const baseline = measureIncomeScenario(hg.run, h1.run, spy, rates, new Set(), new Set());
  const strategyNames = {
    HG: 'HG (0% cash)', H1: 'H1 (0% cash)', HGsweep: 'HG + sweep (Rf-35bp)', H1sweep: 'H1 + sweep (Rf-35bp)',
    balanced: '20% SPY + 80% H1 + sweep (month-end)',
  };
  const sleeves = Object.keys(strategyNames) as (keyof typeof strategyNames)[];
  for (const sleeve of sleeves) {
    check(JSON.stringify(baseline.metrics[sleeve]) === JSON.stringify(report.strategies[strategyNames[sleeve]][FULL]),
      'Track A baseline mismatch ' + sleeve);
  }
  type Hit = typeof hg.audit.hits[number];
  const isMO = (d: Hit) => d.symbol === 'MO.US' && d.ex === '2007-04-02';
  const isTYC = (d: Hit) => d.symbol === 'TYC.US' && d.ex === '2012-10-01';
  function scenario(select: (d: Hit) => boolean) {
    const remove = (hits: Hit[]) => new Set(hits.filter(select).map(d => eventKey(d.symbol, d.ex)));
    const g = remove(hg.audit.hits), one = remove(h1.audit.hits);
    const result = measureIncomeScenario(hg.run, h1.run, spy, rates, g, one);
    return { removed: { HG: [...g], H1: [...one] }, ...result,
      delta: Object.fromEntries(sleeves.map(s => [s, metricChange(result.metrics[s], baseline.metrics[s])])) };
  }
  const scenarios = { allUnconfirmed: scenario(() => true), emptyEvidenceOnly: scenario(d => d.emptyEvidence),
    moAndTycOnly: scenario(d => isMO(d) || isTYC(d)), moOnly: scenario(isMO), tycOnly: scenario(isTYC) };
  const primary = scanPanel(e, PIT + 'panel/', manifest.calendar,
    Object.fromEntries(manifest.stocks.map(s => [s.id, s.sha])), table);
  const supplement = scanPanel(e, BUILT, built.cal, built.panels, table);
  const events = eventEvidence(e, manifest, primary.alerts, hg.run, h1.run);
  return {
    schemaVersion: 1, asOf: '2026-12-28', mode: 'offline_fixed_fill_audit', trialsSpent: 0, forwardLedgerWritten: false,
    inputsSha256: e.hashes,
    dividends: { counts, source: HTV + 'income.csv', evidence: HTV + 'unconfirmed.csv', estimated: HTV + 'estimated.csv',
      notes: 'CSV rows are 1-based including headers. Ledger indices are 0-based. Net percentages use all incomeLedger net, including funds. Empty evidence refers to the payable-date matching feeds.',
      HG: hg.audit, H1: h1.audit },
    sensitivity: {
      window: FULL, strategyNames, fullBaselineMatchesTrackA: true, baseline, scenarios,
      accounting: [
        'USD. Fixed fills, share quantities, prices, costs and signals. No repricing of child shares. Exclusion is a stress, not an assertion that a distribution was worthless.',
        'Subtract net once from ex-date close NAV, including receivables. Exclude the payment from idle cash on the first session on or after payable. No second NAV debit.',
        'Track A reconstructs approximate settlement cash from trades and paid income. Negative pre-floor balances are disclosed, earn zero and incur no financing charge. This is not a self-financing execution replay.',
        'Sweep compounds on prior-close nonnegative idle cash plus accrued interest at max(0, Rf - 35 bp). Balanced starts at USD 100000, rebalances 20% SPY TR / 80% swept H1 at month end, zero rebalance fee.',
        'CAGR uses actual days / 365.25. MaxDD is positive peak-to-close loss. Excess Sharpe uses daily returns less lagged H.15 3M yield times actual days / 365, sample SD and sqrt(252).',
        'Deltas are scenario minus baseline from unrounded metrics. 1 percentage point = 100 bp. Sharpe is dimensionless.',
      ],
    },
    reconciliation,
    panel: { rulesPctExceptVolume: GAP_RULES,
      method: 'Each nonempty contiguous segment separately. OHLC is already split-adjusted. A confirmed per-share amount offsets only its own value. Vendor-only, conflicting (>0.00056 per share) and imputed cash cannot explain a gap.',
      screen: 'Critical at 30% residual loss to open or close. Warn at 15% to either, or 7% to close with either a persistent gap (open down at least 7%, high down at least 3%) or a lot-factor change and at least 2x prior volume. Review candidates include ordinary market losses.',
      scope: 'Complete M03G PIT and M03H built archives, including warmup and pre/post membership bars. The two archives overlap and must not be summed. Their calendars end before the HTV extension.',
      primary: primary.summary, supplement: supplement.summary, ...events },
  };
}

async function main() {
  const audit = await buildCorporateActionAudit();
  const json = JSON.stringify(audit, (_, value) => {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('Nonfinite evidence');
    return value;
  }, 2) + '\n';
  const dir = path.resolve(path.dirname(OUTPUT));
  check(realpathSync(dir) === dir, 'Unexpected report directory');
  const existing = lstatSync(OUTPUT, { throwIfNoEntry: false });
  if (!existing) writeFileSync(OUTPUT, json, { flag: 'wx' });
  else check(existing.isFile(), 'Unexpected output type');
  check(readFileSync(OUTPUT, 'utf8') === json, 'Conflicting report. Existing evidence was left intact.');
  console.log(JSON.stringify({ file: OUTPUT, sha256: sha(json), trialsSpent: audit.trialsSpent,
    HG: audit.dividends.HG.unconfirmed, H1: audit.dividends.H1.unconfirmed,
    allUnconfirmed: audit.sensitivity.scenarios.allUnconfirmed.delta, moAndTycOnly: audit.sensitivity.scenarios.moAndTycOnly.delta,
    legacyReproduced: audit.reconciliation.json.reconstructedSha256, files: audit.panel.primary.filesVerified,
    pairs: audit.panel.primary.adjacentPairs, alerts: audit.panel.primary.alerts,
    regressions: audit.panel.regressions.map(r => [r.symbol, r.gap.closeToClosePct, r.gap.severity, r.zeroExposure]) }, null, 2));
}

if (require.main === module) main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
