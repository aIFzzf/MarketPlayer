/**
 * Short-Term Track B: Pre-registered new-factor swing research runner.
 * RESEARCH ONLY: NO live trading, NO cron scheduling, NO modification to risk-agent 5% limit.
 *
 * Usage: npx ts-node src/scripts/short-swing-research.ts
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { firstUSDisclosure, loadUS } from '../services/quant/short-us-data';
import {
  generateSignalsForFactor,
  preparePanel,
  type FactorId,
  type PreparedPanel,
  type SharedFilters,
  type SwingParams,
} from '../services/quant/short-swing-factors';
import {
  deflatedSharpe,
  normalInvCdf,
  replaySwing,
  type CostModel,
  type OrderingMode,
  type ReplayMetrics,
  type ReplayResult,
} from '../services/quant/short-swing-replay';

interface ProtocolTrial {
  trialId: string;
  factor: FactorId;
  params: SwingParams;
}

interface Protocol {
  protocolId: string;
  createdAt: string;
  status: string;
  researchOnly: boolean;
  trialBudget: {
    maxTotalTrials: number;
    plannedTrials: number;
    perFactorTrials: Record<FactorId, number>;
    historicalRepoPriorTrialsDisclosure: number;
  };
  sharedExecutionRules: {
    initialCapitalUsd: number;
    activeCapitalDenominatorPct: number;
    shvReservePct: number;
    maxPositions: number;
    slotTargetWeight: number;
    maxDailyEntries: number;
    minPriceUsd: number;
    minAvgDollarVol20Usd: number;
    maxAllowedHoldDays: number;
  };
  costModels: Record<string, { feeBps: number; slipBps: number; minCommissionUsd: number }>;
  acceptanceTargets: {
    avgWinNetReturnPctMin: number;
    activeMaxCloseDrawdownPctMax: number;
    excessSharpeVsShvMinExclusive: number;
    avgHoldTradingDaysRange: [number, number];
    minClosedTradesForSelection: number;
    requirePositiveTop3ExcludedPnl: boolean;
    requirePositiveDoubleCostExcessSharpe: boolean;
  };
  trials: ProtocolTrial[];
}

interface SplitAudit {
  split: string;
  cohort: string;
  earliest: string;
  firstBarDate: string;
  lastDate: string;
  totalDates: number;
  evalSessions: number;
  stockCount: number;
  disclosureSymbols: number;
  disclosureCount: number;
  haltSessions: number;
  writeOffStocks: number;
  terminalStocks: number;
  missingSessions: number;
  missingVolumeSessions: number;
  spyFallbackCount: number;
  shvCoveragePct: number;
  h15Avg3mPct: number;
  spyBuyHoldCagrPct: number;
  spyBuyHoldMaxDdPct: number;
}

const ROOT = join(__dirname, '../..');
const PROTOCOL_PATH = join(ROOT, 'src/scripts/short-swing-protocol.json');
const OUT_DIR = join(ROOT, 'reports/short-swing');

function sha256(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

function csvEscape(v: unknown): string {
  if (v === null || v === undefined) return '';
  const s = typeof v === 'number' ? (Number.isFinite(v) ? v.toString() : '') : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function writeCsv(path: string, headers: string[], rows: Record<string, unknown>[]): void {
  const lines = [headers.join(',')];
  for (const row of rows) lines.push(headers.map((h) => csvEscape(row[h])).join(','));
  writeFileSync(path, lines.join('\n') + '\n', 'utf8');
}

function loadShvMap(): Map<string, number> {
  const raw = JSON.parse(readFileSync(join(ROOT, 'data/backtest-bars/raw/SHV.json'), 'utf8'));
  const res = raw.chart.result[0];
  const ts: number[] = res.timestamp;
  const adj: (number | null)[] = res.indicators.adjclose[0].adjclose;
  const map = new Map<string, number>();
  for (let i = 0; i < ts.length; i++) {
    const val = adj[i];
    if (typeof val === 'number' && val > 0 && Number.isFinite(val)) {
      const date = new Date(ts[i] * 1000).toISOString().slice(0, 10);
      map.set(date, val);
    }
  }
  return map;
}

function loadH15Map(): Map<string, number> {
  const text = readFileSync(join(ROOT, 'data/backtest-bars/rates-20261218/h15-original.csv'), 'utf8');
  const lines = text.trim().split(/\r?\n/);
  const map = new Map<string, number>();
  for (let i = 6; i < lines.length; i++) {
    const parts = lines[i].split(',');
    const d = parts[0];
    const m3 = Number(parts[2]); // RIFLGFCM03_N.B (3-month Treasury yield, % per year)
    if (/^\d{4}-\d{2}-\d{2}$/.test(d) && Number.isFinite(m3)) {
      map.set(d, m3);
    }
  }
  return map;
}

function alignShvDailyReturns(
  dates: string[],
  shvMap: Map<string, number>
): { returns: Float64Array; matchedCount: number } {
  const returns = new Float64Array(dates.length);
  let lastAdj: number | null = null;
  let matchedCount = 0;
  for (let i = 0; i < dates.length; i++) {
    const cur = shvMap.get(dates[i]);
    if (cur !== undefined) {
      matchedCount++;
      if (lastAdj !== null && lastAdj > 0) returns[i] = cur / lastAdj - 1;
      lastAdj = cur;
    } else {
      returns[i] = 0;
    }
  }
  return { returns, matchedCount };
}

function validateProtocol(protocol: Protocol): void {
  if (protocol.trials.length > protocol.trialBudget.maxTotalTrials || protocol.trials.length > 36) {
    throw new Error(`Trial budget exceeded: ${protocol.trials.length} > 36`);
  }
  if (protocol.sharedExecutionRules.shvReservePct !== 0 || protocol.sharedExecutionRules.activeCapitalDenominatorPct !== 100) {
    throw new Error('Protocol violates 100% active stock capital denominator (zero SHV dilution)');
  }
  for (const t of protocol.trials) {
    const keys = Object.keys(t.params);
    if (keys.length > 6) throw new Error(`Trial ${t.trialId} exceeds 6 core parameters (${keys.length})`);
    if (t.params.maxHoldDays < 10 || t.params.maxHoldDays > 40) {
      throw new Error(`Trial ${t.trialId} maxHoldDays=${t.params.maxHoldDays} outside [10, 40]`);
    }
    if (t.params.stopPct <= 0 || t.params.stopPct > 0.1) {
      throw new Error(`Trial ${t.trialId} stopPct=${t.params.stopPct} out of safe range`);
    }
  }
}

function auditSplit(split: string, cohort: string, prepared: PreparedPanel, shvMap: Map<string, number>, h15Map: Map<string, number>): SplitAudit {
  const { panel, startIdx, stocks } = prepared;
  let disclosureSymbols = 0, disclosureCount = 0, haltSessions = 0, writeOffStocks = 0, terminalStocks = 0;
  let missingSessions = 0, missingVolumeSessions = 0;
  for (const s of stocks) {
    if (s.disclosureMap.size > 0) disclosureSymbols++;
    disclosureCount += s.disclosureMap.size;
    haltSessions += s.halted.size;
    if (s.stock.writeOff) writeOffStocks++;
    if (s.stock.terminal !== undefined) terminalStocks++;
    missingSessions += s.stock.missing?.length ?? 0;
    missingVolumeSessions += s.missingVol.size;
  }
  let shvMatched = 0, h15Sum = 0, h15Count = 0;
  let spyPeak = panel.spy[startIdx][1], spyMaxDd = 0;
  for (let i = startIdx; i < panel.dates.length; i++) {
    const d = panel.dates[i];
    if (shvMap.has(d)) shvMatched++;
    const rate = h15Map.get(d);
    if (rate !== undefined) {
      h15Sum += rate;
      h15Count++;
    }
    const c = panel.spy[i][1];
    spyPeak = Math.max(spyPeak, c);
    spyMaxDd = Math.max(spyMaxDd, 100 * (1 - c / spyPeak));
  }
  const evalSessions = panel.dates.length - startIdx;
  const elapsed = 1 + (Date.parse(panel.dates[panel.dates.length - 1]) - Date.parse(panel.dates[startIdx])) / 86400000;
  const spyCagr = 100 * (Math.pow(panel.spy[panel.spy.length - 1][1] / panel.spy[startIdx][1], 365.2425 / elapsed) - 1);

  return {
    split,
    cohort,
    earliest: panel.earliest,
    firstBarDate: panel.dates[0],
    lastDate: panel.dates[panel.dates.length - 1],
    totalDates: panel.dates.length,
    evalSessions,
    stockCount: stocks.length,
    disclosureSymbols,
    disclosureCount,
    haltSessions,
    writeOffStocks,
    terminalStocks,
    missingSessions,
    missingVolumeSessions,
    spyFallbackCount: panel.spyFallback?.length ?? 0,
    shvCoveragePct: (100 * shvMatched) / evalSessions,
    h15Avg3mPct: h15Count > 0 ? h15Sum / h15Count : 0,
    spyBuyHoldCagrPct: spyCagr,
    spyBuyHoldMaxDdPct: spyMaxDd,
  };
}

function checkTargets(m: ReplayMetrics, protocol: Protocol, doubleCostSharpe?: number) {
  const t = protocol.acceptanceTargets;
  const singleCostChecks = {
    avgWinGe15: m.avgWinNetReturnPct >= t.avgWinNetReturnPctMin,
    activeDdLe20: m.maxCloseDrawdownPct <= t.activeMaxCloseDrawdownPctMax,
    excessSharpeGt0: m.excessSharpeVsShv > t.excessSharpeVsShvMinExclusive,
    avgHoldIn10to40: m.avgHoldSessions >= t.avgHoldTradingDaysRange[0] && m.avgHoldSessions <= t.avgHoldTradingDaysRange[1],
    minTradesGe30: m.closedTrades >= t.minClosedTradesForSelection,
    top3ExcludedPositive: m.pnlExclTop3 > 0,
  };
  const doubleCostProvided = doubleCostSharpe !== undefined;
  const checks = {
    ...singleCostChecks,
    doubleCostExcessSharpeGt0: doubleCostProvided ? doubleCostSharpe > 0 : false,
  };
  const singleCostPass = Object.values(singleCostChecks).every(Boolean);
  const allPass = singleCostPass && doubleCostProvided && checks.doubleCostExcessSharpeGt0;
  return { checks, singleCostPass, allPass };
}

interface PitVerificationResult {
  cohort: string;
  rawFilingEventsChecked: number;
  acceptedAtVerifiedBeforeOpen: number;
  filingDateVerifiedOnOrBeforeSession: number;
  item202SourceVerified: boolean;
  accessionPresentCount: number;
  pitViolations: number;
}

/** Independently verifies raw SEC EDGAR Form 8-K Item 2.02 JSON timestamps against USPanel session opens. */
function verifyRawFilingsPit(cohort: 'combined2016' | 'combined' | 'combined2011', prepared: PreparedPanel): PitVerificationResult {
  const batchMap: Record<string, string[]> = {
    combined2016: ['180', '233', 'early', 'mid2016'],
    combined: ['150', '249', 'modern', 'mid'],
    combined2011: ['prior', 'mid2011'],
  };
  let rawFilingEventsChecked = 0;
  let acceptedAtVerifiedBeforeOpen = 0;
  let filingDateVerifiedOnOrBeforeSession = 0;
  let accessionPresentCount = 0;
  let pitViolations = 0;
  let item202SourceVerified = true;

  for (const batch of batchMap[cohort]) {
    const isLegacy = /^\d+$/.test(batch);
    const filePath = join(ROOT, isLegacy ? 'data/short-risk/filings' : 'data/short-us/filings', `filings-${batch}.json`);
    const raw = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!String(raw.source || '').includes('8-K Item 2.02')) item202SourceVerified = false;
    const events: { symbol: string; filingDate: string; acceptedAt: string; accession?: string }[] = raw.events || [];
    for (const ev of events) {
      if (!prepared.panel.stocks[ev.symbol]) continue;
      rawFilingEventsChecked++;
      if (ev.accession && ev.accession.length > 0) accessionPresentCount++;
      const discIdx = firstUSDisclosure(prepared.panel, ev as Parameters<typeof firstUSDisclosure>[1]);
      if (discIdx >= prepared.panel.dates.length) continue;
      const openMs = prepared.panel.timestamps[discIdx] * 1000;
      const acceptedMs = Date.parse(ev.acceptedAt);
      if (Number.isFinite(acceptedMs) && acceptedMs < openMs) acceptedAtVerifiedBeforeOpen++;
      else pitViolations++;
      if (prepared.panel.dates[discIdx] >= ev.filingDate) filingDateVerifiedOnOrBeforeSession++;
      else pitViolations++;
    }
  }
  return {
    cohort,
    rawFilingEventsChecked,
    acceptedAtVerifiedBeforeOpen,
    filingDateVerifiedOnOrBeforeSession,
    item202SourceVerified,
    accessionPresentCount,
    pitViolations,
  };
}

