/**
 * Forward Paper Double-Ledger Tracking Scaffold (effective 2026-12-28).
 *
 * Strictly record-only:
 * - NO cron activation (`cronEnabled: false`)
 * - NO live broker order execution (`liveOrdersEnabled: false`)
 * - Tracks isolated parallel accounts:
 *   1. `HG` (0% cash pure control + `cashSweep Rf-35bp` overlay)
 *   2. `H1` (0% cash pure control + `cashSweep Rf-35bp` overlay)
 *   3. `balanced-20spy-80h1` (`20% SPY TR + 80% H1 + cashSweep Rf-35bp`, both strict month-end & ±5% drift band)
 * - Includes dual-source quote verification placeholder per trading date.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import path from 'path';
import { BALANCED_TEMPLATE } from './balanced-portfolio';
import { DEFAULT_SWEEP_SPREAD_BPS } from './cash-sweep';

export const FORWARD_LEDGER_VERSION = 1;
export const FORWARD_START_DATE = '2026-12-28';
export const DEFAULT_FORWARD_LEDGER_PATH = path.join(
  process.cwd(),
  'reports/long-term-track-a/forward-ledger.json',
);

export type LedgerAccountId = 'HG' | 'H1' | 'balanced-20spy-80h1';
export type DualSourceStatus = 'pending_secondary' | 'verified' | 'mismatch';

export interface ForwardSignalRecord {
  accountId: LedgerAccountId;
  symbol: string;
  action: 'buy' | 'sell' | 'trim' | 'hold' | 'skip';
  reason: string;
  targetWeightPct?: number;
  plannedQty?: number;
}

export interface ForwardSimulatedFill {
  accountId: LedgerAccountId;
  symbol: string;
  side: 'buy' | 'sell';
  quantity: number;
  referenceOpen: number;
  fillPrice: number;
  commission: number;
  slippageBps: number;
  realizedPnl?: number;
}

export interface ForwardDividendRecord {
  accountId: LedgerAccountId;
  symbol: string;
  exDate: string;
  payableDate: string;
  perShare: number;
  quantity: number;
  netAmount: number;
  status: 'accrued' | 'settled';
}

export interface ForwardCashSweepAccrual {
  accountId: LedgerAccountId;
  asOfRateDate: string;
  yieldPct: number;
  spreadBps: number;
  days: number;
  baseCash: number;
  amount: number;
  cumulativeInterest: number;
}

export interface DualSourceQuoteCheck {
  primarySource: string;
  secondarySource: string;
  symbolsChecked: string[];
  maxAbsDiffPct: number | null;
  status: DualSourceStatus;
  checkedAt: string | null;
  notes?: string;
}

export interface AccountSnapshot {
  cash: number;
  positions: Record<string, { quantity: number; close: number }>;
  receivables: number;
  pureNav: number;
  sweepCumulativeInterest: number;
  sweptNav: number;
}

export interface ForwardDailyEntry {
  date: string;
  recordedAt: string;
  isMonthEnd: boolean;
  rebalanceTriggeredStrict: boolean;
  rebalanceTriggeredDriftBand: boolean;
  signals: ForwardSignalRecord[];
  fills: ForwardSimulatedFill[];
  dividends: ForwardDividendRecord[];
  cashSweepAccruals: ForwardCashSweepAccrual[];
  dualSourceCheck: DualSourceQuoteCheck;
  snapshots: Record<LedgerAccountId, AccountSnapshot>;
  anomalies: string[];
}

export interface ForwardAnchorSource {
  cutoff: string;
  nextSession: string;
  protocolHash: string;
  accounts: {
    HG: { cash: number; nav: number; positions: Record<string, { close: number; quantity: number }>; run: string; sha256: string };
    H1: { cash: number; nav: number; positions: Record<string, { close: number; quantity: number }>; run: string; sha256: string };
  };
}

export interface ForwardPaperLedgerFile {
  schemaVersion: typeof FORWARD_LEDGER_VERSION;
  executionMode: 'paper_record_only';
  cronEnabled: false;
  liveOrdersEnabled: false;
  template: typeof BALANCED_TEMPLATE;
  cashSpreadBps: number;
  anchorCutoff: string;
  forwardStartDate: string;
  protocolHash: string;
  anchorRuns: {
    HG: { run: string; sha256: string };
    H1: { run: string; sha256: string };
  };
  initialSnapshots: Record<LedgerAccountId, AccountSnapshot>;
  entries: ForwardDailyEntry[];
  updatedAt: string;
}

/** Seed a fresh record-only forward ledger from `forward-start.json` (2026-12-24 anchor). */
export function seedForwardLedgerFromAnchor(
  anchor: ForwardAnchorSource,
  cashSpreadBps: number = DEFAULT_SWEEP_SPREAD_BPS,
): ForwardPaperLedgerFile {
  const hgPos = Object.fromEntries(
    Object.entries(anchor.accounts.HG.positions).map(([sym, p]) => [sym, { quantity: p.quantity, close: p.close }]),
  );
  const h1Pos = Object.fromEntries(
    Object.entries(anchor.accounts.H1.positions).map(([sym, p]) => [sym, { quantity: p.quantity, close: p.close }]),
  );
  const balancedNav = anchor.accounts.H1.nav;
  const balancedSpyAlloc = balancedNav * BALANCED_TEMPLATE.spyWeight;
  const balancedH1Alloc = balancedNav * BALANCED_TEMPLATE.h1Weight;

  return {
    schemaVersion: FORWARD_LEDGER_VERSION,
    executionMode: 'paper_record_only',
    cronEnabled: false,
    liveOrdersEnabled: false,
    template: BALANCED_TEMPLATE,
    cashSpreadBps,
    anchorCutoff: anchor.cutoff,
    forwardStartDate: anchor.nextSession,
    protocolHash: anchor.protocolHash,
    anchorRuns: {
      HG: { run: anchor.accounts.HG.run, sha256: anchor.accounts.HG.sha256 },
      H1: { run: anchor.accounts.H1.run, sha256: anchor.accounts.H1.sha256 },
    },
    initialSnapshots: {
      HG: {
        cash: anchor.accounts.HG.cash,
        positions: hgPos,
        receivables: 0,
        pureNav: anchor.accounts.HG.nav,
        sweepCumulativeInterest: 0,
        sweptNav: anchor.accounts.HG.nav,
      },
      H1: {
        cash: anchor.accounts.H1.cash,
        positions: h1Pos,
        receivables: 0,
        pureNav: anchor.accounts.H1.nav,
        sweepCumulativeInterest: 0,
        sweptNav: anchor.accounts.H1.nav,
      },
      'balanced-20spy-80h1': {
        cash: balancedSpyAlloc + anchor.accounts.H1.cash * BALANCED_TEMPLATE.h1Weight,
        positions: {
          'SPY.US': { quantity: 0, close: 0 }, // Populated on first forward close (2026-12-28)
          ...Object.fromEntries(
            Object.entries(h1Pos).map(([sym, p]) => [sym, { quantity: p.quantity * BALANCED_TEMPLATE.h1Weight, close: p.close }]),
          ),
        },
        receivables: 0,
        pureNav: balancedSpyAlloc + balancedH1Alloc,
        sweepCumulativeInterest: 0,
        sweptNav: balancedSpyAlloc + balancedH1Alloc,
      },
    },
    entries: [],
    updatedAt: new Date().toISOString(),
  };
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function assertIsoDate(value: string, label: string): void {
  if (!ISO_DATE_RE.test(value) || Number.isNaN(Date.parse(value + 'T00:00:00Z'))) {
    throw new RangeError(`Invalid ${label} date: ${value}`);
  }
}

/** Validate safety invariants before persisting any forward ledger file. */
export function assertRecordOnlySafety(ledger: ForwardPaperLedgerFile): void {
  if (ledger.executionMode !== 'paper_record_only') {
    throw new Error(`Forbidden executionMode: ${String(ledger.executionMode)}`);
  }
  if (ledger.cronEnabled !== false) {
    throw new Error('Forward ledger scaffold forbids cron activation');
  }
  if (ledger.liveOrdersEnabled !== false) {
    throw new Error('Forward ledger scaffold forbids live broker orders');
  }
  assertIsoDate(ledger.forwardStartDate, 'forwardStartDate');
  const seen = new Set<string>();
  let prev = '';
  for (const entry of ledger.entries) {
    assertIsoDate(entry.date, 'entry.date');
    if (entry.date < ledger.forwardStartDate) {
      throw new RangeError(`Backdated entry ${entry.date} before forwardStartDate ${ledger.forwardStartDate}`);
    }
    if (seen.has(entry.date)) {
      throw new Error(`Duplicate forward entry for date ${entry.date}`);
    }
    if (prev && entry.date <= prev) {
      throw new RangeError(`Entries must be strictly chronological: ${entry.date} <= ${prev}`);
    }
    seen.add(entry.date);
    prev = entry.date;
  }
}

/** Load forward ledger JSON from disk. */
export function loadForwardLedger(filePath: string = DEFAULT_FORWARD_LEDGER_PATH): ForwardPaperLedgerFile {
  if (!existsSync(filePath)) {
    throw new Error(`Forward ledger not found: ${filePath}`);
  }
  const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as ForwardPaperLedgerFile;
  assertRecordOnlySafety(parsed);
  return parsed;
}

/** Atomically write forward ledger JSON to disk. */
export function saveForwardLedger(
  ledger: ForwardPaperLedgerFile,
  filePath: string = DEFAULT_FORWARD_LEDGER_PATH,
): void {
  assertRecordOnlySafety(ledger);
  ledger.updatedAt = new Date().toISOString();
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmpPath, JSON.stringify(ledger, null, 2) + '\n', 'utf8');
  renameSync(tmpPath, filePath);
}

