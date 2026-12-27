/**
 * Track A Offline Reconciliation & Forward Ledger Seed Script.
 *
 * Reads frozen HTV baseline runs:
 * - HG: `reports/backtests/weekly-momentum-htv/20261227-235719.json`
 * - H1: `reports/backtests/weekly-momentum-htv/20261227-235831.json`
 * - Benchmarks: `reports/weekly-momentum/m03h-20261227-235718/benchmark-daily.csv`
 * - Risk-free series: `public/data/h15-3m-20261217.csv` (verified SHA-256)
 * - Forward anchor: `reports/weekly-momentum/m03h-20261227-235718/forward-start.json`
 *
 * Outputs:
 * - `reports/long-term-track-a/reconciliation-20261228.json`
 * - `reports/long-term-track-a/reconciliation-20261228.csv`
 * - `reports/long-term-track-a/forward-ledger.json` (seeded once if absent; strictly record-only)
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import type { BacktestRunRecord } from '../services/quant/backtest-registry';
import { buildTrackAReport, type CurvePoint } from '../services/quant/balanced-portfolio';
import { loadH15RatesForDates, reconstructIdleCashFromRun } from '../services/quant/cash-sweep';
import {
  DEFAULT_FORWARD_LEDGER_PATH,
  saveForwardLedger,
  seedForwardLedgerFromAnchor,
  type ForwardAnchorSource,
} from '../services/quant/forward-paper-ledger';
import { assertFrozenBaselineNoSwitch } from '../services/quant/momentum-replacement';

const HG_RUN_PATH = 'reports/backtests/weekly-momentum-htv/20261227-235719.json';
const H1_RUN_PATH = 'reports/backtests/weekly-momentum-htv/20261227-235831.json';
const BENCHMARK_CSV_PATH = 'reports/weekly-momentum/m03h-20261227-235718/benchmark-daily.csv';
const FORWARD_ANCHOR_PATH = 'reports/weekly-momentum/m03h-20261227-235718/forward-start.json';
const OUT_DIR = 'reports/long-term-track-a';

function parseBenchmarkCsv(filePath: string): {
  spyTrCurve: CurvePoint[];
  sixtyFortyTrCurve: CurvePoint[];
} {
  const raw = readFileSync(filePath, 'utf8').trim();
  const [headerLine, ...lines] = raw.split(/\r?\n/);
  const headers = headerLine.split(',').map((h) => h.trim());
  const dateIdx = headers.indexOf('date');
  const spyIdx = headers.findIndex((h) => h.includes('SPY') && h.includes('含息指数'));
  const balIdx = headers.findIndex((h) => h.includes('60% SPY') && h.includes('含息指数'));
  if (dateIdx < 0 || spyIdx < 0 || balIdx < 0) {
    throw new Error(`Unexpected benchmark-daily.csv headers: ${headerLine}`);
  }
  const spyTrCurve: CurvePoint[] = [];
  const sixtyFortyTrCurve: CurvePoint[] = [];
  for (const line of lines) {
    const cols = line.split(',');
    const date = cols[dateIdx].trim();
    spyTrCurve.push({ date, equity: Number(cols[spyIdx]) });
    sixtyFortyTrCurve.push({ date, equity: Number(cols[balIdx]) });
  }
  return { spyTrCurve, sixtyFortyTrCurve };
}

function fmtPct(v: number): string {
  return v.toFixed(2) + '%';
}

async function main() {
  const repoRoot = process.cwd();
  const hgRecord = JSON.parse(readFileSync(path.join(repoRoot, HG_RUN_PATH), 'utf8')) as BacktestRunRecord;
  const h1Record = JSON.parse(readFileSync(path.join(repoRoot, H1_RUN_PATH), 'utf8')) as BacktestRunRecord;

  assertFrozenBaselineNoSwitch(hgRecord.params as Record<string, unknown>, 'HG');
  assertFrozenBaselineNoSwitch(h1Record.params as Record<string, unknown>, 'H1');

  const { spyTrCurve, sixtyFortyTrCurve } = parseBenchmarkCsv(path.join(repoRoot, BENCHMARK_CSV_PATH));
  const dates = hgRecord.equityCurve.map((p) => p.date);
  if (
    h1Record.equityCurve.length !== dates.length ||
    spyTrCurve.length !== dates.length ||
    dates.some((d, i) => h1Record.equityCurve[i].date !== d || spyTrCurve[i].date !== d)
  ) {
    throw new Error('Date alignment mismatch between HG, H1, and benchmark-daily.csv');
  }

  const rates = await loadH15RatesForDates(dates, repoRoot);
  const hgCash = reconstructIdleCashFromRun(hgRecord);
  const h1Cash = reconstructIdleCashFromRun(h1Record);

  const report = buildTrackAReport({
    spyTrCurve,
    sixtyFortyTrCurve,
    hgPureCurve: hgRecord.equityCurve,
    hgIdleCash: hgCash.idleCashSeries,
    h1PureCurve: h1Record.equityCurve,
    h1IdleCash: h1Cash.idleCashSeries,
    rates,
    rebalanceCostBps: 0,
  });

  // Also compute fee-aware sensitivity for 20% SPY + 80% H1 + sweep at 5bp rebalance cost
  const reportWithRebalFee = buildTrackAReport({
    spyTrCurve,
    sixtyFortyTrCurve,
    hgPureCurve: hgRecord.equityCurve,
    hgIdleCash: hgCash.idleCashSeries,
    h1PureCurve: h1Record.equityCurve,
    h1IdleCash: h1Cash.idleCashSeries,
    rates,
    rebalanceCostBps: 5,
  });

  const outDir = path.join(repoRoot, OUT_DIR);
  mkdirSync(outDir, { recursive: true });

  const payload = {
    sources: {
      hgRun: HG_RUN_PATH,
      h1Run: H1_RUN_PATH,
      benchmarks: BENCHMARK_CSV_PATH,
      rates: 'public/data/h15-3m-20261217.csv',
    },
    reconciliationTargets: {
      doc: 'docs/long-term-next-step-plan-20261228.md',
      expectedIdleCashPct: { HG: 28.07, H1: 25.67 },
      expectedFull2007To2026: {
        'SPY TR': { cagrPct: 10.61, maxDrawdownPct: 55.09, excessSharpe: 0.531 },
        '60/40 TR': { cagrPct: 7.93, maxDrawdownPct: 32.53, excessSharpe: 0.602 },
        'HG (0% cash)': { cagrPct: 9.04, maxDrawdownPct: 12.03, excessSharpe: 0.865 },
        'HG + sweep (Rf-35bp)': { cagrPct: 9.35, maxDrawdownPct: 11.95, excessSharpe: 0.912 },
        'H1 (0% cash)': { cagrPct: 8.81, maxDrawdownPct: 10.68, excessSharpe: 0.902 },
        'H1 + sweep (Rf-35bp)': { cagrPct: 9.06, maxDrawdownPct: 10.55, excessSharpe: 0.946 },
        '20% SPY + 80% H1 + sweep (month-end)': { cagrPct: 9.52, maxDrawdownPct: 15.18, excessSharpe: 0.910 },
      },
    },
    report,
    rebalanceCost5bpComparison: {
      monthEnd2007: reportWithRebalFee.strategies['20% SPY + 80% H1 + sweep (month-end)']['2007–2026'],
      driftBand2007: reportWithRebalFee.strategies['20% SPY + 80% H1 + sweep (±5% band)']['2007–2026'],
    },
  };

  const jsonPath = path.join(outDir, 'reconciliation-20261228.json');
  writeFileSync(jsonPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');

  const csvRows = ['window,strategy,cagrPct,maxDrawdownPct,annualVolPct,excessSharpe,zeroSharpe,totalReturnPct'];
  for (const w of report.windows) {
    for (const [strategy, byWindow] of Object.entries(report.strategies)) {
      const m = byWindow[w.label];
      csvRows.push([
        w.label,
        `"${strategy}"`,
        m.cagrPct.toFixed(4),
        m.maxDrawdownPct.toFixed(4),
        m.annualVolPct.toFixed(4),
        m.excessSharpe.toFixed(4),
        m.zeroSharpe.toFixed(4),
        m.totalReturnPct.toFixed(4),
      ].join(','));
    }
  }
  const csvPath = path.join(outDir, 'reconciliation-20261228.csv');
  writeFileSync(csvPath, csvRows.join('\n') + '\n', 'utf8');

  // Seed record-only forward ledger once if absent
  const forwardPath = DEFAULT_FORWARD_LEDGER_PATH;
  let seeded = false;
  if (!existsSync(forwardPath)) {
    const anchor = JSON.parse(readFileSync(path.join(repoRoot, FORWARD_ANCHOR_PATH), 'utf8')) as ForwardAnchorSource;
    const ledger = seedForwardLedgerFromAnchor(anchor);
    saveForwardLedger(ledger, forwardPath);
    seeded = true;
  }

  console.log(`Reconstructed Avg Idle Cash: HG=${fmtPct(report.cashStats.hgAvgIdleCashPct)} (ref 28.07%), H1=${fmtPct(report.cashStats.h1AvgIdleCashPct)} (ref 25.67%)`);
  console.log('\n--- 2007–2026 Reconciliation ---');
  for (const [name, byWindow] of Object.entries(report.strategies)) {
    const m = byWindow['2007–2026'];
    console.log(`${name.padEnd(38)} CAGR=${fmtPct(m.cagrPct).padStart(7)} DD=${fmtPct(m.maxDrawdownPct).padStart(7)} Vol=${fmtPct(m.annualVolPct).padStart(6)} ExcessSharpe=${m.excessSharpe.toFixed(3)} ZeroSharpe=${m.zeroSharpe.toFixed(3)}`);
  }
  console.log('\n--- Sensitivity (2007–2026) ---');
  for (const row of report.sensitivity) {
    const m = row.metricsByWindow['2007–2026'];
    console.log(`${row.strategy.padEnd(18)} ${row.label.padEnd(10)} CAGR=${fmtPct(m.cagrPct).padStart(7)} DD=${fmtPct(m.maxDrawdownPct).padStart(7)} ExcessSharpe=${m.excessSharpe.toFixed(3)} Interest=$${row.totalInterest.toFixed(2)}`);
  }
  console.log(`\nRebalance counts: month-end=${report.rebalanceDiagnostics.monthEndCount}, ±5% band=${report.rebalanceDiagnostics.driftBandCount}`);
  console.log(`Wrote: ${jsonPath}`);
  console.log(`Wrote: ${csvPath}`);
  console.log(`Forward ledger (${seeded ? 'seeded' : 'already exists'}): ${forwardPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