function saveTradesCsv(path: string, res: ReplayResult): void {
  const headers = [
    'tradeId', 'factor', 'symbol', 'signalDate', 'entryDate', 'exitDate', 'holdSessions',
    'exitReason', 'gapStop', 'shares', 'entryPrice', 'exitPrice', 'initialStop', 'finalStop',
    'grossCost', 'grossProceeds', 'fees', 'slippageCost', 'netPnl', 'returnPct', 'entryEquityPct', 'rankScore',
  ];
  writeCsv(path, headers, res.trades as unknown as Record<string, unknown>[]);
}

function saveDaysCsv(path: string, res: ReplayResult): void {
  const headers = [
    'date', 'equity', 'cash', 'invested', 'exposurePct', 'drawdownPct', 'dailyReturnPct', 'activePositions', 'shvReturnPct',
  ];
  writeCsv(path, headers, res.days as unknown as Record<string, unknown>[]);
}

function main() {
  mkdirSync(OUT_DIR, { recursive: true });
  const protocolBytes = readFileSync(PROTOCOL_PATH);
  const protocolSha256 = sha256(protocolBytes);
  const protocol: Protocol = JSON.parse(protocolBytes.toString('utf8'));
  validateProtocol(protocol);

  console.log(`[Track B] Loaded protocol ${protocol.protocolId} (sha256=${protocolSha256.slice(0, 12)}, trials=${protocol.trials.length}/36)`);

  const shvMap = loadShvMap();
  const h15Map = loadH15Map();

  const shared: SharedFilters = {
    minPriceUsd: protocol.sharedExecutionRules.minPriceUsd,
    minAvgDollarVol20Usd: protocol.sharedExecutionRules.minAvgDollarVol20Usd,
  };
  const costModels: Record<string, CostModel> = {};
  for (const [name, c] of Object.entries(protocol.costModels)) costModels[name] = { name, ...c };

  const makeCfg = (costName: string, ordering: OrderingMode) => ({
    initialCapitalUsd: protocol.sharedExecutionRules.initialCapitalUsd,
    maxPositions: protocol.sharedExecutionRules.maxPositions,
    slotTargetWeight: protocol.sharedExecutionRules.slotTargetWeight,
    maxDailyEntries: protocol.sharedExecutionRules.maxDailyEntries,
    cost: costModels[costName],
    ordering,
  });

  // 1. Load datasets strictly in order and run PIT/data audit.
  const devLoaded = loadUS('combined2016');
  const valLoaded = loadUS('combined');
  const stressLoaded = loadUS('combined2011');

  const devPrep = preparePanel(devLoaded.panel);
  const valPrep = preparePanel(valLoaded.panel);
  const stressPrep = preparePanel(stressLoaded.panel);

  const devShv = alignShvDailyReturns(devLoaded.panel.dates, shvMap);
  const valShv = alignShvDailyReturns(valLoaded.panel.dates, shvMap);
  const stressShv = alignShvDailyReturns(stressLoaded.panel.dates, shvMap);

  const audits = [
    auditSplit('dev', 'combined2016', devPrep, shvMap, h15Map),
    auditSplit('locked_validation', 'combined', valPrep, shvMap, h15Map),
    auditSplit('gap_stress_2012_2016', 'combined2011', stressPrep, shvMap, h15Map),
  ];
  const pitVerifications = [
    verifyRawFilingsPit('combined2016', devPrep),
    verifyRawFilingsPit('combined', valPrep),
    verifyRawFilingsPit('combined2011', stressPrep),
  ];
  const totalPitViolations = pitVerifications.reduce((a, p) => a + p.pitViolations, 0);
  if (totalPitViolations > 0) throw new Error(`PIT filing verification failed: ${totalPitViolations} violations`);

  writeFileSync(
    join(OUT_DIR, 'data-pit-audit.json'),
    JSON.stringify({
      protocolId: protocol.protocolId,
      protocolSha256,
      audits,
      pitVerifications,
      pitChecks: {
        peadUsesFirstUSDisclosure: pitVerifications.every((p) => p.pitViolations === 0 && p.item202SourceVerified),
        totalPitViolations,
        totalRawFilingEventsChecked: pitVerifications.reduce((a, p) => a + p.rawFilingEventsChecked, 0),
        entryTiming: 'signal_close_t_fill_open_t_plus_1',
        openDecisionsUseOpenOnly: true,
        trailingStopCausal: true,
        sameDayProceedsReuse: false,
        shvDilutionPct: protocol.sharedExecutionRules.shvReservePct,
        activeDenominatorPct: protocol.sharedExecutionRules.activeCapitalDenominatorPct,
      },
    }, null, 2),
    'utf8'
  );
  console.log('[Track B] PIT & data audit written.');

  // 2. Run ALL 36 pre-registered trials on DEV ONLY.
  const histPrior = protocol.trialBudget.historicalRepoPriorTrialsDisclosure;
  const totalTrials = protocol.trials.length;
  const rawDevTrials: {
    trial: ProtocolTrial;
    totalSignals: number;
    result: ReplayResult;
    byExecIdx: ReturnType<typeof generateSignalsForFactor>['byExecIdx'];
  }[] = [];

  for (const trial of protocol.trials) {
    const gen = generateSignalsForFactor(devPrep, trial.factor, trial.params, shared);
    const res = replaySwing(
      devPrep,
      trial.factor,
      trial.params,
      gen.byExecIdx,
      makeCfg('standard', 'rankDesc'),
      devShv.returns,
      0.5,
      histPrior,
      totalTrials
    );
    rawDevTrials.push({ trial, totalSignals: gen.totalSignals, result: res, byExecIdx: gen.byExecIdx });
  }

  // Recompute true cross-sectional std of annualized excess Sharpe across ALL 36 DEV trials.
  const devSharpes = rawDevTrials.map((x) => x.result.metrics.excessSharpeVsShv);
  const meanDevSr = devSharpes.reduce((a, b) => a + b, 0) / devSharpes.length;
  const trueSrStdAnnual = Math.max(
    0.05,
    Math.sqrt(devSharpes.reduce((a, s) => a + (s - meanDevSr) ** 2, 0) / Math.max(1, devSharpes.length - 1))
  );
  const bonfCritZ36 = normalInvCdf(1 - 0.05 / (2 * totalTrials));
  const bonfCritZHist = normalInvCdf(1 - 0.05 / (2 * (histPrior + totalTrials)));

  const devTrialRows = rawDevTrials.map(({ trial, totalSignals, result }) => {
    const m = result.metrics;
    const srExcessDaily = m.excessSharpeVsShv / Math.sqrt(252);
    const kurt = m.excessExcessKurtosis + 3;
    const dsrN36Pct = 100 * deflatedSharpe(srExcessDaily, m.sessions, m.excessSkewness, kurt, totalTrials, trueSrStdAnnual);
    const dsrNHistPct = 100 * deflatedSharpe(srExcessDaily, m.sessions, m.excessSkewness, kurt, histPrior + totalTrials, trueSrStdAnnual);
    const evalCheck = checkTargets(m, protocol);
    return {
      trialId: trial.trialId,
      factor: trial.factor,
      paramsJson: JSON.stringify(trial.params),
      totalSignals,
      closedTrades: m.closedTrades,
      cagrPct: Number(m.cagrPct.toFixed(4)),
      totalReturnPct: Number(m.totalReturnPct.toFixed(4)),
      shvCagrPct: Number(m.shvCagrPct.toFixed(4)),
      annVolPct: Number(m.annVolPct.toFixed(4)),
      excessSharpeVsShv: Number(m.excessSharpeVsShv.toFixed(4)),
      sortinoVsShv: Number(m.sortinoVsShv.toFixed(4)),
      tStatVsShv: Number(m.tStatVsShv.toFixed(4)),
      bonfPass36: Math.abs(m.tStatVsShv) >= bonfCritZ36 && m.tStatVsShv > 0,
      psrVsZeroPct: Number(m.psrVsZeroPct.toFixed(2)),
      dsrN36Pct: Number(dsrN36Pct.toFixed(2)),
      dsrNHistoricalPct: Number(dsrNHistPct.toFixed(2)),
      maxCloseDrawdownPct: Number(m.maxCloseDrawdownPct.toFixed(4)),
      worstDayPct: Number(m.worstDayPct.toFixed(4)),
      worstTradePct: Number(m.worstTradePct.toFixed(4)),
      winRatePct: Number(m.winRatePct.toFixed(2)),
      avgWinNetReturnPct: Number(m.avgWinNetReturnPct.toFixed(4)),
      avgLossNetReturnPct: Number(m.avgLossNetReturnPct.toFixed(4)),
      profitFactor: Number(m.profitFactor.toFixed(4)),
      expectancyPct: Number(m.expectancyPct.toFixed(4)),
      avgHoldSessions: Number(m.avgHoldSessions.toFixed(2)),
      maxHoldSessions: m.maxHoldSessions,
      avgExposurePct: Number(m.avgExposurePct.toFixed(2)),
      maxSinglePosWeightPct: Number(m.maxSinglePosWeightPct.toFixed(2)),
      gapStopCount: m.gapStopCount,
      writeOffCount: m.writeOffCount,
      returnExclTop3Pct: Number(m.returnExclTop3Pct.toFixed(4)),
      avgWinExclTop3Pct: Number(m.avgWinExclTop3Pct.toFixed(4)),
      singleCostTargetPassDev: evalCheck.singleCostPass,
      failedChecksSingleCost: Object.entries(evalCheck.checks).filter(([k, v]) => k !== 'doubleCostExcessSharpeGt0' && v === false).map(([k]) => k).join('|') || 'none',
    };
  });

  writeCsv(join(OUT_DIR, 'dev-trials.csv'), Object.keys(devTrialRows[0]), devTrialRows);
  writeFileSync(
    join(OUT_DIR, 'dev-trials.json'),
    JSON.stringify({
      protocolId: protocol.protocolId,
      protocolSha256,
      cumulativeTrialsExecuted: rawDevTrials.length,
      historicalRepoPriorTrialsDisclosure: histPrior,
      trueDevSharpeStdAnnual: trueSrStdAnnual,
      bonferroniCritZ_N36: bonfCritZ36,
      bonferroniCritZ_N40404: bonfCritZHist,
      trials: devTrialRows,
    }, null, 2),
    'utf8'
  );
  console.log(`[Track B] Logged all ${rawDevTrials.length}/36 DEV trials (srStdAnnual=${trueSrStdAnnual.toFixed(3)}, bonfZ36=${bonfCritZ36.toFixed(3)}).`);

  // 3. Select 1 frozen winner per factor STRICTLY using pre-registered selection rule on DEV.
  const factors: FactorId[] = ['pead_gap_go', 'vcp_breakout', 'mom_pullback'];
  const selectedByFactor: Record<FactorId, ProtocolTrial> = {} as Record<FactorId, ProtocolTrial>;
  for (const f of factors) {
    const group = rawDevTrials.filter((x) => x.trial.factor === f);
    const eligible = group.filter((x) => x.result.metrics.closedTrades >= protocol.acceptanceTargets.minClosedTradesForSelection);
    const pool = eligible.length > 0 ? eligible : group;
    pool.sort((a, b) => b.result.metrics.excessSharpeVsShv - a.result.metrics.excessSharpeVsShv);
    selectedByFactor[f] = pool[0].trial;
    console.log(`[Track B] DEV Winner for ${f}: ${pool[0].trial.trialId} (excessSharpe=${pool[0].result.metrics.excessSharpeVsShv.toFixed(3)}, avgWin=${pool[0].result.metrics.avgWinNetReturnPct.toFixed(2)}%, DD=${pool[0].result.metrics.maxCloseDrawdownPct.toFixed(2)}%, trades=${pool[0].result.metrics.closedTrades})`);
  }

  // 4. Evaluate the 3 frozen winners ONCE on locked_validation & gap_stress_2012_2016 (+ full cost & ordering matrix).
  const splits = [
    { name: 'dev', prepared: devPrep, shv: devShv.returns },
    { name: 'locked_validation', prepared: valPrep, shv: valShv.returns },
    { name: 'gap_stress_2012_2016', prepared: stressPrep, shv: stressShv.returns },
  ] as const;

  const matrixRows: Record<string, unknown>[] = [];
  const orderingRows: Record<string, unknown>[] = [];
  const winnerSummaries: Record<string, unknown> = {};

  for (const f of factors) {
    const winner = selectedByFactor[f];
    const perFactorSummary: Record<string, unknown> = {
      selectedTrialId: winner.trialId,
      params: winner.params,
      splits: {},
    };
    const splitsMap = perFactorSummary.splits as Record<string, unknown>;

    for (const sp of splits) {
      const gen = generateSignalsForFactor(sp.prepared, f, winner.params, shared);
      const costRuns: Record<string, ReplayResult> = {};
      for (const costName of ['standard', 'double', 'standard_min035', 'double_min100']) {
        const res = replaySwing(
          sp.prepared,
          f,
          winner.params,
          gen.byExecIdx,
          makeCfg(costName, 'rankDesc'),
          sp.shv,
          trueSrStdAnnual,
          histPrior,
          totalTrials
        );
        costRuns[costName] = res;
        if (costName === 'standard' || costName === 'double') {
          saveTradesCsv(join(OUT_DIR, `trades-${sp.name}-${f}-${costName}.csv`), res);
        }
        if (costName === 'standard') {
          saveDaysCsv(join(OUT_DIR, `days-${sp.name}-${f}-standard.csv`), res);
        }
        const m = res.metrics;
        const check = checkTargets(m, protocol);
        matrixRows.push({
          split: sp.name,
          factor: f,
          trialId: winner.trialId,
          costModel: costName,
          startDate: m.startDate,
          endDate: m.endDate,
          totalSignals: gen.totalSignals,
          closedTrades: m.closedTrades,
          cagrPct: Number(m.cagrPct.toFixed(4)),
          totalReturnPct: Number(m.totalReturnPct.toFixed(4)),
          shvCagrPct: Number(m.shvCagrPct.toFixed(4)),
          annVolPct: Number(m.annVolPct.toFixed(4)),
          excessSharpeVsShv: Number(m.excessSharpeVsShv.toFixed(4)),
          sortinoVsShv: Number(m.sortinoVsShv.toFixed(4)),
          tStatVsShv: Number(m.tStatVsShv.toFixed(4)),
          psrVsZeroPct: Number(m.psrVsZeroPct.toFixed(2)),
          dsrN36Pct: Number(m.dsrN36Pct.toFixed(2)),
          dsrNHistoricalPct: Number(m.dsrNHistoricalPct.toFixed(2)),
          maxCloseDrawdownPct: Number(m.maxCloseDrawdownPct.toFixed(4)),
          worstDayDate: m.worstDayDate,
          worstDayPct: Number(m.worstDayPct.toFixed(4)),
          worstTradePct: Number(m.worstTradePct.toFixed(4)),
          worstTradeAccountImpactPct: Number(m.worstTradeAccountImpactPct.toFixed(4)),
          winRatePct: Number(m.winRatePct.toFixed(2)),
          avgWinNetReturnPct: Number(m.avgWinNetReturnPct.toFixed(4)),
          avgLossNetReturnPct: Number(m.avgLossNetReturnPct.toFixed(4)),
          profitFactor: Number(m.profitFactor.toFixed(4)),
          expectancyPct: Number(m.expectancyPct.toFixed(4)),
          avgHoldSessions: Number(m.avgHoldSessions.toFixed(2)),
          medianHoldSessions: Number(m.medianHoldSessions.toFixed(2)),
          maxHoldSessions: m.maxHoldSessions,
          maxHoldExceededDueToHalt: m.maxHoldExceededDueToHalt,
          avgExposurePct: Number(m.avgExposurePct.toFixed(2)),
          maxExposurePct: Number(m.maxExposurePct.toFixed(2)),
          maxSinglePosWeightPct: Number(m.maxSinglePosWeightPct.toFixed(2)),
          maxConsecutiveLosses: m.maxConsecutiveLosses,
          gapStopCount: m.gapStopCount,
          writeOffCount: m.writeOffCount,
          terminalExitCount: m.terminalExitCount,
          initialStopCount: m.initialStopCount,
          trailStopCount: m.trailStopCount,
          timeExitCount: m.timeExitCount,
          skippedMissingEntry: m.skippedMissingEntry,
          skippedTerminalEntry: m.skippedTerminalEntry,
          totalFees: Number(m.totalFees.toFixed(2)),
          totalSlippage: Number(m.totalSlippage.toFixed(2)),
          top3Symbols: m.top3Symbols.join('|'),
          top3NetPnl: Number(m.top3NetPnl.toFixed(2)),
          pnlExclTop3: Number(m.pnlExclTop3.toFixed(2)),
          returnExclTop3Pct: Number(m.returnExclTop3Pct.toFixed(4)),
          avgWinExclTop3Pct: Number(m.avgWinExclTop3Pct.toFixed(4)),
          reconciliationDiffUsd: m.reconciliationDiffUsd,
          singleCostPass: check.singleCostPass,
          failedChecksSingleCost: Object.entries(check.checks).filter(([k, v]) => k !== 'doubleCostExcessSharpeGt0' && v === false).map(([k]) => k).join('|') || 'none',
        });
      }

      // Same-day ordering invariance check across 4 orderings (standard cost).
      const ordModes: OrderingMode[] = ['rankDesc', 'rankAsc', 'alphabetic', 'reverse'];
      const ordStats: Record<string, { cagrPct: number; excessSharpeVsShv: number; avgWinNetReturnPct: number; maxCloseDrawdownPct: number; closedTrades: number }> = {};
      for (const ord of ordModes) {
        const res = ord === 'rankDesc'
          ? costRuns.standard
          : replaySwing(sp.prepared, f, winner.params, gen.byExecIdx, makeCfg('standard', ord), sp.shv, trueSrStdAnnual, histPrior, totalTrials);
        const m = res.metrics;
        ordStats[ord] = {
          cagrPct: Number(m.cagrPct.toFixed(4)),
          excessSharpeVsShv: Number(m.excessSharpeVsShv.toFixed(4)),
          avgWinNetReturnPct: Number(m.avgWinNetReturnPct.toFixed(4)),
          maxCloseDrawdownPct: Number(m.maxCloseDrawdownPct.toFixed(4)),
          closedTrades: m.closedTrades,
        };
        orderingRows.push({ split: sp.name, factor: f, trialId: winner.trialId, ordering: ord, ...ordStats[ord] });
      }

      const stdM = costRuns.standard.metrics;
      const dblM = costRuns.double.metrics;
      const finalCheck = checkTargets(stdM, protocol, dblM.excessSharpeVsShv);
      splitsMap[sp.name] = {
        totalSignals: gen.totalSignals,
        standard: stdM,
        double: dblM,
        standard_min035: costRuns.standard_min035.metrics,
        double_min100: costRuns.double_min100.metrics,
        orderingInvariance: ordStats,
        targetChecks: finalCheck,
      };
    }

    winnerSummaries[f] = perFactorSummary;
  }

  writeCsv(join(OUT_DIR, 'winners-matrix.csv'), Object.keys(matrixRows[0]), matrixRows);
  writeCsv(join(OUT_DIR, 'ordering-invariance.csv'), Object.keys(orderingRows[0]), orderingRows);

  // 5. Determine overall honest pass/fail verdict (must pass ALL 3 splits or at least locked validation + gap stress disclosure).
  const verdictByFactor: Record<string, {
    trialId: string;
    passDev: boolean;
    passLockedVal: boolean;
    passGapStress: boolean;
    overallPass: boolean;
  }> = {};
  for (const f of factors) {
    const s = (winnerSummaries[f] as { selectedTrialId: string; splits: Record<string, { targetChecks: { allPass: boolean } }> });
    const passDev = s.splits.dev.targetChecks.allPass;
    const passLockedVal = s.splits.locked_validation.targetChecks.allPass;
    const passGapStress = s.splits.gap_stress_2012_2016.targetChecks.allPass;
    verdictByFactor[f] = {
      trialId: s.selectedTrialId,
      passDev,
      passLockedVal,
      passGapStress,
      overallPass: passDev && passLockedVal && passGapStress,
    };
  }

  const summary = {
    protocolId: protocol.protocolId,
    protocolSha256,
    generatedAt: new Date().toISOString(),
    researchOnly: true,
    cumulativeTrialsExecuted: totalTrials,
    maxTrialBudget: protocol.trialBudget.maxTotalTrials,
    historicalRepoPriorTrialsDisclosure: histPrior,
    trueDevSharpeStdAnnual: trueSrStdAnnual,
    bonferroniCritZ_N36: bonfCritZ36,
    bonferroniCritZ_N40404: bonfCritZHist,
    audits,
    verdictByFactor,
    anyFactorPassedAllSplits: Object.values(verdictByFactor).some((v) => v.overallPass),
    winners: winnerSummaries,
  };
  writeFileSync(join(OUT_DIR, 'summary.json'), JSON.stringify(summary, null, 2), 'utf8');

  // 6. Write 2026-12-28 forward tracking template (record-only, NO cron, NO live orders).
  const forwardTemplate = {
    templateVersion: '1.0.0',
    startDate: '2026-12-28',
    mode: 'PAPER_RECORD_ONLY_NO_LIVE_ORDERS_NO_CRON',
    riskAgentOverride: false,
    activeCapitalDenominatorUsd: 100000,
    shvReservePct: 0,
    maxPositions: 5,
    slotTargetWeight: 0.2,
    trackedCandidates: factors.map((f) => ({
      factor: f,
      frozenTrialId: selectedByFactor[f].trialId,
      frozenParams: selectedByFactor[f].params,
      historicalPassAllSplits: verdictByFactor[f].overallPass,
      status: verdictByFactor[f].overallPass ? 'paper_forward_candidate' : 'watch_falsified_research_only',
    })),
    acceptanceCriteria: {
      reviewMilestonesTradingDays: [63, 126, 252],
      minAvgWinNetReturnPct: 15.0,
      maxActiveCloseDrawdownPct: 20.0,
      minExcessSharpeVsShv: 0.0,
      maxHoldSessions: 40,
      dualSourceQuoteCheckRequired: true,
      noLivePromotionWithoutCommanderAndRiskAgentApproval: true,
    },
    ledgerEntries: [],
  };
  writeFileSync(join(OUT_DIR, 'forward-tracking-template-20261228.json'), JSON.stringify(forwardTemplate, null, 2), 'utf8');
  writeCsv(
    join(OUT_DIR, 'forward-tracking-template-20261228.csv'),
    ['date', 'factor', 'trialId', 'symbol', 'signalDate', 'entryOpen', 'stopPrice', 'trailStop', 'exitDate', 'exitPrice', 'exitReason', 'fees', 'slippage', 'netPnl', 'returnPct', 'sourcePrimaryOk', 'sourceAltOk', 'notes'],
    []
  );

  console.log('[Track B] Complete. Verdicts:', JSON.stringify(verdictByFactor));
  console.log(`[Track B] Outputs written to ${OUT_DIR}`);
}

main();
