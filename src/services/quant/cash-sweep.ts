/**
 * Low-friction cash sweep accounting layer decoupled from signal generation and equity execution.
 *
 * Unlike legacy SHV ETF settlement (`cashSweep: true` in MomentumRules), this overlay accrues
 * daily compounded interest at `max(0, Rf - spreadBps/100)` using lagged H.15 3M T-bill yields
 * without blocking equity buys, charging stock 5bp + $5 + 5bp slippage, or imposing T+3/T+2/T+1 lockup.
 *
 * Pure 0%-cash strategy curves and swept curves are always preserved side by side with zero signal drift.
 */
import { createHash } from 'crypto';
import { readFile } from 'fs/promises';
import path from 'path';
import { laggedRates, RATE_FILE, RATE_HASH, type RateQuote } from './momentum-cash';
import type { BacktestRunRecord } from './backtest-registry';
import type { MomentumDay } from './weekly-momentum';

export const DEFAULT_SWEEP_SPREAD_BPS = 35;
export const SWEEP_SPREAD_SENSITIVITY_BPS = [0, 35, 50] as const;

export interface SweepCredit {
  date: string;
  asOf: string;
  yieldPct: number;
  netYieldPct: number;
  days: number;
  spreadBps: number;
  baseCash: number;
  priorAccrued: number;
  amount: number;
  cumulativeInterest: number;
}

export interface SweepPoint {
  date: string;
  equity: number;
  positions?: number;
}

export interface CashSweepOverlayResult {
  spreadBps: number;
  pureCurve: SweepPoint[];
  sweptCurve: SweepPoint[];
  interestLedger: SweepCredit[];
  totalInterest: number;
  avgIdleCashPct: number;
}

export interface DailyCashRecord {
  date: string;
  idleCash: number;
  receivable: number;
  equity: number;
}

/** Daily compounding cash sweep accrual ledger isolated from trading cash. */
export class CashSweepLedger {
  readonly ledger: SweepCredit[] = [];
  private accrued = 0;

  constructor(readonly spreadBps: number = DEFAULT_SWEEP_SPREAD_BPS) {
    if (!Number.isFinite(spreadBps) || spreadBps < 0 || spreadBps > 500) {
      throw new RangeError(`Invalid cash sweep spreadBps: ${spreadBps}`);
    }
  }

  get cumulativeInterest(): number {
    return this.accrued;
  }

  step(day: Pick<MomentumDay, 'date' | 'cashRate'>, idleCash: number): {
    dailyAmount: number;
    cumulativeInterest: number;
  } {
    if (!Number.isFinite(idleCash) || idleCash < -1e-4) {
      throw new RangeError(`Invalid idle cash on ${day.date}: ${idleCash}`);
    }
    const rate = day.cashRate;
    if (!rate) {
      return { dailyAmount: 0, cumulativeInterest: this.accrued };
    }
    if (!rate.asOf || !(rate.asOf < day.date)) {
      throw new Error(`Non-lagged or future cashRate on ${day.date}: asOf=${rate.asOf}`);
    }
    const baseCash = Math.max(0, idleCash);
    const priorAccrued = this.accrued;
    const netYieldPct = Math.max(0, rate.yieldPct - this.spreadBps / 100);
    const dailyAmount = (baseCash + priorAccrued) * netYieldPct * rate.days / 36500;
    this.accrued += dailyAmount;
    this.ledger.push({
      date: day.date,
      asOf: rate.asOf,
      yieldPct: rate.yieldPct,
      netYieldPct,
      days: rate.days,
      spreadBps: this.spreadBps,
      baseCash,
      priorAccrued,
      amount: dailyAmount,
      cumulativeInterest: this.accrued,
    });
    return { dailyAmount, cumulativeInterest: this.accrued };
  }
}

