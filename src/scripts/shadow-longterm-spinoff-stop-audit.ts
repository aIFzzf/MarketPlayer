/** Offline, fixed-case audit. The only publishable output is the dated evidence file. */
import { createHash, randomUUID } from 'crypto';
import { closeSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'fs';
import path from 'path';
import { gunzipSync } from 'zlib';
import type { BacktestRunRecord } from '../services/quant/backtest-registry';
import type { TrackAReport } from '../services/quant/balanced-portfolio';
import { loadH15RatesForDates } from '../services/quant/cash-sweep';
import { RATE_FILE, RATE_HASH } from '../services/quant/momentum-cash';
import { assertFrozenBaselineNoSwitch } from '../services/quant/momentum-replacement';
import { measureIncomeScenario, type DividendSource } from '../services/quant/shadow-longterm-corporate-actions';
import { auditSpinOffStop, DIAGNOSTIC } from '../services/quant/shadow-longterm-spinoff-stop-audit';

const PIT = 'data/m03g-pit/';
const BUILT = PIT + 'h/built/';
const HTV = 'reports/weekly-momentum/m03h-20261227-235718/';
const PRIOR = 'reports/shadow-longterm/corporate-actions-audit-20261228.json';
const OUTPUT = 'reports/shadow-longterm/spinoff-stop-audit-20261228.json';
const sha = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

function evidence() {
  const hashes: Record<string, string> = {};
  const bytes = readFileSync(PRIOR);
  hashes[PRIOR] = sha(bytes);
  check(hashes[PRIOR] === '7565a3e44ebc7fe1f8638172fcf13c2f236c812485647feb1da89d21bd22bff3', 'Prior audit drift');
  const prior: { inputsSha256: Record<string, string>; sensitivity: { strategyNames: Record<string, string> } } =
    JSON.parse(bytes.toString());
  function read(file: string) {
    const raw = readFileSync(file);
    hashes[file] = sha(raw);
    check(hashes[file] === prior.inputsSha256[file], 'Frozen evidence drift ' + file);
    return raw;
  }
  const text = (file: string) => read(file).toString();
  const gzip = (file: string) => gunzipSync(read(file)).toString();
  // Record the exact local implementations used for the formula and the overlays.
  for (const name of ['weekly-momentum-replay', 'paper-trader', 'momentum-income', 'momentum-cash', 'cash-sweep',
    'balanced-portfolio', 'backtest-metrics', 'momentum-replacement', 'shadow-longterm-corporate-actions']) {
    const file = 'src/services/quant/' + name + '.ts';
    if (prior.inputsSha256[file]) read(file);
    else hashes[file] = sha(readFileSync(file));
  }
  return { hashes, text, gzip, strategyNames: prior.sensitivity.strategyNames };
}
type Evidence = ReturnType<typeof evidence>;

// Only the pinned rows selected below are parsed. Their fields contain no quoted commas.
function rows(e: Evidence, file: string, header: string) {
  const [first, ...lines] = e.text(HTV + file).trim().split(/\r?\n/);
  check(first === header, 'Unexpected CSV header ' + file);
  return lines.map((raw, i) => ({ row: i + 2, raw, cells: raw.split(',') }));
}
type Csv = ReturnType<typeof rows>;
type Built = { source: string; cal: string[]; panels: Record<string, string>;
  income: [string, string, string, number, string][] };
type Manifest = { calendar: string[]; stocks: { id: string; sha: string }[] };

function security(e: Evidence, ticker: 'MO' | 'TYC', ex: string, manifest: Manifest, built: Built,
  income: Csv, unresolved: Csv) {
  const symbol = ticker + '.US';
  const k = manifest.calendar.indexOf(ex);
  check(k > 0 && manifest.calendar[k + 252], 'Missing ex-date or path');
  const first = k - 100, last = k + 252;
  function panel(dir: string, calendar: string[], hash: string) {
    const file = dir + ticker + '.gz';
    const segments: number[][][] = JSON.parse(e.gzip(file));
    check(e.hashes[file] === hash, 'Panel pin mismatch');
    const bars = segments.flat().filter(([i]) => first <= i && i <= last)
      .map(([i, open, high, low, close, volume, lotFactor, panelCash]) =>
        ({ symbol, date: calendar[i], open, high, low, close, volume, lotFactor, panelCash }));
    check(bars.length === last - first + 1 && bars.every((b, i) => b.date === manifest.calendar[first + i]),
      'Non-contiguous archive ' + file);
    return bars;
  }
  const bars = panel(PIT + 'panel/', manifest.calendar, manifest.stocks.find(s => s.id === ticker)!.sha);
  const replayBars = panel(BUILT, built.cal, built.panels[ticker]);
  check(JSON.stringify(bars) === JSON.stringify(replayBars), 'Replay panel mismatch ' + ticker);
  const distributions: DividendSource[] = income.filter(({ cells: [date, s] }) =>
    s === symbol && date >= bars[0].date && date <= bars.at(-1)!.date).map(({ row, cells }) => {
    const [date, s, payable, amount, source] = cells, perShare = Number(amount);
    check(JSON.stringify(built.income[row - 2]) === JSON.stringify([date, s, payable, perShare, source]),
      'Built income mismatch ' + row);
    const issues = unresolved.filter(({ cells: [name, day] }) => name === ticker && date === day);
    const item = { symbol, ex: date, payable, perShare, source, sourceRow: row };
    if (source === 'matched' && issues.length === 0) return item;
    check(source === 'estimate45' && issues.length === 1 && Number(issues[0].cells[2]) === perShare &&
      issues[0].cells[3] === '[]' && Date.parse(payable) - Date.parse(date) === 45 * 86400000,
      'Unconfirmed income mismatch ' + row);
    return { ...item, evidence: [], evidenceRow: issues[0].row };
  });
  const wiki = e.gzip(PIT + 'wiki/' + ticker + '.gz').split(/\r?\n/).filter(r => r.startsWith(ex + ','));
  check(wiki.length === 1 && Number(wiki[0].split(',')[7]) === 1, 'Missing wiki row or unexpected split');
  const wikiPerShare = Number(wiki[0].split(',')[6]);
  const panelCash = bars[k - first].panelCash;
  let yahoo: { amount: number; date: number } | null = null;
  if (ticker === 'MO') {
    const raw = JSON.parse(e.gzip(PIT + 'yahoo/MO.gz'));
    const dividends: { amount: number; date: number }[] = Object.values(raw.chart.result[0].events.dividends);
    const matches = dividends.filter(d => new Date(d.date * 1000).toISOString().slice(0, 10) === ex);
    check(matches.length === 1, 'Ambiguous Yahoo dividend');
    yahoo = matches[0];
  }
  check(wikiPerShare > 0 && (yahoo?.amount ?? wikiPerShare) === panelCash, 'Vendor mismatch');
  return { symbol, ex, wikiPerShare, bars, distributions,
    vendor: { symbol, ex, panelCash, yahoo, wikiRow: wiki[0], wikiPerShare, replayPanelMatches: true } };
}

export async function buildSpinOffStopAudit() {
  const e = evidence();
  const built: Built = JSON.parse(e.text(BUILT + 'inputs.json'));
  const manifest: Manifest = JSON.parse(e.text(PIT + 'manifest.json'));
  check(built.source === e.hashes[PIT + 'manifest.json'], 'Manifest mismatch');
  const income = rows(e, 'income.csv', 'ex,symbol,pay,amount,source');
  const unresolved = rows(e, 'unconfirmed.csv', 'symbol,ex,cash,evidence');
  const estimates = rows(e, 'estimated.csv', '记录,版本,股票,除息,到账,金额');
  const mo = security(e, 'MO', '2007-04-02', manifest, built, income, unresolved);
  const tyc = security(e, 'TYC', '2012-10-01', manifest, built, income, unresolved);
  const changes = e.text(PIT + 'sp500_changes.csv').split(/\r?\n/);
  const issuerContext = [mo.ex + ',add,KFT,', '2008-03-31,add,PM,', tyc.ex + ',add,ADT,', tyc.ex + ',add,PNR,']
    .map(prefix => {
      const index = changes.findIndex(row => row.startsWith(prefix));
      check(index >= 0, 'Missing spin-off context ' + prefix);
      return { file: PIT + 'sp500_changes.csv', row: index + 1, raw: changes[index] };
    });
  function loadRun(label: string, id: string) {
    const run: BacktestRunRecord = JSON.parse(e.text('reports/backtests/weekly-momentum-htv/' + id + '.json'));
    const pit = run.params?.pit as { fingerprint: string };
    check(run.runId === id && run.initialCapital === 100000 && run.params &&
      pit.fingerprint === e.hashes[BUILT + 'inputs.json'], 'Frozen run mismatch');
    assertFrozenBaselineNoSwitch(run.params, label);
    return run;
  }
  const runs = { HG: loadRun('HG', '20261227-235719'), H1: loadRun('H1', '20261227-235831') };
  const spy = rows(e, 'benchmark-daily.csv',
    'date,SPY · 含息指数,SPY · 整股扣费,60% SPY / 40% IEF · 含息指数,60% SPY / 40% IEF · 整股扣费')
    .map(({ cells: [date, tr] }) => ({ date, equity: Number(tr) }));
  e.text('public/data/' + RATE_FILE);
  check(e.hashes['public/data/' + RATE_FILE] === RATE_HASH, 'H.15 mismatch');
  const rates = await loadH15RatesForDates(spy.map(p => p.date));
  const baseline = measureIncomeScenario(runs.HG, runs.H1, spy, rates, new Set(), new Set());
  const { report }: { report: TrackAReport } = JSON.parse(e.text('reports/long-term-track-a/reconciliation-20261228.json'));
  for (const [key, metrics] of Object.entries(baseline.metrics)) {
    const frozen = report.strategies[e.strategyNames[key]]['2007–2026'];
    check(JSON.stringify(metrics) === JSON.stringify(frozen), 'Track A mismatch ' + key);
  }
  function audit(sleeve: 'HG' | 'H1', security: typeof mo, tradeId: number, quantity: number) {
    const result = auditSpinOffStop(runs[sleeve], { sleeve, ...security, tradeId, quantity }, spy, rates, baseline.metrics);
    const matches = estimates.filter(({ cells: [id, , symbol, ex, pay, net] }) => id === result.runId &&
      symbol === result.symbol && ex === result.ex && pay === result.imputed.payable && Number(net) === result.imputed.net);
    check(matches.length === 1, 'Estimated ledger mismatch');
    return { ...result, estimatedCsvRow: matches[0].row };
  }
  return {
    schemaVersion: 1, asOf: '2026-12-28', mode: DIAGNOSTIC, trialsSpent: 0,
    forwardLedgerWritten: false, cronEnabled: false, liveOrdersEnabled: false, inputsSha256: e.hashes,
    method: {
      sources: 'CSV rows include the header. Trade IDs are 1-based. Split-adjusted OHLC, no dividend adjustment. Lot factor 1 throughout each entry-to-252 window. No second split adjustment.',
      stop: 'weekly-momentum-replay.ts uses averageCost * (1 - stopLossPct / 100), gap at open <= stop before intraday low. paper-trader.ts weights fills excluding fees. Protection signal uses entry fill directly. Cost basis includes buy commission.',
      guard: 'Opening information only. historicalGap is an independent full-bar check. Adjusted breach windows use a static hypothetical stop less only the event amount, inclusive of equality.',
      income: 'Prior-close holders own the ex-date claim even on an opening sale. Combined economic PnL adds only this estimate to realized PnL. The round-trip ledger also includes earlier entitlements. estimate45 is an unconfirmed value and date proxy. No verified child-share value or payment is inferred.',
      path: 'Day 0 is the ex-date open. The shared ex-date claim cancels in timing differences, including wiki vs Yahoo. Later distributions are accrued on ex-date and swept only after payable close. Confirmed-only excludes subsequent estimates. Net liquidation applies original sell costs. USD except percentages, bp, counts and Sharpe.',
      returns: 'Fixed shares TR = (close value plus later claims) / open value - 1. Chained TR reinvests later distributions at ex-date closes. Net comparisons use actual net sale proceeds in cash at 0% or swept independently. Absolute marks exclude the common ex-date claim.',
      substitution: 'One delayed close sale at a time. All other trades and cash flows stay fixed. No strategy rerun, sizing, or financing. Only incremental rights through the sale close are added. Frozen estimates remain unchanged. Separate confirmed-only variants appear when incremental estimates exist.',
      sweep: 'Track A reconstructed cash is approximate. Floor negative idle cash at 0 only for interest, never erase NAV deficits. Accrue on prior close plus interest at max(0, lagged H.15 3M minus 35 bp), actual/365, second observation strictly before interval start.',
      metrics: 'Scenario minus frozen baseline, unrounded. CAGR actual/365.25 and positive peak-to-close MaxDD in bp. Daily excess Sharpe uses gross lagged H.15, sample SD and sqrt(252). Balanced rebalances 20% SPY TR and 80% swept H1 monthly at zero fee. HG cannot change balanced.',
    },
    issuerContext, vendors: [mo.vendor, tyc.vendor], strategyNames: e.strategyNames, matchesTrackA: true, baseline,
    cases: [audit('HG', mo, 35, 83), audit('H1', mo, 49, 55), audit('H1', tyc, 509, 128)],
  };
}

export function serializeAudit(audit: Awaited<ReturnType<typeof buildSpinOffStopAudit>>) {
  return JSON.stringify(audit, (_, value) => {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('Nonfinite result');
    return value;
  }, 2) + '\n';
}

// Publish a complete inode with exclusive create semantics. Never overwrite existing evidence.
function publish(json: string) {
  const dir = path.resolve(path.dirname(OUTPUT));
  check(realpathSync(dir) === dir, 'Unexpected output directory');
  const existing = lstatSync(OUTPUT, { throwIfNoEntry: false });
  if (existing) check(existing.isFile(), 'Unexpected output type');
  else {
    const stage = path.join(dir, '.spinoff-stop-' + randomUUID() + '.tmp');
    const fd = openSync(stage, 'wx');
    try {
      try { writeFileSync(fd, json); fsyncSync(fd); } finally { closeSync(fd); }
      linkSync(stage, OUTPUT);
    } finally { unlinkSync(stage); }
  }
  check(readFileSync(OUTPUT, 'utf8') === json, 'Conflicting report left intact');
}

async function main(args: string[]) {
  check(!args.length || (args.length === 2 && args[0] === '--out' && path.resolve(args[1]) === path.resolve(OUTPUT)),
    'Only the fixed audit path is allowed');
  const audit = await buildSpinOffStopAudit();
  const json = serializeAudit(audit);
  publish(json);
  console.log(JSON.stringify({ file: OUTPUT, sha256: sha(json), trialsSpent: audit.trialsSpent,
    inputs: Object.keys(audit.inputsSha256).length, cases: audit.cases.map(c => ({
      sleeve: c.sleeve, tradeId: c.tradeId, stop: c.stop, realizedPnl: c.exit.realizedPnl,
      imputed: c.imputed.net, combinedEconomicPnl: c.combinedEconomicPnl, decision: c.guard.decision })) }));
}

if (require.main === module) main(process.argv.slice(2)).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
