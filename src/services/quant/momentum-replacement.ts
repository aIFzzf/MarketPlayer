import type { MomentumDay } from './weekly-momentum';

/** A single trailing quarter. Prices and dividends are in the same split-adjusted units.
 * Missing observations disqualify an exchange, including any truncated warmup. */
export function quarterReturn(days: readonly MomentumDay[], end: number, symbol: string) {
  if (end < 63) return undefined;
  let previous = days[end - 63].bars.get(symbol)?.close;
  let wealth = 1;
  for (let i = end - 62; i <= end; ++i) {
    const current = days[i].bars.get(symbol)?.close;
    if (!previous || !current || previous <= 0 || current <= 0) return undefined;
    wealth *= (current + (days[i].distributions?.get(symbol)?.perShare ?? 0)) / previous;
    previous = current;
  }
  return Number.isFinite(wealth) ? wealth - 1 : undefined;
}

/** Only the first uncovered order may trigger a sale. A cheap fallback is never
 * selected based on next morning's opening gap. */
export function marginalOrder(cash: number, orders: {symbol: string; cost: number}[]) {
  for (const order of orders) {
    if (order.cost <= 0) continue;
    cash -= order.cost;
    if (cash < 0) return {symbol: order.symbol, deficit: -cash, buffer: order.cost * .01};
  }
  return undefined;
}

/** Annualized 63-session price volatility. Missing history cannot fund a risk increase. */
export function trailingVol(days: readonly MomentumDay[], end: number, symbol: string) {
  if (end < 63) return undefined;
  const price=(i:number)=>symbol==='SPY.US' ? days[i].spy.close : days[i].bars.get(symbol)?.close;
  let previous = price(end-63);
  let mean=0, squares=0;
  for (let j=1; j<=63; ++j) {
    const close=price(end-63+j);
    if (!previous || !close || previous<=0 || close<=0) return undefined;
    const r=close/previous-1, delta=r-mean;
    mean+=delta/j;
    squares+=delta*(r-mean);
    previous=close;
  }
  return Math.sqrt(252*squares/62);
}

/**
 * Flag indicating that the legacy HTU-era `allowSwitch(stockReturn, fundReturn, friction)`
 * trailing-return-vs-friction rule (which passed 25/25 in H18 and 27/27 in H20) is permanently
 * deprecated and must not be reused in future strategies or frozen HG/H1 baselines.
 */
export const ALLOW_SWITCH_LEGACY_DEPRECATED = true;

/**
 * Guard ensuring frozen HG/H1 baselines never enable defensive-fund release/switch flags.
 */
export function assertFrozenBaselineNoSwitch(
  rules: { releaseFunds?: boolean; marginalRelease?: boolean; leaderRelease?: boolean },
  strategyLabel: string,
): void {
  if (rules.releaseFunds || rules.marginalRelease || rules.leaderRelease) {
    throw new Error(`Frozen baseline ${strategyLabel} forbids releaseFunds/marginalRelease/leaderRelease flags`);
  }
}

/** Compare standalone volatility risk of the whole planned order against a standard SPY seat.
 * Isolated to archived/diagnostic H30 (`leaderRelease`); never used by frozen HG/H1. */
export function withinSeatVolatilityBudget(
  orderWeight: number,
  seatWeight: number,
  stockVol?: number,
  marketVol?: number,
): boolean {
  return stockVol !== undefined && marketVol !== undefined &&
    [orderWeight, seatWeight, stockVol, marketVol].every(v => Number.isFinite(v) && v > 0) &&
    orderWeight * stockVol <= seatWeight * marketVol;
}

/**
 * @deprecated Legacy `allowSwitch` name retained solely for backwards compatibility with
 * archived H30 (`leaderRelease`) and `tests/ht-replacement.test.ts`.
 * The earlier H18/H20 trailing-return-vs-friction formulation was a 100% pass-through no-op.
 * Use {@link withinSeatVolatilityBudget} for any isolated diagnostic check; frozen HG/H1 never call this.
 */
export function allowSwitch(orderWeight:number, seatWeight:number, stockVol?:number, marketVol?:number) {
  return withinSeatVolatilityBudget(orderWeight, seatWeight, stockVol, marketVol);
}

/** An unfunded whole order is skipped. Lower-priority affordable orders still reserve cash. */
export function remainingAfterOrders(cash:number, costs:number[]) {
  for(const cost of costs) if(cost>0 && cost<=cash)cash-=cost;
  return cash;
}

export function halveInRange(state: NonNullable<MomentumDay['week']>['exitMarket'], weakOnly: boolean) {
  if (!state || !Number.isFinite(state.quarter)) throw Error('No SPY state');
  return state.crossings >= 3 && !(state.weakWeeks >= 2 && state.quarter <= 0) && (!weakOnly || state.quarter <= 0);
}