/** Apply daily compounded low-friction cash sweep onto an existing 0%-cash equity curve. */
export function applyCashSweepOverlay(
  pureCurve: SweepPoint[],
  idleCashSeries: number[],
  rates: Array<RateQuote | undefined>,
  spreadBps: number = DEFAULT_SWEEP_SPREAD_BPS,
): CashSweepOverlayResult {
  if (pureCurve.length === 0) {
    throw new RangeError('Empty equity curve');
  }
  if (pureCurve.length !== idleCashSeries.length || pureCurve.length !== rates.length) {
    throw new RangeError('Aligned equity curve, idle cash series, and rate series must share the same length');
  }
  const ledger = new CashSweepLedger(spreadBps);
  const sweptCurve: SweepPoint[] = [];
  let cashWeightSum = 0;

  for (let i = 0; i < pureCurve.length; i++) {
    const p = pureCurve[i];
    const idleCash = Math.max(0, idleCashSeries[i]);
    if (i > 0) {
      // Accrue on prior-close idle cash over the elapsed calendar interval to current close.
      ledger.step({ date: p.date, cashRate: rates[i] }, idleCashSeries[i - 1]);
    }
    cashWeightSum += p.equity > 0 ? idleCash / p.equity : 0;
    sweptCurve.push({
      date: p.date,
      equity: p.equity + ledger.cumulativeInterest,
      positions: p.positions,
    });
  }

  return {
    spreadBps,
    pureCurve: pureCurve.map((p) => ({ ...p })),
    sweptCurve,
    interestLedger: ledger.ledger,
    totalInterest: ledger.cumulativeInterest,
    avgIdleCashPct: (100 * cashWeightSum) / pureCurve.length,
  };
}

/** Load verified H.15 3-month Treasury quotes and align lagged RateQuotes to trading dates. */
export async function loadH15RatesForDates(
  dates: string[],
  repoRoot: string = process.cwd(),
): Promise<Array<RateQuote | undefined>> {
  const file = await readFile(path.join(repoRoot, 'public/data', RATE_FILE));
  if (createHash('sha256').update(file).digest('hex') !== RATE_HASH) {
    throw new Error(`H.15 rate file hash mismatch: expected ${RATE_HASH}`);
  }
  const [header, ...lines] = file.toString('utf8').trim().split(/\r?\n/);
  if (header !== 'date,RIFLGFCM03_N.B') {
    throw new Error(`Unexpected H.15 header: ${header}`);
  }
  const rows = lines.map((row) => {
    const [date, pct] = row.split(',');
    return { date, yieldPct: pct ? Number(pct) : NaN };
  });
  return laggedRates(dates, rows);
}

/**
 * Reconstruct approximate daily end-of-day idle cash from a persisted BacktestRunRecord
 * using trade ledger cash flows and settled dividend payouts (`payable <= date`).
 *
 * Note: small merger-receivable timing gaps (~0.3pp avg cash ratio) are documented in
 * `docs/long-term-next-step-plan-20261228.md`.
 */
export function reconstructIdleCashFromRun(record: Pick<BacktestRunRecord, 'initialCapital' | 'equityCurve' | 'trades' | 'incomeLedger'>): {
  idleCashSeries: number[];
  avgIdleCashPct: number;
} {
  const tradeDeltaByDate = new Map<string, number>();
  for (const t of record.trades) {
    const date = new Date(t.timestamp * 1000).toISOString().slice(0, 10);
    const delta = t.side === 'buy'
      ? -(t.quantity * t.fillPrice + t.commission)
      : (t.quantity * t.fillPrice - t.commission);
    tradeDeltaByDate.set(date, (tradeDeltaByDate.get(date) ?? 0) + delta);
  }

  const divDeltaByDate = new Map<string, number>();
  for (const inc of record.incomeLedger ?? []) {
    divDeltaByDate.set(inc.payable, (divDeltaByDate.get(inc.payable) ?? 0) + inc.net);
  }

  const pendingDivDates = Array.from(divDeltaByDate.keys()).sort();
  let divCursor = 0;
  let cash = record.initialCapital;
  const idleCashSeries: number[] = [];
  let weightSum = 0;

  for (const p of record.equityCurve) {
    cash += tradeDeltaByDate.get(p.date) ?? 0;
    while (divCursor < pendingDivDates.length && pendingDivDates[divCursor] <= p.date) {
      cash += divDeltaByDate.get(pendingDivDates[divCursor]) ?? 0;
      divCursor++;
    }
    const clamped = Math.max(0, cash);
    idleCashSeries.push(clamped);
    weightSum += p.equity > 0 ? clamped / p.equity : 0;
  }

  return {
    idleCashSeries,
    avgIdleCashPct: record.equityCurve.length ? (100 * weightSum) / record.equityCurve.length : 0,
  };
}