/** Append a daily forward entry with strict forward-date and idempotency guards. */
export function appendForwardDailyEntry(
  ledger: ForwardPaperLedgerFile,
  entry: ForwardDailyEntry,
): ForwardPaperLedgerFile {
  assertRecordOnlySafety(ledger);
  assertIsoDate(entry.date, 'entry.date');
  if (entry.date < ledger.forwardStartDate) {
    throw new RangeError(`Cannot record backdated entry ${entry.date} before forwardStartDate ${ledger.forwardStartDate}`);
  }
  if (ledger.entries.some((e) => e.date === entry.date)) {
    throw new Error(`Duplicate forward entry for date ${entry.date}`);
  }
  const last = ledger.entries[ledger.entries.length - 1];
  if (last && entry.date <= last.date) {
    throw new RangeError(`Entries must be strictly chronological: ${entry.date} <= ${last.date}`);
  }
  return {
    ...ledger,
    entries: [...ledger.entries, entry],
    updatedAt: new Date().toISOString(),
  };
}

/** Update dual-source quote verification status for an existing daily entry. */
export function updateDualSourceCheck(
  ledger: ForwardPaperLedgerFile,
  date: string,
  check: DualSourceQuoteCheck,
): ForwardPaperLedgerFile {
  assertRecordOnlySafety(ledger);
  const idx = ledger.entries.findIndex((e) => e.date === date);
  if (idx < 0) {
    throw new Error(`Forward entry not found for date ${date}`);
  }
  const nextEntries = [...ledger.entries];
  nextEntries[idx] = {
    ...nextEntries[idx],
    dualSourceCheck: { ...check },
  };
  return {
    ...ledger,
    entries: nextEntries,
    updatedAt: new Date().toISOString(),
  };
}
