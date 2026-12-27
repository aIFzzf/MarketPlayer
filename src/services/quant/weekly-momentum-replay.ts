import { expandable, liquidityOrder, restoreUnits } from './momentum-utilization';
import { gainSale, breadthSignal } from './momentum-management';
import { leader, weakest, upgrade, mayWait } from './momentum-seats';
import { allowSwitch, remainingAfterOrders, trailingVol, halveInRange, marginalOrder, quarterReturn } from './momentum-replacement';
import { riskTargets, sourceShares } from './momentum-contributions';
import { weeklyExitAction } from './weekly-exit';
import type { BacktestSignal } from './backtest-registry';
import { InMemoryPaperAccountStore, PaperTrader } from './paper-trader';
import { diversifyOrder, allocateCash, basketExposure, combinedExposure, RankedEntry, RollingGains, RollingWeights } from './momentum-diversify';
import { indexEntry } from './momentum-eligibility';
import { defensiveSignal } from './momentum-volatility';
import { CashSensitivity } from './momentum-cash';
import { CashSweepLedger, type DailyCashRecord, type SweepPoint } from './cash-sweep';
import { IncomeBook } from './momentum-income';
import { checkReserve, cashFundReturn, TREASURY_CASH_ETF, fundGroup, eligibleFund, fundStrength, reserveTarget, pauseFund, rankedFunds } from './momentum-reserves';
import { entryScore, entryStopPct, entryWeight, makeCorrelationReader, MomentumDay, MomentumRules, MomentumSnapshot,
  positiveMonths, sectorReference, sizingVolatility, stockVol, volatilityCap } from './weekly-momentum';

export const MOMENTUM_CAPITAL = 100000;
export const MAX_HOLDINGS = 10;
const round = (n: number) => +n.toFixed(2);

/** Reconcile orders expressed in split-normalized units to shares tradable on this date. */
export function floorToLot(units: number, lot: number) {
  if (!Number.isFinite(units) || !(lot > 0 && Number.isFinite(lot))) throw new RangeError('Invalid lot or quantity');
  return Math.max(0, Math.floor(units / lot + 1e-10) * lot);
}

/** Ordinary splits adjust open orders. Distributed securities are liquidated separately, not reinvested. */
export function carryShares(day: MomentumDay, symbol: string, units: number) {
  const event = day.actions?.get(symbol);
  if (!event) return units;
  return floorToLot(event.distribution ? units / event.ratio : units, day.lots?.get(symbol) ?? 1);
}

export function defensiveFactor(defense: MomentumRules['defense'], marketStrong: boolean, drawdownPct: number) {
  if (!defense || (defense.weakMarket && marketStrong) ||
      (defense.drawdownPct !== undefined && drawdownPct < defense.drawdownPct)) return 1;
  return defense.factor;
}

export function realizedScaling(curve: { equity: number }[],
  rule: { days: number; targetPct: number; squared?: boolean; entryOnly?: boolean }) {
  const n = rule.days;
  if (!(rule.targetPct > 0 && rule.targetPct < 100 && Number.isInteger(n) && n >= 2)) {
    throw new RangeError('Invalid equity volatility budget');
  }
  if (curve.length <= n) return { volPct: undefined, factor: 1 };
  let sum = 0, squares = 0;
  for (let i = curve.length - n; i < curve.length; i++) {
    const r = curve[i].equity / curve[i - 1].equity - 1;
    sum += r;
    squares += r * r;
  }
  const volPct = 100 * Math.sqrt(252 * Math.max(0, squares - sum * sum / n) / (n - 1));
  if (!Number.isFinite(volPct)) throw new Error('Invalid equity history');
  const scale = volPct > rule.targetPct ? rule.targetPct / volPct : 1;
  return { volPct, factor: rule.squared ? scale * scale : scale };
}

export function realizedCut(day: MomentumDay, curve: { equity: number }[],
  rule?: NonNullable<MomentumRules['marketBrake']>['realized']): number {
  if (!rule || curve.length <= rule.days) return 1;
  if (rule.below) {
    const average = day.marketRisk?.[`sma${rule.below}`];
    if (!average || !Number.isFinite(average)) throw new Error('Missing index close filter');
    if (day.spy.close >= average) return 1;
  }
  const metric = (n: number) => {
    if (!rule.measure) return realizedScaling(curve, { days: n, targetPct: rule.volPct }).volPct;
    if (curve.length <= n) return undefined;
    // Center at zero to detect consecutive losses of similar size. Normalize the downside
    // second moment to a full-variance scale under a symmetric zero-mean reference.
    const weighted = rule.measure === 'weighted' || rule.measure === 'weightedLoss';
    const lossOnly = rule.measure === 'loss' || rule.measure === 'weightedLoss';
    const decay = weighted ? 2 ** (-3 / n) : 1;
    let squares = 0, sum = 0;
    for (let i = curve.length - n; i < curve.length; i++) {
      const change = curve[i].equity / curve[i - 1].equity - 1;
      squares = squares * decay + (lossOnly ? 2 * Math.min(0, change) ** 2 : change ** 2);
      sum = sum * decay + 1;
    }
    if (!Number.isFinite(squares)) throw new Error('Invalid equity history');
    return 100 * Math.sqrt(252 * squares / sum);
  };
  const vol = metric(rule.days)!;
  if (vol < rule.volPct) return 1;
  if (rule.rising) {
    const longer = metric(rule.days * 3);
    if (longer === undefined || vol <= longer) return 1;
  }
  return rule.factor;
}

function accountRisk(day: MomentumDay, portfolio: NonNullable<MomentumRules['marketBrake']>['portfolio'], curve: { equity: number }[]) {
  if (portfolio) {
    if (portfolio.below) {
      const average = day.marketRisk?.[`sma${portfolio.below}`];
      if (!average || !Number.isFinite(average)) throw new RangeError('Missing SPY warning average');
      if (day.spy.close >= average) return false;
    }
    const current = curve[curve.length - 1].equity;
    let peak = current;
    for (let i = Math.max(0, curve.length - portfolio.days); i < curve.length; i++) peak = Math.max(peak, curve[i].equity);
    if (100 * (peak - current) / peak >= portfolio.dropPct) {
      if (!portfolio.volPct) return true;
      const n = portfolio.days;
      if (curve.length > n) {
        let sum = 0, squares = 0;
        for (let i = curve.length - n; i < curve.length; i++) {
          const ret = curve[i].equity / curve[i - 1].equity - 1;
          sum += ret;
          squares += ret * ret;
        }
        const vol = Math.sqrt(252 * Math.max(0, squares - sum * sum / n) / (n - 1));
        if (vol * 100 >= portfolio.volPct) return true;
      }
    }
  }
  return false;
}

function marketRisk(day: MomentumDay, brake: NonNullable<MomentumRules['marketBrake']>) {
  if (brake.shock) {
    const recent = day.marketRisk?.returnsPct?.[brake.shock.days];
    if (recent === undefined || !Number.isFinite(recent)) throw new RangeError('Missing SPY shock return');
    if (recent <= -brake.shock.dropPct) return true;
  }
  if (!brake.dropPct && !brake.volPct && !brake.below) return false;
  const r = day.marketRisk;
  if (!r) throw new RangeError('SPY risk indicators need 200 days of history');
  const n = brake.volDays ?? 21;
  const vol = brake.volMode ? r[brake.volMode]?.[n] : n === 21 ? r.volPct : r.volByDays?.[n];
  if (!Number.isFinite(vol)) throw new RangeError('Missing SPY volatility');
  if (brake.below) {
    const average = r[`sma${brake.below}`];
    if (!average || !Number.isFinite(average)) throw new RangeError('Missing SPY moving average');
    if (day.spy.close >= average * (1 - (brake.bufferPct ?? 0) / 100)) return false;
  }
  return r.dropPct >= (brake.dropPct ?? 0) && vol! >= (brake.volPct ?? 0);
}

function signalFor(s: MomentumSnapshot, score: number, date: string): BacktestSignal {
  const marker = s.node ? s.node.label + ' 回踩金叉' : s.recovery ? '均线回踩金叉' : '趋势延续';
  return { symbol: s.symbol, date, marker, action: 'pending', fields: {
    入场依据: marker, 收盘: round(s.close), 排序分: round(score), '6−1 月动量%': round(s.mom6 * 100),
    '12−1 月动量%': round(s.mom12 * 100), '63 日上涨量占比%': round(s.upShare * 100),
    回调缩量: s.contraction ? '是' : '否', 峰上且集中: s.chip ? '是' : '否',
    周柱: round(s.histogram), 周EMA20: round(s.ema20), 周EMA120: round(s.ema120),
  }, levels: [
    { label: '入场周 EMA20', price: s.ema20, color: '#82adff', style: 2 },
    ...(s.node ? [{ label: s.node.label, price: s.node.price, color: '#f5c368' }] : []),
  ] };
}

/** Daily emergency gate takes precedence over the weekly spending ceiling. */
export function equityBrake(close:number, average:number) {
  if (!(average>0 && close>0)) throw Error('Missing long market trend');
  return close<average ? 0 : .25;
}

export function stockBudget(r:NonNullable<MomentumRules['dynamicStocks']>, previous:number,
  strong:boolean, breadth:number, blocked:boolean) {
  if (!(r.normalPct<=100 && r.normalPct>r.recoveryPct && r.recoveryPct>0 &&
    Number.isInteger(r.confirmWeeks) && r.confirmWeeks>0 && breadth>=0 && breadth<=1)) throw Error('Invalid stock budget');
  const streak=strong && breadth>=.5 && !blocked ? previous+1 : 0;
  return {streak, limit:(streak>=r.confirmWeeks?r.normalPct:r.recoveryPct)/100};
}

/** 与在线账户隔离。每个标的一次建仓，可分次减仓，成交、止损和费用全部交给 PaperTrader。 */
/** US ETF sale proceeds. Index offsets approximate business days by observed sessions. */
export function sweepLag(tradeDate:string) {
  return tradeDate<'2017-09-05' ? 3 : tradeDate<'2024-05-28' ? 2 : 1;
}

export async function replayMomentum(days: MomentumDay[], rules: MomentumRules,
  costs: number | { commissionBps: number; slippageBps: number; minimumCommission?: number } = 5,
  correlation?: ReturnType<typeof makeCorrelationReader>,
  walk?: ReadonlyMap<string, { minUpSharePct: number; penalty: number; excluded: readonly string[]; exitOverlay?: MomentumRules['exitOverlay'] }>) {
  const { commissionBps: bps, slippageBps, minimumCommission = 0 } =
    typeof costs === 'number' ? { commissionBps: costs, slippageBps: costs } : costs;
  const weight = (rules.positionPct ?? 10) / 100;
  const capacity = rules.maxHoldings ?? MAX_HOLDINGS;
  const guard = rules.volGuard;
  if (guard && (!rules.marketBrake || !days[0].volatility || rules.entry === 'original' ||
    (guard.inversionDays !== undefined && !(Number.isInteger(guard.inversionDays) && guard.inversionDays > 0)) ||
    (guard.minVix !== undefined && !(guard.minVix > 0)) || (guard.multiple !== undefined && !(guard.multiple > 0)))) {
    throw new RangeError('Invalid VIX rule');
  }
  const cashTest = rules.cashSpreadBps === undefined ? undefined : new CashSensitivity(rules.cashSpreadBps);
  const income = rules.payoutPct === undefined ? undefined : new IncomeBook(rules.payoutPct);
  const weightsHeld = rules.weightHistory && new RollingWeights(rules.weightHistory);
  if (weightsHeld && (!rules.preSizeAtClose || rules.entry === 'original')) throw new RangeError('Invalid weight history policy');
  const pastGains = rules.gainsBudget && new RollingGains(rules.gainsBudget, MOMENTUM_CAPITAL);
  if (pastGains && (!rules.trimAbovePct || !rules.preSizeAtClose || rules.entry === 'original')) {
    throw new Error('Gains budget requires weekly position sizing');
  }
  let priorOrders = 0, priorEvents = 0;
  const budgetVol = rules.accountVol;
  if (budgetVol && (!rules.marketBrake || !rules.trimAbovePct || rules.breadth || rules.defense || !rules.preSizeAtClose)) {
    throw new RangeError('Volatility sizing requires weekly risk limits');
  }
  const planner = rules.closingBudget;
  if (planner && (!rules.orderDiversity || !rules.preSizeAtClose || rules.maxNewPerWeek || rules.entryExposurePct)) {
    throw new Error('Closing plan requires sequential ranking with pre-sized orders');
  }
  if (planner) allocateCash([], 0, planner);
  const reserve = rules.reserve;
  if (reserve) {
    checkReserve(reserve);
    if (reserve.treasury && (cashTest || !income)) throw new Error('Cash ETF requires real distributions and idle cash at zero');
    if (reserve.residualPlan) {
      if (!rules.orderDiversity) throw new Error('An ETF cash plan requires projected stock entries');
      allocateCash([], 0, reserve.residualPlan);
    }
    if (!rules.preSizeAtClose || !rules.wholeShares || !days[0].funds || rules.entry === 'original') {
      throw new Error('Missing defensive fund inputs');
    }
  }
  const isFund = (symbol: string) => !!reserve?.funds.includes(symbol);
  const maxAdv = rules.maxAdvPct;
  if (maxAdv !== undefined && (!(maxAdv > 0 && maxAdv <= 5) || !rules.preSizeAtClose || !rules.wholeShares)) throw new Error('Invalid 20-day volume limit');
  const limitAdv = (qty: number, avg: number | undefined, step: number) => {
    if (maxAdv === undefined) return qty;
    if (!avg || !(avg > 0 && Number.isFinite(avg))) throw new Error('Missing 20-day volume');
    return Math.min(qty, floorToLot(avg * maxAdv / 100, step));
  };
  const precision = rules.wholeShares ? 1 : 10000;
  const exposure = rules.entryExposurePct;
  const sizing = rules.sizingVol;
  if (sizing && (!rules.entryVolBudgetPct || !['quarter', 'larger'].includes(sizing.measure) ||
    typeof sizing.weekly !== 'boolean' || (sizing.weekly && !rules.trimAbovePct))) {
    throw new RangeError('Invalid sizing volatility');
  }
  const stop = rules.stopByVol;
  if (stop && (rules.entry === 'original' || !(stop.floorPct > 0 && stop.floorPct < rules.stopLossPct) ||
    !(stop.multiplier > 0 && Number.isFinite(stop.multiplier)))) throw new RangeError('Invalid stop volatility');
  const weeklyLimit = rules.maxNewPerWeek;
  if (weeklyLimit !== undefined && (rules.entry === 'original' || !Number.isInteger(weeklyLimit) || weeklyLimit < 1 ||
    weeklyLimit > capacity)) throw new RangeError('Invalid weekly entry limit');
  if (exposure !== undefined && (!(exposure >= weight * 100 && exposure <= 100) || !rules.preSizeAtClose ||
    rules.entryVolBudgetPct || rules.defense)) throw new RangeError('Invalid entry exposure');
  function shares(budget: number, price: number, lot?: number) {
    const proportional = budget / (price * ((1 + bps / 10000) * (1 + slippageBps / 10000)));
    const affordable = minimumCommission ? Math.min(proportional, (budget - minimumCommission) /
      (price * (1 + slippageBps / 10000))) : proportional;
    return lot === undefined ? Math.max(0, Math.floor(affordable * precision) / precision) :
      floorToLot(affordable, lot);
  }
  const d = rules.defense;
  const reentry = rules.reentryRisk;
  if (reentry && (d || exposure || rules.entry === 'original' || !rules.preSizeAtClose ||
    !(reentry.factor >= 0 && reentry.factor < 1) || (!reentry.days && !reentry.drawdownPct) ||
    (reentry.drawdownPct !== undefined && !(reentry.drawdownPct > 0 && reentry.drawdownPct < 100)))) {
    throw new RangeError('Invalid reentry sizing');
  }
  const brake = rules.marketBrake;
  if (brake && (d || rules.entry === 'original' || !(brake.factor >= 0 && brake.factor < 1) ||
    (!brake.dropPct && !brake.volPct && !brake.below && !brake.portfolio && !brake.shock && !brake.realized) ||
    (brake.realized && (!(brake.realized.factor >= brake.factor && brake.realized.factor < 1) ||
      (brake.realized.measure && !['rms', 'loss', 'weighted', 'weightedLoss'].includes(brake.realized.measure)) ||
      !Number.isInteger(brake.realized.days) || brake.realized.days < 2 ||
      !(brake.realized.volPct > 0 && brake.realized.volPct < 100))) ||
    (brake.shock && !(brake.shock.dropPct > 0 && brake.shock.dropPct < 100)) ||
    (brake.cooldownDays !== undefined && (!Number.isInteger(brake.cooldownDays) || brake.cooldownDays < 0)) ||
    (brake.bufferPct !== undefined && (!brake.below || !(brake.bufferPct >= 0 && brake.bufferPct < 100))) ||
    (brake.portfolio && (!Number.isInteger(brake.portfolio.days) || brake.portfolio.days < 2 ||
      (brake.portfolio.factor !== undefined && (!(brake.portfolio.factor > brake.factor && brake.portfolio.factor < 1) ||
        (brake.cooldownDays && brake.factor !== 0))) ||
      (brake.portfolio.volPct !== undefined && !(brake.portfolio.volPct > 0 && Number.isFinite(brake.portfolio.volPct))) ||
      !(brake.portfolio.dropPct > 0 && brake.portfolio.dropPct < 100))) ||
    (brake.dropPct !== undefined && !(brake.dropPct > 0 && brake.dropPct < 100)) ||
    (brake.volPct !== undefined && !(brake.volPct > 0 && Number.isFinite(brake.volPct))))) {
    throw new RangeError('Invalid market brake');
  }
  const limit = rules.correlationLimit;
  const balance = rules.balance;
  if (rules.relativeFocus && (!balance?.relative || !['rally', 'excess', 'excessRally'].includes(rules.relativeFocus))) {
    throw new RangeError('Invalid relative momentum focus');
  }
  const confirm = rules.confirmation;
  if (confirm && (rules.entry === 'original' || (confirm.growthWeight && !rules.rankBy) ||
    (confirm.growthWeight !== undefined && !(confirm.growthWeight >= -.5 && confirm.growthWeight <= .5)) ||
    (confirm.noContraction !== undefined && !(confirm.noContraction > 0 && confirm.noContraction <= 1)) ||
    (confirm.crowded && !(confirm.crowded.over > .5 && confirm.crowded.over < 1 &&
      confirm.crowded.factor > 0 && confirm.crowded.factor <= 1)))) throw new RangeError('Invalid volume confirmation');
  if (rules.sourceCap && (!pastGains || !rules.industryLimit || rules.gainsBudget?.weeks !== 156))
    throw Error('Source limit requires rolling equity contributions');
  if (rules.equalRiskCap && (!rules.basketBudget || rules.basketBudget.days!==126))
    throw Error('Risk limit requires a 126-session basket');
  let contributionWeeks=0;
  const basket = rules.basketBudget;
  const diversify = rules.orderDiversity;
  if (basket && (!diversify || !rules.preSizeAtClose || ![63, 126].includes(basket.days) ||
      (basket.weights && !['nominal', 'capped', 'root'].includes(basket.weights)) ||
      (basket.combine && (basket.days !== 63 || basket.weights || rules.holdingRisk ||
        !['mean', 'max', 'rms'].includes(basket.combine))) ||
      !(basket.pct > 0 && basket.pct <= 100))) throw new RangeError('Invalid basket budget');
  if (diversify && (!limit || !correlation || balance?.correlationPenalty || rules.entry === 'original')) {
    throw new RangeError('Diversification requires one correlation penalty and pair limits');
  }
  const review = rules.holdingRisk;
  if (review && (!basket || !limit || !rules.trimAbovePct || exposure !== undefined ||
    !['week', 'month'].includes(review.cadence) || !['basket', 'pair', 'both'].includes(review.kind))) {
    throw new RangeError('Invalid ongoing diversification rules');
  }
  const breadth = rules.breadth, protect = rules.protectGain;
  if (breadth && (!(breadth.factor > 0 && breadth.factor < 1) || rules.defense || !rules.trimAbovePct ||
    (!breadth.belowPct && !breadth.abovePct && !breadth.fallPct))) throw new RangeError('Invalid breadth');
  if (protect && (!(protect.startPct > 0 && protect.retracePct > 0 && protect.retracePct < 100) ||
    !(protect.retain >= 0 && protect.retain < 1))) throw new RangeError('Invalid profit protection');
  const weeklyBreadth: number[] = [];
  const peaks = new Map<string, number>();
  const taken = new Set<string>();
  const rangeReduced = new Set<string>();
  if (balance && (Object.values(balance).some(value => value !== undefined && !(value >= 0 && Number.isFinite(value))) ||
    (balance.smooth ?? 0) > 1 || (balance.relative ?? 0) > 1 || balance.betaBudgetPct === 0 ||
    (balance.correlationPenalty && !correlation))) throw new RangeError('Invalid momentum balance');
  const industry = rules.industryLimit;
  const groups = new Map<string, string>();
  function baseWeight(symbol: string) {
    const cap = industry?.positionCaps?.[groups.get(symbol)!];
    return cap === undefined ? weight : cap / 100;
  }
  if (industry) {
    if (rules.entry === 'original' || !Number.isInteger(industry.max) || industry.max < 1 || industry.max > capacity) {
      throw new RangeError('Invalid industry limit');
    }
    const peer = industry.peerScale;
    if (peer && (!basket || !Number.isInteger(peer.normal) || peer.normal < 1 || peer.normal >= industry.max ||
      !['equal', 'root'].includes(peer.method))) throw new RangeError('Invalid industry exposure discount');
    for (const [name, max] of Object.entries(industry.limits ?? {})) {
      if (!Object.hasOwn(industry.groups, name) || !Number.isInteger(max) || max < 1 || max > industry.max) {
        throw new RangeError('Invalid group-specific limit');
      }
    }
    for (const [name, cap] of Object.entries(industry.positionCaps ?? {})) {
      if (!Object.hasOwn(industry.groups, name) || !(cap > 0 && cap <= weight * 100) || exposure !== undefined) {
        throw new RangeError('Invalid group weight cap');
      }
    }
    for (const [group, symbols] of Object.entries(industry.groups)) for (const symbol of symbols) {
      if (!group || groups.has(symbol)) throw new RangeError('Invalid industry mapping');
      groups.set(symbol, group);
    }
    for (const day of days) for (const s of day.week?.stocks ?? []) {
      if (!groups.has(s.symbol)) throw new RangeError('Missing industry for ' + s.symbol);
    }
  }
  if (limit && (!correlation || rules.entry === 'original' || !(limit.threshold > 0 && limit.threshold <= 1) ||
    !Number.isInteger(limit.days) || limit.days < 2 || limit.days > 252 ||
    !Number.isInteger(limit.blockAt) || limit.blockAt < 1 || limit.blockAt >= capacity)) {
    throw new RangeError('Invalid correlation limit');
  }
  if (d && (rules.entry === 'original' || !rules.trimAbovePct || !(d.factor > 0 && d.factor < 1) ||
    (!d.weakMarket && d.drawdownPct === undefined) ||
    (d.drawdownPct !== undefined && !(d.drawdownPct > 0 && d.drawdownPct < 100)))) {
    throw new RangeError('Invalid defensive sizing');
  }
  const quality = rules.entryQuality;
  if (rules.entryDrawdownBudgetPct !== undefined && (rules.entry === 'original' || exposure !== undefined ||
    !(rules.entryDrawdownBudgetPct > 0 && rules.entryDrawdownBudgetPct <= 100))) throw new RangeError('Invalid stock drawdown budget');
  const mix = rules.momentumMix;
  if (mix && (rules.entry === 'original' || (mix.halfWeight !== undefined && !(mix.halfWeight >= 0 && mix.halfWeight <= 1)) ||
    (mix.volumePenalty !== undefined && rules.volume === 'off') ||
    [mix.stretchPenalty, mix.volumePenalty].some(n => n !== undefined && !(Number.isFinite(n) && n > 0)) ||
    (mix.monthBonus !== undefined && !(Number.isFinite(mix.monthBonus) && mix.monthBonus > 0)) ||
    (mix.capPct !== undefined && !(Number.isFinite(mix.capPct) && mix.capPct > 0)))) throw new RangeError('Invalid momentum mix');
  const fade = rules.fadingExit;
  if (fade && (rules.entry === 'original' || !Number.isInteger(fade.weeks) || fade.weeks < 1 || fade.weeks >= rules.exitWeeks ||
    !['half', 'quarter', 'year', 'histogram'].includes(fade.indicator))) throw new RangeError('Invalid trend exit');
  if (rules.breakout && (rules.entry !== 'recovery' || ![63, 126, 252].includes(rules.breakout.days) ||
    !(Number.isFinite(rules.breakout.ratio) && rules.breakout.ratio >= 1))) throw new RangeError('Invalid volume breakout');
  const entryMarket = rules.marketEntry;
  const recovery = rules.marketRecovery;
  if (recovery && (!rules.marketFilter || rules.entry === 'original' || ![20, 50, 100].includes(recovery.above) ||
    !(recovery.factor > 0 && recovery.factor <= 1))) throw new RangeError('Invalid market recovery');
  if (entryMarket && (rules.entry === 'original' || !(entryMarket.factor >= 0 && entryMarket.factor < 1) ||
    (!entryMarket.volPct && !entryMarket.risePct) || [entryMarket.volPct, entryMarket.risePct].some(n =>
      n !== undefined && !(Number.isFinite(n) && n > 0)))) throw new RangeError('Invalid market entry limits');
  if (quality && (rules.entry === 'original' ||
    (quality.monthDays !== undefined && (!quality.minUpMonths || ![20, 22, 'median'].includes(quality.monthDays))) ||
    (quality.minUpMonths !== undefined && (!Number.isInteger(quality.minUpMonths) || quality.minUpMonths < 1 || quality.minUpMonths > 11)) ||
    (quality.minDipPct !== undefined && !(quality.minDipPct > 0 && quality.minDipPct < 100)) ||
    (quality.minHalfPct !== undefined && !(quality.minHalfPct > 0 && Number.isFinite(quality.minHalfPct))) ||
    (quality.maxStretch !== undefined && !(quality.maxStretch > 0 && Number.isFinite(quality.maxStretch))))) {
    throw new RangeError('Invalid entry quality');
  }
  if (days.length < 2 || !Number.isInteger(rules.exitWeeks) || rules.exitWeeks < 1 ||
    (rules.pullback && (!(rules.pullback.penalty > 0 && Number.isFinite(rules.pullback.penalty)) || rules.entry === 'original')) ||
    (rules.entry === 'original' && (rules.preSizeAtClose || rules.entryVolBudgetPct !== undefined || rules.scaleMomentumByVol)) ||
    (rules.entryVolBudgetPct !== undefined && !(rules.entryVolBudgetPct > 0 && rules.entryVolBudgetPct <= 100)) ||
    (rules.weakExitWeeks !== undefined && (!Number.isInteger(rules.weakExitWeeks) ||
      rules.weakExitWeeks < 1 || rules.weakExitWeeks >= rules.exitWeeks)) ||
    !Number.isInteger(capacity) || capacity < 1 || !(weight > 0 && weight <= 1 / capacity) ||
    !(rules.stopLossPct > 0 && rules.stopLossPct < 100) ||
    (rules.trimTo !== undefined && (!rules.trimAbovePct || rules.trimAbovePct >= weight * 300 ||
      !['inside', 'below'].includes(rules.trimTo) || rules.sizingVol?.weekly)) ||
    (rules.trimAbovePct !== undefined && !(rules.trimAbovePct > weight * 100 && rules.trimAbovePct <= 100))) {
    throw new RangeError('Invalid momentum replay');
  }
  const store = new InMemoryPaperAccountStore(true);
  const trader = new PaperTrader(store, minimumCommission);
  const userId = 'weekly-momentum';
  await trader.reset(userId, { initialCapital: MOMENTUM_CAPITAL, commissionBps: bps, slippageBps });
  const sweep=rules.cashSweep, bill='SHV.US';
  if(sweep && (!income || cashTest || isFund(bill) || reserve?.treasury || !rules.wholeShares ||
    !rules.preSizeAtClose || !reserve || rules.releaseFunds)) throw Error('Incompatible SHV settlement rules');
  if (rules.lowFrictionCashSweep && (sweep || cashTest)) {
    throw new Error('Cannot combine lowFrictionCashSweep with legacy SHV cashSweep or cashSpreadBps');
  }
  const lowFrictionSweep = rules.lowFrictionCashSweep
    ? new CashSweepLedger(rules.lowFrictionCashSweep.spreadBps)
    : undefined;
  const cashSweepCurve: SweepPoint[] = [];
  const dailyCash: DailyCashRecord[] = [];
  let prevIdleCash = MOMENTUM_CAPITAL;
  let parked=0, saleDue=0, settleAt=-1;
  let sweepBuy:BacktestSignal|undefined, sweepPosition:BacktestSignal|undefined;
  let sweepSell=false;
  // SHV shares stay in the same broker ledger, outside stock stops and ETF slots.
  function readHoldings(){
    const book=store.holdings(userId);
    if(sweep)book.positions=book.positions.filter(p=>p.symbol!==bill);
    return book;
  }
  let holdings = readHoldings();
  const equityCurve: Array<{ date: string; equity: number; positions: number }> = [];
  const signals: BacktestSignal[] = [];
  const exits = new Set<string>();
  const trims = new Map<string, number>();
  const openSignals = new Map<string, BacktestSignal>();
  let pending: BacktestSignal[] = [];
  const restores: BacktestSignal[]=[];
  if(rules.expandBudget && (capacity!==18 || !diversify || !rules.preSizeAtClose))throw Error('Invalid expanded capacity');
  if(rules.restoreWinner && (!protect || !rules.equalRiskCap || !rules.preSizeAtClose))throw Error('Invalid recovery rules');
  if(rules.leaderRelease && !rules.marginalRelease)throw Error('Missing release rule');
  let fundBuys: BacktestSignal[] = [];
  const sizes = new Map<string, number>();
  const stops = new Map<string, number>();
  const fixedQuantities = new Map<string, number>();
  let pendingFactor = 1;
  let buySlots = Infinity;
  let highWater = MOMENTUM_CAPITAL;
  const defense = { weeks: 0, totalWeeks: 0, trimIds: [] as number[] };
  const brakeDates: string[] = [];
  const partialDates: string[] = [];
  const dynamic=rules.dynamicStocks;
  if(dynamic && (!rules.preSizeAtClose || !rules.wholeShares || !brake || brake.factor!==0 || !rules.trimAbovePct))
    throw Error('Dynamic stock budget requires fixed orders and market brake');
  let strongWeeks=0;
  if ((rules.leaderSeats || rules.rotateWeak) && (!diversify || !limit || !correlation || !industry ||
    !rules.preSizeAtClose || (rules.leaderSeats && (!Number.isInteger(rules.leaderSeats) || rules.leaderSeats<1 || rules.leaderSeats>=capacity))))
    throw Error('Invalid seat rules');
  if ((rules.marginalRelease && !rules.releaseFunds) || (rules.weakRangeOnly && !rules.rangeHalf))
    throw Error('Missing parent rule');
  if(rules.releaseFunds && (!reserve?.residualPlan || reserve.treasury || !rules.preSizeAtClose))
    throw Error('Release needs projected share quantities and standard ETF holdings');
  const pool=rules.pooledStockPct;
  if(pool!==undefined && (!(pool>0 && pool<=100) || dynamic || !rules.equalRiskCap || !rules.preSizeAtClose))
    throw Error('Invalid pooled stock budget');
  let weeklyCashRoom=Infinity;
  let riskFactor = 1;
  let active = false;
  let previousReviewMonth = '';
  let blockedThrough = -1;
  let invested = 0;
  let maxWeight = 0;
  let claims: { payable: string; value: number }[] = [];
  for (const day of days) {
    if (day.lots && (!rules.wholeShares || !rules.preSizeAtClose)) {
      throw new RangeError('Historical share lots require orders sized at prior close');
    }
    if(sweep && saleDue && settleAt===equityCurve.length){
      await store.update(userId,a=>{a.cash+=saleDue;});
      saleDue=0;
      holdings=readHoldings();
    }
    if(parked)income!.accrue(day,[{symbol:bill,quantity:parked}]);
    const interest = cashTest?.credit(day, holdings.cash) ?? 0;
    income?.accrue(day, holdings.positions);
    const lot = (symbol: string) => day.lots?.get(symbol);
    const reduce = (symbol: string, amount: number) => day.lots
      ? floorToLot(amount, lot(symbol) ?? 1) : Math.floor(amount * precision) / precision;
    const bar = (symbol: string) => {
      const b = day.bars.get(symbol);
      if (!b) throw new Error('Missing bar for ' + symbol + ' ' + day.date);
      return b;
    };
    // Historical-pool diagnostic only. No look-ahead sale on the last quoted day.
    // Recognize documented merger proceeds as receivables, otherwise stress a full write-off.
    // Synthetic ledger entries have a distinct exit label in the signal, not an executable order.
    if (day.members) for (const p of holdings.positions) {
      if (day.bars.has(p.symbol)) continue;
      if (isFund(p.symbol)) throw Error('Missing fund quote ' + p.symbol);
      const terms = day.mergerTerms?.get(p.symbol);
      const referencePrice = terms ? terms.cash + terms.stock : 0;
      const fillPrice = terms ? terms.cash + terms.stock * (1 - slippageBps / 10000) : 0;
      const commission = terms?.stock ? Math.max(minimumCommission,
        p.quantity * terms.stock * (1 - slippageBps / 10000) * bps / 10000) : 0;
      const value = p.quantity * fillPrice - commission;
      if (terms) {
        if (!(terms.payable > day.date && value > 0 && terms.stock >= 0 && terms.cash >= 0)) throw Error('Bad consideration');
        claims.push({ payable: terms.payable, value });
      }
      await store.update(userId, a => {
        a.positions = a.positions.filter(v => v.symbol !== p.symbol);
        a.realizedPnl += value - p.costBasis;
        a.ledger.push({ id: a.ledger.length + 1, symbol: p.symbol, market: 'us', side: 'sell',
          quantity: p.quantity, referencePrice, fillPrice, commission, realizedPnl: value - p.costBasis,
          realizedPnlPct: 100 * (value/p.costBasis - 1), timestamp: day.spy.timestamp, reason: 'signal' });
      });
      Object.assign(openSignals.get(p.symbol)!.fields!, terms ?
        { 退出依据: '并购对价估值', 生效日: day.date, 预计到账: terms.payable, 现金对价: terms.cash,
          换股开盘估值: terms.stock, 对价来源: terms.source } : { 退出依据: '缺报价全额减记（非成交）', 减记日: day.date });
      openSignals.delete(p.symbol);
      exits.delete(p.symbol);
      trims.delete(p.symbol);
      holdings = readHoldings();
    }
    // 公司行动发生日才转换预定订单。分派权益和不足一股的余额按除权开盘折现，也收佣金与滑点。
    if (day.actions?.size) {
      for (const [symbol] of day.actions) {
        const holding = holdings.positions.find(p => p.symbol === symbol);
        if (!holding) continue;
        const left = carryShares(day, symbol, holding.quantity);
        const residual = holding.quantity - left;
        if (residual > 1e-7) {
          const b = bar(symbol);
          const sale = await trader.placeOrder(userId, { symbol, market: 'us', side: 'sell',
            quantity: residual, price: b.open, timestamp: b.timestamp }, 'signal');
          openSignals.get(symbol)!.fields!['分派折现 ' + day.date] = sale.id;
          holdings = readHoldings();
        }
        if (trims.has(symbol)) {
          const q = Math.min(carryShares(day, symbol, trims.get(symbol)!), left - (lot(symbol) ?? 1));
          if (q > 1e-7) trims.set(symbol, q);
          else trims.delete(symbol);
        }
      }
    }
    // 卖出优先。开盘时仅处理预定卖出和跳空止损，不提前使用日内最低价释放现金。
    for (const p of holdings.positions) {
      const b = bar(p.symbol);
      if (!exits.has(p.symbol) && b.open > p.averageCost * (1 - p.stopLossPct! / 100)) continue;
      const [trade] = await trader.processBar(userId, p.symbol, 'us', b, true);
      if (trade.reason === 'stop_loss') openSignals.get(p.symbol)!.fields!.退出依据 = '跳空止损';
      openSignals.delete(p.symbol);
      holdings = readHoldings();
    }
    exits.clear();
    for (const [symbol, quantity] of trims) {
      if (!openSignals.has(symbol)) continue; // 已跳空止损
      const b = bar(symbol);
      const trim = await trader.placeOrder(userId, { symbol, market: 'us', side: 'sell', quantity,
        price: b.open, timestamp: b.timestamp }, 'signal');
      if (pendingFactor < 1 || (active && (brakeDates.at(-1) === equityCurve.at(-1)?.date ||
        partialDates.at(-1) === equityCurve.at(-1)?.date))) defense.trimIds.push(trim.id);
      holdings = readHoldings();
    }
    trims.clear();
    async function redeemBill(terminal:boolean){
      const b=bar(bill);
      if(saleDue || !parked || !sweepPosition)throw Error('Invalid SHV sale');
      const t=await trader.placeOrder(userId,{symbol:bill,market:'us',side:'sell',quantity:parked,
        timestamp:b.timestamp,price:terminal?b.close:b.open},terminal?'end_of_data':'signal');
      saleDue=t.quantity*t.fillPrice-t.commission;
      settleAt=equityCurve.length+sweepLag(day.date);
      await store.update(userId,a=>{a.cash-=saleDue;});
      Object.assign(sweepPosition.fields!,{退出依据:terminal?'期末清算':'补足可用现金',卖出日:day.date,
        可用日:days[settleAt]?.date??'期末应收',卖出净额:saleDue});
      parked=0;sweepPosition=undefined;sweepSell=false;
      holdings=readHoldings();
    }
    if(sweepSell)await redeemBill(false);
    const atOpen = holdings.cash + saleDue + (parked ? parked*bar(bill).open : 0) + holdings.positions.reduce((v, p) => v + p.quantity * bar(p.symbol).open, 0);
    let openedThisWeek = 0;
    for (const signal of pending) {
      if (day.members && (!day.members.has(signal.symbol) || !day.bars.has(signal.symbol))) {
        signal.action = 'skipped_unavailable';
        continue;
      }
      const heldStocks = reserve ? holdings.positions.filter(p => !isFund(p.symbol)) : holdings.positions;
      if (rules.leaderSeats && heldStocks.length<capacity && heldStocks.length>=capacity-rules.leaderSeats &&
          signal.fields!.强势资格!==1) {
        signal.fields!.预留席位拦截=heldStocks.length;
        signal.action='skipped_max_positions';
        continue;
      }
      if(rules.expandBudget && heldStocks.length>=15 && signal.fields!.允许扩仓!==1){
        signal.action='skipped_max_positions';continue;
      }
      if (heldStocks.length >= capacity) { signal.action = 'skipped_max_positions'; continue; }
      if (limit && correlation) {
        // 开盘卖出后按既定排序检查，包括本轮排在前面的实际买入。收益序列截止信号日。
        const related = heldStocks.filter(p =>
          correlation(signal.symbol, p.symbol, signal.date, limit.days) >= limit.threshold);
        signal.fields!.高相关持股数 = related.length;
        signal.fields!.高相关持股 = related.map(p => p.symbol).join('、') || '无';
        if (related.length >= limit.blockAt) { signal.action = 'skipped_correlation'; continue; }
      }
      if (industry) {
        const group = groups.get(signal.symbol)!;
        const count = holdings.positions.filter(p => groups.get(p.symbol) === group).length;
        signal.fields!.研究分组 = group;
        signal.fields!.同组持股数 = count;
        const allowed = industry.limits?.[group] ?? industry.max;
        if (industry.limits) signal.fields!.同组上限 = allowed;
        if (count >= allowed) { signal.action = 'skipped_industry'; continue; }
      }
      if (weeklyLimit !== undefined) {
        signal.fields!.本周剩余新仓名额 = weeklyLimit - openedThisWeek;
        if (openedThisWeek === weeklyLimit) { signal.action = 'skipped_weekly_limit'; continue; }
      }
      if (exposure !== undefined) {
        signal.fields!.剩余建仓名额 = buySlots;
        if (buySlots === 0) { signal.action = 'skipped_exposure'; continue; }
      }
      const planned = atOpen * (sizes.get(signal.symbol) ?? weight) * pendingFactor;
      const budget = Math.min(planned, holdings.cash);
      if (!rules.preSizeAtClose && budget < planned / 2) { signal.action = 'skipped_cash'; continue; }
      const b = bar(signal.symbol);
      const quantity = rules.preSizeAtClose ? carryShares(day, signal.symbol, fixedQuantities.get(signal.symbol)!) : shares(budget, b.open);
      if (!quantity || (rules.preSizeAtClose && quantity > shares(holdings.cash, b.open, lot(signal.symbol)))) {
        signal.action = 'skipped_cash'; continue;
      }
      // Fallback candidates consume exactly their order value at the prior close.
      const used = dynamic || pool!==undefined || rules.expandBudget ? fixedQuantities.get(signal.symbol)! * days[equityCurve.length-1].bars.get(signal.symbol)!.close : 0;
      if(used>weeklyCashRoom+1e-7){signal.action='skipped_exposure';continue;}
      weeklyCashRoom-=used;
      const stopLossPct = stops.get(signal.symbol) ?? rules.stopLossPct;
      const buy = await trader.placeOrder(userId, { symbol: signal.symbol, market: 'us', side: 'buy', price: b.open,
        timestamp: b.timestamp, quantity, stopLossPct }, 'signal');
      signal.action = 'entered';
      if (rules.leaderSeats||rules.expandBudget) signal.fields!.买前持股数=heldStocks.length;
      if (day.lots) {
        signal.fields!.成交实股 = Math.round(quantity / (lot(signal.symbol) ?? 1));
        signal.fields!.当时开盘价 = +(b.open * (lot(signal.symbol) ?? 1)).toFixed(5);
      }
      openedThisWeek++;
      if (exposure !== undefined) buySlots--;
      signal.levels!.push({ label: '保护止损', price: buy.fillPrice * (1 - stopLossPct / 100), color: '#ff7c8b', style: 1 });
      openSignals.set(signal.symbol, signal);
      rangeReduced.delete(signal.symbol);
      if (protect) { peaks.set(signal.symbol, buy.fillPrice); taken.delete(signal.symbol); }
      holdings = readHoldings();
    }
    // Recovered winners do not displace new signals or consume additional ETF proceeds.
    for(const signal of restores){
      const sym=signal.symbol, held=holdings.positions.find(p=>p.symbol===sym);
      if(!held || !openSignals.has(sym) || (day.members && !day.members.has(sym))){
        signal.action='skipped_unavailable';continue;
      }
      const b=bar(sym), qty=carryShares(day,sym,fixedQuantities.get(sym)!);
      const prev=days[equityCurve.length-1];
      const gross=holdings.positions.reduce((v,p)=>v+(isFund(p.symbol)?0:p.quantity*prev.bars.get(p.symbol)!.close),0);
      if(!qty || b.open<=held.averageCost || gross+qty*prev.bars.get(sym)!.close>Number(signal.fields!.股票金额上限)+1e-7){
        signal.action='skipped_exposure';continue;
      }
      if(qty>shares(holdings.cash,b.open,lot(sym))){signal.action='skipped_cash';continue;}
      await trader.placeOrder(userId,{symbol:sym,market:'us',side:'buy',price:b.open,timestamp:b.timestamp,
        quantity:qty,stopLossPct:rules.stopLossPct},'signal');
      holdings=readHoldings();
      const updated=holdings.positions.find(p=>p.symbol===sym)!;
      signal.action='entered';
      Object.assign(signal.fields!,{成交实股:Math.round(qty/(lot(sym)??1)),加仓前股数:held.quantity,加仓前成本:held.averageCost,
        加仓后成本:updated.averageCost,加仓前股票金额:gross});
      openSignals.get(sym)!.fields!.加回成交日=day.date;
      signal.levels!.push({label:'加仓后止损',price:updated.averageCost*(1-rules.stopLossPct/100),color:'#ff7c8b',style:1});
    }
    restores.length=0;
    // 与股票同一现金账户。先执行股票新仓。资金不足时跳过整笔防守仓位，不借款。
    if (reserve) for (const signal of fundBuys) {
      const open = holdings.positions.filter(p => isFund(p.symbol));
      const symbol = signal.symbol, b = bar(symbol);
      if (open.length >= reserve.slots || (reserve.treasury && symbol !== TREASURY_CASH_ETF &&
        open.filter(p => p.symbol !== TREASURY_CASH_ETF).length >= reserve.slots - 1)) {
        signal.action = 'skipped_max_positions'; continue;
      }
      if (open.some(p => fundGroup(p.symbol, reserve) === fundGroup(symbol, reserve))) {
        signal.action = 'skipped_industry'; continue;
      }
      const quantity = fixedQuantities.get(symbol)!;
      if (!quantity || quantity > shares(holdings.cash, b.open, 1)) { signal.action = 'skipped_cash'; continue; }
      const buy = await trader.placeOrder(userId, { symbol, market: 'us', side: 'buy', price: b.open,
        timestamp: b.timestamp, quantity, stopLossPct: rules.stopLossPct }, 'signal');
      signal.action = 'entered';
      signal.fields!.成交实股 = quantity;
      signal.fields!.当时开盘价 = +b.open.toFixed(5);
      signal.levels!.push({ label: '保护止损', price: buy.fillPrice * (1 - rules.stopLossPct / 100), color: '#ff7c8b' });
      openSignals.set(symbol, signal);
      holdings = readHoldings();
    }
    // Lowest priority. The submitted size and reserve were fixed at the prior close.
    if(sweepBuy){
      const b=bar(bill), buffer=Number(sweepBuy.fields!.现金预留);
      const qty=Number(sweepBuy.fields!.预定股数);
      if(qty>shares(Math.max(0,holdings.cash-buffer),b.open,1))sweepBuy.action='skipped_cash';
      else {
        await trader.placeOrder(userId,{symbol:bill,market:'us',side:'buy',quantity:qty,
          price:b.open,timestamp:b.timestamp},'signal');
        parked=qty;
        sweepBuy.action='entered';sweepBuy.fields!.成交实股=qty;
        sweepPosition=sweepBuy;
        holdings=readHoldings();
      }
      sweepBuy=undefined;
    }
    fundBuys = [];
    pending = [];
    sizes.clear();
    stops.clear();
    fixedQuantities.clear();
    pendingFactor = 1;

    // 所有开盘成交之后才允许当日盘中止损，包括刚买入的持仓。
    for (const p of holdings.positions) {
      const b = bar(p.symbol);
      if (b.low > p.averageCost * (1 - p.stopLossPct! / 100)) continue;
      await trader.processBar(userId, p.symbol, 'us', b);
      openSignals.get(p.symbol)!.fields!.退出依据 = '盘中止损';
      openSignals.delete(p.symbol);
      holdings = readHoldings();
    }
    // 同步按收盘价估值，避免逐股更新混用昨日和今日价格。末日结算计入费用。
    if (day === days.at(-1)) {
      if(parked)await redeemBill(true);
      for (const p of holdings.positions) {
        const b = bar(p.symbol);
        await trader.placeOrder(userId, { symbol: p.symbol, market: 'us', side: 'sell',
          price: b.close, quantity: p.quantity, timestamp: b.timestamp }, 'end_of_data');
        openSignals.get(p.symbol)!.fields!.退出依据 = '期末清算';
      }
      holdings = readHoldings();
    }
    // 提取顺序保证派息当天开盘不可使用。应收已计入权益，不重复增加收益。
    const paid = claims.filter(c => c.payable <= day.date).reduce((n,c) => n+c.value,0);
    if (paid) {
      claims = claims.filter(c => c.payable > day.date);
      await store.update(userId, a => { a.cash += paid; });
      holdings = readHoldings();
    }
    const payment = (income?.settle(day.date) ?? 0) + interest;
    if (payment > 0) {
      await store.update(userId, a => { a.cash += payment; a.realizedPnl += payment; });
      holdings = readHoldings();
    }
    const values = holdings.positions.map(p => p.quantity * bar(p.symbol).close);
    if (protect) for (const p of holdings.positions) {
      peaks.set(p.symbol, Math.max(peaks.get(p.symbol) ?? 0, bar(p.symbol).close));
    }
    if(parked)values.push(parked*bar(bill).close);
    const receivable = saleDue + claims.reduce((v,c) => v+c.value,0) + (income?.receivable ?? 0);
    const equity = values.reduce((a, b) => a + b, holdings.cash + receivable);
    equityCurve.push({ date: day.date, equity, positions: values.length });
    if (lowFrictionSweep) {
      if (equityCurve.length > 1) {
        lowFrictionSweep.step(day, prevIdleCash);
      }
      prevIdleCash = Math.max(0, holdings.cash);
      dailyCash.push({ date: day.date, idleCash: prevIdleCash, receivable, equity });
      cashSweepCurve.push({
        date: day.date,
        equity: equity + lowFrictionSweep.cumulativeInterest,
        positions: values.length,
      });
    }
    highWater = Math.max(equity, highWater);
    invested += 1 - (holdings.cash + receivable) / equity;
    maxWeight = Math.max(maxWeight, ...values.map(v => v / equity));
    if (day === days.at(-1)) continue;
    if(sweep){
      // One seat of cash triggers redemption. Keep two seats when parking.
      if(parked && holdings.cash<equity*weight){
        sweepSell=true;
        sweepPosition!.fields!.退出信号日=day.date;
      }else if(!parked && !saleDue && day.monthEnd && day.bars.has(bill)){
        const buffer=2*weight*equity, amount=holdings.cash-buffer;
        if(amount>=equity*weight){
          const qty=shares(amount,bar(bill).close,1);
          if(qty>0){
            sweepBuy={date:day.date,symbol:bill,action:'pending',fields:{
              现金预留:buffer,预定股数:qty,停泊前现金:holdings.cash,信号权益:equity}};
            signals.push(sweepBuy);
          }
        }
      }
    }
    if (weightsHeld && day.week) {
      weightsHeld.close(equity, new Map(holdings.positions.map((p, i) => [p.symbol, values[i]])));
    }
    if (pastGains && day.week) {
      const delta = await store.update(userId, account => account.ledger.slice(priorOrders));
      const accruals = income?.ledger.slice(priorEvents) ?? [];
      const marks = new Map(holdings.positions.map((p, j) => [p.symbol, values[j]]));
      pastGains.close(equity, marks, delta, accruals);
      contributionWeeks++;
      priorOrders += delta.length;
      priorEvents += accruals.length;
    }
    if (brake) {
      const accountHit = accountRisk(day, brake.portfolio, equityCurve);
      if (marketRisk(day, brake) || (accountHit && brake.portfolio?.factor === undefined)) {
        blockedThrough = equityCurve.length + (brake.cooldownDays ?? 0);
      }
      // 大盘信号优先。组合预警先减仓，若随后触发更严格的条件则继续降仓。
      const guardHit = guard && defensiveSignal(day, guard);
      const alert = realizedCut(day, equityCurve, brake.realized);
      const fastCut = rules.trendVolCut && alert<1 && day.spy.close>=day.marketRisk!.sma200 ?
        Math.max(alert,.5) : alert;
      const marketCut=dynamic && equityCurve.length<=blockedThrough ?
        equityBrake(day.spy.close,day.marketRisk!.sma200!) : brake.factor;
      const factor = Math.min(fastCut, equityCurve.length <= blockedThrough ? marketCut :
        accountHit ? brake.portfolio!.factor! : 1, guardHit ?
          (guard.action === 'exit' ? 0 : guard.action === 'half' ? .5 : 1) : 1);
      if (factor < riskFactor) {
        (factor === brake.factor ? brakeDates : partialDates).push(day.date);
        for (const p of holdings.positions) {
          if (isFund(p.symbol)) continue;
          if (factor === 0) {
            exits.add(p.symbol);
            Object.assign(openSignals.get(p.symbol)!.fields!, { 退出依据: '组合风险退出', 退出信号日: day.date });
            continue;
          }
          if (rules.trendVolCut && fastCut!==alert && factor===fastCut)
            openSignals.get(p.symbol)!.fields!['分级波动预警 '+day.date]=round(100*factor);
          const target = equity * baseWeight(p.symbol) * factor / bar(p.symbol).close;
          const quantity = reduce(p.symbol, p.quantity - target);
          if (quantity > 0) trims.set(p.symbol, quantity);
        }
      }
      riskFactor = factor;
      active = factor < 1 || !!guardHit;
      if (dynamic && active) strongWeeks=0;
    }
    if (reserve && (reserve.emergency || reserve.cyclical?.exit === 'daily')) for (const p of holdings.positions) {
      if (!isFund(p.symbol) || !pauseFund(day, p.symbol, reserve)) continue;
      exits.add(p.symbol);
      Object.assign(openSignals.get(p.symbol)!.fields!, { 退出依据: '防守资产应急退出', 退出信号日: day.date });
    }
    if (reserve && (reserve.interval === 'month' ? day.monthEnd : day.week)) {
      const candidates: Array<{ score: number; signal: BacktestSignal }> = [];
      const chosen = reserve.retention !== undefined ?
        rankedFunds(day, reserve, new Set(openSignals.keys()), exits) : undefined;
      for (const s of day.funds!) {
        if (!isFund(s.symbol) || exits.has(s.symbol)) continue;
        const owned = openSignals.get(s.symbol);
        const score = eligibleFund(s, day, reserve, !!owned);
        const target = reserveTarget(s, reserve) * (rules.gainsBudget?.includeFunds ? pastGains!.factor(s.symbol, !!owned) : 1);
        if (owned) {
          if (score === null || (chosen && !chosen.has(s.symbol))) {
            exits.add(s.symbol);
            const reason = reserve.treasury && s.symbol === TREASURY_CASH_ETF ? '短债收益未覆盖持有门槛' :
              score !== null ? '防守资产换位' : reserve.marketCorrCap !== undefined &&
              s.marketCorrelation! > reserve.marketCorrCap ? '防守资产相关性过高' : '防守资产动量转弱';
            Object.assign(owned.fields!, { 退出依据: reason, 退出信号日: day.date });
          } else {
            const position = holdings.positions.find(p => p.symbol === s.symbol)!;
            if (position.quantity * s.close > (1 + (reserve.trimExcessPct ?? 25) / 100) * equity * target) {
              const trim = reduce(s.symbol, position.quantity - equity * target / s.close);
              if (trim > 0) trims.set(s.symbol, trim);
            }
          }
        } else if (score !== null && (!chosen || chosen.has(s.symbol))) {
          const qty = limitAdv(shares(equity * target, s.close, 1), s.adv20, 1);
          fixedQuantities.set(s.symbol, qty);
          const shortTreasury = reserve.treasury && s.symbol === TREASURY_CASH_ETF;
          candidates.push({ score, signal: { symbol: s.symbol, date: day.date, marker: shortTreasury ? '闲资短债' : '防守资产动量',
            action: 'pending', fields: { '6 月动量%': round(100 * s.six), '12 月动量%': round(100 * s.year),
              '63 日波动率%': round(100 * s.volatility), 排序分: round(score), 收盘: round(s.close),
              ...(shortTreasury ? { '短债半年含息回报%': round(100 * s.treasurySix!) } : {}),
              ...(shortTreasury && reserve.treasury?.carry ? {
                '短债季度含息回报%': round(100*s.treasuryQuarter!), '短债全年含息回报%': round(100*s.treasuryYear!),
                '短债半年等值分%': round(100*cashFundReturn(s, reserve.treasury)),
              } : {}),
              ...(reserve.horizon ? { '多期动量%': round(100 * fundStrength(s, reserve.horizon)) } : {}),
              ...(maxAdv !== undefined ? { 近二十日平均成交量: round(s.adv20!) } : {}),
              ...(rules.gainsBudget?.includeFunds ? { '历史收益贡献%': round(pastGains!.contribution(s.symbol)) } : {}),
              ...(reserve.marketCorrCap !== undefined ? { 与大盘相关: round(s.marketCorrelation!) } : {}),
              '200 日均线': round(s.sma200), 预定股数: qty, '建仓目标%': round(target * 100) },
            levels: [{ label: '200 日均线', price: s.sma200, color: '#82adff' }] } });
        }
      }
      fundBuys = candidates.sort((x, y) => y.score - x.score || x.signal.symbol.localeCompare(y.signal.symbol)).map(c => c.signal);
      signals.push(...fundBuys);
    }
    if (rules.entry === 'original') {
      if (!day.originalEntries) throw new Error('Missing original daily signals');
      // 保留当日金叉和原股票池顺序。交易动作和退出字段只写入本次运行的副本。
      pending = day.originalEntries.filter(s => !openSignals.has(s.symbol)).map(s => ({
        ...s, fields: { ...s.fields }, levels: [...(s.levels ?? [])],
      }));
      signals.push(...pending);
    }
    // Lock ETF quantities before the overnight gap. A better fill tomorrow
    // cannot be used to increase an order retroactively.
    const planFunds = (stockOrders: BacktestSignal[]) => {
      if (!reserve?.residualPlan) return;
      const parking = reserve.treasury;
      if (!fundBuys.length && !((parking || rules.releaseFunds) && stockOrders.length)) return;
      const cashSymbol = parking ? TREASURY_CASH_ETF : undefined;
      const live = holdings.positions.filter(p => isFund(p.symbol) && !exits.has(p.symbol) && p.symbol !== cashSymbol);
      const coreSlots = reserve.slots - Number(!!parking);
      const occupied = new Set(live.map(p => fundGroup(p.symbol, reserve)));
      const candidates = new Map<string, number>();
      const cost = (qty: number, symbol: string, buy: boolean) => {
        if (qty <= 0) return 0;
        const value = bar(symbol).close * qty * (1 + (buy ? 1 : -1) * slippageBps / 10000);
        return value + (buy ? 1 : -1) * Math.max(minimumCommission, value * bps / 10000);
      };
      const proceeds = holdings.positions.reduce((v, p) =>
        v + cost(exits.has(p.symbol) ? p.quantity : trims.get(p.symbol) ?? 0, p.symbol, false), 0);
      const committed = stockOrders.reduce((v, s) => v + cost(fixedQuantities.get(s.symbol)!, s.symbol, true), 0);
      for (const { symbol } of fundBuys) {
        if (symbol === cashSymbol) continue;
        if (live.length + candidates.size >= coreSlots) break;
        const group = fundGroup(symbol, reserve);
        const qty = fixedQuantities.get(symbol)!;
        if (!qty || occupied.has(group)) continue;
        candidates.set(symbol, cost(qty, symbol, true) / equity);
        occupied.add(group);
      }
      const desired = Array.from(candidates.values());
      let availableCash = holdings.cash + proceeds - committed;
      if(rules.releaseFunds && committed>0 && availableCash<0 && live.length){
        const marginal = rules.marginalRelease ? marginalOrder(holdings.cash + proceeds, stockOrders.map(s => ({
          symbol:s.symbol, cost:cost(fixedQuantities.get(s.symbol)!,s.symbol,true)
        }))) : undefined;
        let released=false;
        const eligible=!rules.marginalRelease || (marginal && (!rules.leaderRelease ||
          stockOrders.find(s=>s.symbol===marginal.symbol)!.fields!.强势资格===1));
        const trailing = (s:string) => quarterReturn(days,equityCurve.length-1,s);
        const ordered = !eligible ? [] : marginal ? live.filter(p=>trailing(p.symbol)!==undefined).sort((a,b)=>
          rules.leaderRelease ? liquidityOrder(a.symbol,b.symbol,trailing(a.symbol)!,trailing(b.symbol)!) :
          trailing(a.symbol)!-trailing(b.symbol)! || a.symbol.localeCompare(b.symbol)).slice(0,1) : [...live].sort((a,b)=>Number(b.symbol==='SHY.US')-Number(a.symbol==='SHY.US')||
          b.quantity*bar(b.symbol).close-a.quantity*bar(a.symbol).close||a.symbol.localeCompare(b.symbol));
        for(const p of ordered){
          const symbol=p.symbol, already=trims.get(symbol)??0;
          const shortage=marginal ? marginal.deficit+marginal.buffer : committed*.01-availableCash;
          if(shortage<=0)break;
          const price=bar(symbol).close;
          const after=(qty:number)=>cost(qty,symbol,false)-cost(already,symbol,false);
          let lo=already+1,hi=p.quantity;
          while(lo<hi){
            const mid=Math.floor((lo+hi)/2);
            if(after(mid)>=shortage)hi=mid;else lo=mid+1;
          }
          const qty=(p.quantity-lo)*price<equity*.02 ? p.quantity : lo;
          if(qty<=already || after(qty)<=0)continue;
          const fields=openSignals.get(symbol)!.fields!;
          if (marginal) {
            const candidate=stockOrders.find(s=>s.symbol===marginal.symbol)!;
            const stockReturn=trailing(marginal.symbol), fundReturn=trailing(symbol);
            const shares=fixedQuantities.get(marginal.symbol)!;
            const stockValue=shares*bar(marginal.symbol).close;
            const friction=(cost(shares,marginal.symbol,true)-stockValue+(qty-already)*price-after(qty))/stockValue;
            const stockRisk=trailingVol(days,equityCurve.length-1,marginal.symbol);
            const spyRisk=trailingVol(days,equityCurve.length-1,'SPY.US');
            const pass=after(qty)>=shortage && allowSwitch(stockValue/equity,weight,stockRisk,spyRisk);
            Object.assign(candidate.fields!,{计划权重:stockValue/equity,标准席位权重:weight,
              股票年化波动:stockRisk??'缺失',大盘年化波动:spyRisk??'缺失'});
            Object.assign(candidate.fields!,{替换基金:symbol,股票季度回报:stockReturn??'缺失',基金季度回报:fundReturn!,
              替换费率:friction,替换缺口:marginal.deficit,替换缓冲:marginal.buffer,替换净额:after(qty),替换通过:pass?1:0});
            if(!pass) break;
            fields['释放目标 '+day.date]=candidate.symbol;
          }
          fields['释放防守资金 '+day.date]=qty-already;
          fields['预计释放净额 '+day.date]=round(after(qty));
          if(qty>=p.quantity){
            exits.add(symbol);trims.delete(symbol);
            Object.assign(fields,{退出依据:'释放防守资金',退出信号日:day.date});
          }else trims.set(symbol,qty);
          released=true;
          availableCash+=after(qty);
        }
        // Track A fix verified (HTU->HTV): skip fundBuys ONLY when funds were actually released.
        // When released === false (e.g. risk cap rejected the switch), keep fundBuys eligible
        // and recompute availableCash after skipping unaffordable stock orders.
        if (released) {
          for(const item of fundBuys) item.action='skipped_cash';
          fundBuys=[];
          return;
        }
        availableCash=remainingAfterOrders(holdings.cash+proceeds,stockOrders.map(s=>
          cost(fixedQuantities.get(s.symbol)!,s.symbol,true)));
      }
      const held = cashSymbol && holdings.positions.find(p => p.symbol === cashSymbol && !exits.has(p.symbol));
      const existing = live.reduce((v, p) =>
        v + (p.quantity - (trims.get(p.symbol) ?? 0)) * bar(p.symbol).close / equity, 0);
      const requested = desired.reduce((v, x) => v + x * equity, 0);
      let shortWeight = 0;
      if (held) {
        const already = trims.get(held.symbol) ?? 0;
        const price = bar(held.symbol).close;
        const shared = parking!.release;
        const excess = shared && requested > 0
          ? (held.quantity - already) * price + requested + (existing - .5) * equity : 0;
        const shortfall = requested - availableCash;
        if (shortfall > 0 || excess > 1e-7) {
          // Estimate demand at the close. Partial release covers the minimum fee
          // and a buffer of one minimum fund order for a possible opening gap.
          const prior = cost(already, held.symbol, false);
          let qty = held.quantity;
          if (shared === 'partial') {
            const minOrder = equity * reserve.residualPlan.minPct / 100;
            const need = prior + Math.max(0, shortfall) + (shortfall > 0 ? minOrder : 0);
            const net = price * (1 - slippageBps / 10000);
            const cashQty = need <= 0 ? 0 :
              Math.max((need + minimumCommission) / net, need / (net * (1 - bps / 10000)));
            const reduceBy = Math.ceil(Math.max(cashQty, already + excess / price, already) - 1e-9);
            if ((held.quantity - reduceBy) * price >= minOrder) qty = Math.min(held.quantity, reduceBy);
          }
          availableCash += cost(qty, held.symbol, false) - prior;
          if (qty >= held.quantity) {
            exits.add(held.symbol);
            trims.delete(held.symbol);
            Object.assign(openSignals.get(held.symbol)!.fields!, { 退出依据: '释放短债资金', 退出信号日: day.date });
          } else {
            trims.set(held.symbol, qty);
            openSignals.get(held.symbol)!.fields!['预减短债 ' + day.date] = qty;
          }
        }
        if (!exits.has(held.symbol)) shortWeight = (held.quantity - (trims.get(held.symbol) ?? 0)) * price / equity;
      }
      const cash = Math.max(0, availableCash);
      const floor = (reserve.futureStockPct ?? 0) / 100;
      const fundCapacity = parking?.release ? Math.max(0, .5 - existing - shortWeight) /
        (1 - reserve.residualPlan.bufferPct / 100) : Infinity;
      const allocable = Math.min(fundCapacity, Math.max(0, cash / equity - floor));
      const weights = allocateCash(desired, allocable, reserve.residualPlan);
      let i = 0;
      for (const item of fundBuys) {
        const { symbol } = item;
        if (symbol === cashSymbol) continue;
        const prior = fixedQuantities.get(symbol)!;
        const budget = candidates.has(symbol) ? weights[i++] : 0;
        const qty = budget && budget === candidates.get(symbol) ? prior :
          Math.min(prior, shares(equity * budget, bar(symbol).close, 1));
        fixedQuantities.set(symbol, qty);
        Object.assign(item.fields!, { '基金预计余额%': round(100 * cash / equity), 原预定股数: prior,
          ...(floor ? { '股票预留后可分配%': round(100 * allocable) } : {}),
          '调整前目标%': item.fields!['建仓目标%'], '建仓目标%': round(100 * budget), 预定股数: qty });
      }
      const order = parking && fundBuys.find(s => s.symbol === cashSymbol);
      if (parking && order) {
        const prior = fixedQuantities.get(order.symbol)!;
        const reserved = weights.reduce((v, x) => v + x, 0);
        const occupiedStocks = holdings.positions.filter(p => !isFund(p.symbol) && !exits.has(p.symbol)).length;
        const vacancies = Math.max(0, capacity - occupiedStocks - stockOrders.length);
        const liquid = Math.min(vacancies, parking.vacantSlots ?? 0) * weight + parking.cashFloorPct / 100;
        const uncommitted = Math.max(0, cash / equity - reserved - liquid);
        const room = Math.min(.5 - existing - reserved, uncommitted, (parking.maxPct ?? reserve.weightPct) / 100);
        const target = room >= reserve.residualPlan.minPct / 100 ? room : 0;
        const qty = Math.min(prior, shares(target * equity, bar(order.symbol).close, 1));
        fixedQuantities.set(order.symbol, qty);
        Object.assign(order.fields!, { '基金预计余额%': round(100 * uncommitted), 原预定股数: prior,
          ...(parking.vacantSlots ? { 预计股票空位: vacancies, '开仓现金预留%': round(100 * liquid) } : {}),
          '趋势基金预计占用%': round(100 * (existing + reserved)), '调整前目标%': order.fields!['建仓目标%'],
          '建仓目标%': round(100 * target), 预定股数: qty });
      }
    };
    // Decisions keyed by signal close, before the next open. Never reset NAV or risk memory in January.
    const decision = walk?.get(day.date);
    if (walk && !decision) throw new Error('Missing walk-forward decision ' + day.date);
    if (day.members) for (const p of holdings.positions) {
      if (isFund(p.symbol) || day.members.has(p.symbol)) continue;
      exits.add(p.symbol);
      trims.delete(p.symbol);
      Object.assign(openSignals.get(p.symbol)!.fields!, { 退出依据: '成分移出次日退出', 退出信号日: day.date });
    }
    if (decision?.excluded.length) for (const p of holdings.positions) {
      if (!decision.excluded.includes(p.symbol)) continue;
      exits.add(p.symbol);
      trims.delete(p.symbol);
      Object.assign(openSignals.get(p.symbol)!.fields!, { 退出依据: '滚动剔除', 退出信号日: day.date });
    }
    if (!day.week) { planFunds([]); continue; }
    const entryRules = decision ? { ...rules, confirmation: { ...rules.confirmation!,
      minUpSharePct: decision.minUpSharePct } } : rules;

    // 观察到本周最后一根收盘后再安排下个开盘的减仓。收复后等待下一次入场信号，不追补旧仓。
    const drawdownPct = 100 * (highWater - equity) / highWater;
    const scaling = budgetVol && realizedScaling(equityCurve, budgetVol);
    pendingFactor = scaling?.factor ?? defensiveFactor(d, day.week.marketStrong, drawdownPct);
    const available = day.week.stocks;
    const participation = breadth && available.length ?
      100 * available.filter(s => s.close > s.ema20).length / available.length : 0;
    if (breadth) {
      const old = weeklyBreadth.at(-4);
      weeklyBreadth.push(participation);
      if ((breadth.belowPct && participation < breadth.belowPct) ||
        (breadth.abovePct && participation > breadth.abovePct) ||
        (breadth.fallPct && old !== undefined && old - participation >= breadth.fallPct)) {
        pendingFactor = breadth.factor;
      }
    }
    let weeklyLimitPct=1;
    if(dynamic){
      const fraction=available.length ? available.filter(s=>s.close>s.ema20).length/available.length : 0;
      const next=stockBudget(dynamic,strongWeeks,day.week.marketStrong,fraction,active);
      strongWeeks=next.streak;
      weeklyLimitPct=next.limit;
      pendingFactor=Math.min(pendingFactor,next.limit*100/dynamic.normalPct);
    }
    const exitWeeks = !day.week.marketStrong && rules.weakExitWeeks ? rules.weakExitWeeks : rules.exitWeeks;
    defense.totalWeeks++;
    if (pendingFactor < 1 || active) defense.weeks++;
    const references=new Map<string,ReturnType<typeof sectorReference>>();
    const candidates: RankedEntry[] = [];
    const trend = rules.entryMarketTrend;
    const market = day.marketRisk;
    if (trend && !market) throw new RangeError('Missing SPY moving averages');
    const change = reentry?.days ? market?.returnsPct?.[reentry.days] : undefined;
    if (reentry?.days && !Number.isFinite(change)) throw new RangeError('Missing SPY return');
    if (entryMarket && (!Number.isFinite(market?.volPct) || !Number.isFinite(market?.returnsPct?.[21]))) {
      throw new RangeError('Missing monthly SPY risk');
    }
    const marketFactor = entryMarket && ((entryMarket.volPct && market!.volPct >= entryMarket.volPct) ||
      (entryMarket.risePct && market!.returnsPct![21]! >= entryMarket.risePct)) ? entryMarket.factor : 1;
    const recoveryAverage = recovery && market?.[`sma${recovery.above}`];
    if (recovery && !Number.isFinite(recoveryAverage)) throw new RangeError('Missing SPY recovery average');
    const trendFactor = !rules.marketFilter || day.week.marketStrong ? 1 :
      recovery && day.spy.close > recoveryAverage! ? recovery.factor : 0;
    const reentryFactor = Math.min(trendFactor, marketFactor, reentry && (!reentry.days || change! <= 0) &&
      (!reentry.drawdownPct || drawdownPct >= reentry.drawdownPct) ? reentry.factor : 1);
    const slowMarket = trend && market && ((trend !== 'sma50Above200' && day.spy.close <= market.sma200) ||
      (trend !== 'sma200' && market.sma50 <= market.sma200));
    for (const s of day.week.stocks) {
      const opened = openSignals.get(s.symbol);
      if (opened) {
        if (exits.has(s.symbol)) continue;
        const fading = fade && { half: s.mom6, quarter: s.mom3, year: s.mom12, histogram: s.histogram }[fade.indicator];
        if (fade && !Number.isFinite(fading)) throw new RangeError('Missing exit momentum');
        const fastExit = fade && fading! <= 0 && s.below >= fade.weeks;
        const overlay = decision?.exitOverlay ?? rules.exitOverlay;
        const action = weeklyExitAction(overlay, day.week.exitMarket, s, rangeReduced.has(s.symbol));
        if (s.ema20 <= s.ema120 || s.below >= exitWeeks || fastExit || action === 'exit') {
          exits.add(s.symbol);
          trims.delete(s.symbol);
          opened.fields!.退出依据 = s.ema20 <= s.ema120 ? '周线死叉' :
            action === 'exit' && s.below < exitWeeks ? '反转快退，连续两周低于周 EMA20 且近 63 日收益非正' :
            fastExit && s.below < exitWeeks ? '动量转弱且连续 ' + fade!.weeks + ' 周低于 EMA20' :
            (exitWeeks < rules.exitWeeks ? '大盘弱，' : '') + '连续 ' + exitWeeks + ' 周低于 EMA20';
          opened.fields!.退出信号日 = day.date;
        } else if (rules.trimAbovePct) {
          const p = holdings.positions.find(x => x.symbol === s.symbol)!;
          const factor = ((breadth && !breadth.trim) || budgetVol?.entryOnly ? 1 : pendingFactor) *
            (pastGains?.factor(s.symbol, true) ?? 1);
          const target = sizing?.weekly ? Math.min(baseWeight(s.symbol), volatilityCap(s, rules)) : baseWeight(s.symbol);
          if (p.quantity * s.close / equity > rules.trimAbovePct * (target / weight) * factor / 100) {
            const offset = rules.trimTo && target === weight && factor === 1 ?
              (rules.trimTo === 'inside' ? 1 : -1) * (rules.trimAbovePct / 100 - weight) / 2 : 0;
            const reduction = reduce(s.symbol, p.quantity - equity * (target + offset) * factor / s.close);
            if (offset && reduction > 0) opened.fields!['超重目标% ' + day.date] = round(100 * (target + offset));
            if (reduction > 0) trims.set(s.symbol, Math.max(trims.get(s.symbol) ?? 0, reduction));
          }
        }
        if (action === 'trim' && !exits.has(s.symbol)) {
          const p = holdings.positions.find(x => x.symbol === s.symbol)!;
          const amount = reduce(s.symbol, p.quantity / 2);
          // A simultaneous risk cut is a ceiling on the position, never a second sale.
          if (amount > 0) {
            rangeReduced.add(s.symbol);
            if (amount > (trims.get(s.symbol) ?? 0)) {
              trims.set(s.symbol, amount);
              Object.assign(opened.fields!, { 震荡减仓信号日: day.date, 周线穿越次数: day.week.exitMarket!.crossings });
            }
          }
        }
        if (protect && !taken.has(s.symbol) && !exits.has(s.symbol)) {
          const p = holdings.positions.find(x => x.symbol === s.symbol)!;
          const peak = peaks.get(s.symbol)!;
          if (peak >= p.averageCost * (1 + protect.startPct / 100) && s.close <= peak * (1 - protect.retracePct / 100)) {
            if (rules.winnerGrace && mayWait(s,p.averageCost,day.week.exitMarket!.quarter,!!opened.fields!.延后保护日)) {
              Object.assign(opened.fields!,{延后保护日:day.date,延后收盘:s.close,延后成本:p.averageCost,
                延后峰值:peak,延后周均:s.ema20,延后季度收益:s.mom3!});
              continue;
            }
            if(rules.confirmGain && s.close>s.ema20 && (s.mom3??0)>0){
              opened.fields!['持盈暂缓 '+day.date]='价格高于周 EMA20 且近 63 日收益为正';
              continue;
            }
            taken.add(s.symbol);
            if (protect.retain === 0) {
              exits.add(s.symbol);
              trims.delete(s.symbol);
              Object.assign(opened.fields!, { 退出依据: '周末盈利回撤保护', 退出信号日: day.date });
            } else {
              const fraction=rules.dynamicGain ? gainSale(s,p.averageCost,day.week.exitMarket!.quarter) : 1-protect.retain;
              const amount = reduce(s.symbol, p.quantity * fraction);
              if(rules.dynamicGain)Object.assign(opened.fields!,{动态保护信号日:day.date,动态减仓比例:100*fraction,
                保护成本:p.averageCost,保护周均:s.ema20,保护收盘:s.close,保护季度回报:s.mom3!,保护半年回报:s.mom6,
                保护年度回报:s.mom12,计划保护数量:amount});
              if (amount > 0) {
                trims.set(s.symbol, Math.max(trims.get(s.symbol) ?? 0, amount));
                opened.fields!.盈利保护信号日 = day.date;
                if(rules.restoreWinner)Object.assign(opened.fields!,{保护前峰:peak,保护减股量:amount});
              }
            }
          }
        }
        continue;
      }
      if (active || slowMarket || !reentryFactor) continue;
      if (rules.membership && !indexEntry(s.symbol, day.date, rules.membership)) continue;
      if ((day.members && !day.members.has(s.symbol)) || decision?.excluded.includes(s.symbol)) continue;
      if(rules.sectorStrength)references.set(s.symbol,sectorReference(s,available,groups));
      let score = entryScore(s, entryRules,references.get(s.symbol)?.value);
      if (score === null) continue;
      if (balance?.correlationPenalty && correlation) {
        const held = holdings.positions.filter(p => !isFund(p.symbol) && !exits.has(p.symbol));
        if (held.length) score -= balance.correlationPenalty * held.reduce((sum, p) =>
          sum + Math.max(0, correlation(s.symbol, p.symbol, day.date, 126)), 0) / held.length;
      }
      candidates.push({ s, score });
    }
    if (rules.entry === 'original') continue;
    if (exposure !== undefined) {
      const plannedValue = holdings.positions.reduce((sum, p) => {
        const qty = exits.has(p.symbol) ? 0 : p.quantity - (trims.get(p.symbol) ?? 0);
        return sum + qty * bar(p.symbol).close;
      }, 0);
      buySlots = Math.max(0, Math.floor((exposure / 100 - plannedValue / equity) / weight + 1e-10));
    }
    let continuing = diversify ? holdings.positions
      .filter(p => !isFund(p.symbol) && !exits.has(p.symbol)).map(p => p.symbol) : [];
    // Every decision uses the same survivor list. An exit at the close must not
    // cause a second name to be cut for correlation with an outgoing position.
    if (review && (review.cadence === 'week' || previousReviewMonth !== day.date.slice(0, 7))) {
      previousReviewMonth = day.date.slice(0, 7);
      const common = continuing.length && review.kind !== 'pair' ? basketExposure(continuing,
        (left, right) => correlation!(left, right, day.date, basket!.days)) : undefined;
      for (const symbol of continuing) {
        const s = available.find(x => x.symbol === symbol);
        if (!s) throw new Error('Missing held stock ' + symbol);
        const p = holdings.positions.find(h => h.symbol === symbol)!;
        const peers = review.kind === 'basket' ? [] : continuing.filter(other => other !== symbol &&
          correlation!(symbol, other, day.date, limit!.days) >= limit!.threshold);
        const coRisk = common?.(symbol, stockVol(s, basket!.days === 126 ? 'halfYear' : undefined), basket!.pct);
        const cap = Math.min(coRisk?.limit ?? 1, peers.length >= limit!.blockAt ? baseWeight(symbol) / 2 : 1);
        if (cap >= baseWeight(symbol) || p.quantity * s.close / equity <= cap * rules.trimAbovePct! / (100 * weight)) continue;
        const qty = reduce(symbol, p.quantity - equity * cap / s.close);
        if (qty <= (trims.get(symbol) ?? 0)) continue;
        trims.set(symbol, qty);
        openSignals.get(symbol)!.fields!['持有期分散复核 ' + day.date] =
          '目标 ' + round(100 * cap) + '%，预减 ' + qty + ' 股' +
          (coRisk ? '，组合相关 ' + round(coRisk.correlation) : '') +
          (peers.length ? '，高相关 ' + peers.join('、') : '');
      }
    }
    let rotateFrom:string|undefined, rotateTo:string|undefined;
    const quarter=day.week.exitMarket?.quarter;
    if((rules.leaderSeats||rules.rotateWeak||rules.winnerGrace)&&!Number.isFinite(quarter))throw Error('Missing SPY quarter return');
    if (rules.rotateWeak && continuing.length===capacity && candidates.length) {
      const weak=weakest(available.filter(s=>continuing.includes(s.symbol)));
      if (weak) {
        const survivors=continuing.filter(x=>x!==weak.symbol);
        const held=holdings.positions.find(p=>p.symbol===weak.symbol)!;
        const gross=held.quantity*weak.close*(1-slippageBps/10000);
        const cash=holdings.cash+gross-Math.max(minimumCommission,gross*bps/10000);
        const contenders=candidates.filter(({s})=>upgrade(weak,s,quarter!) && cash>=equity*baseWeight(s.symbol));
        const target=diversifyOrder(contenders,day.date,survivors,
          decision ? {...diversify!,penalty:decision.penalty}:diversify!,capacity,groups,industry,limit!,correlation!)
          .find(c=>c.projected)?.s;
        if(target) {
          rotateTo=target.symbol;
          rotateFrom=weak.symbol;
          continuing=survivors;
          exits.add(rotateFrom);
          trims.delete(rotateFrom);
          Object.assign(openSignals.get(rotateFrom)!.fields!,{退出依据:'满仓强弱替换',退出信号日:day.date,
            替换目标:rotateTo,弱股季度回报:weak.mom3!,弱股半年回报:weak.mom6,弱股年度回报:weak.mom12,
            弱股均线下周数:weak.below,替换前持仓数:survivors.length+1});
        }
      }
    }
    const above=rules.expandBudget ? available.filter(s=>s.close>s.ema20).length:0;
    const expand=!!rules.expandBudget && expandable(above,available.length,quarter!);
    const recoveryCap=expand ? .90 : .75;
    const ranked = diversify ? diversifyOrder(candidates, day.date, continuing,
      decision ? { ...diversify, penalty: decision.penalty } : diversify, rules.expandBudget && !expand ? 15 : capacity, groups,
    industry, limit!, correlation!,{first:rotateTo,
      admit:rules.expandBudget ? (s,n)=>n<15 || (expand && leader(s,quarter!)) : rules.leaderSeats ? (s,n)=>n<capacity-rules.leaderSeats! || leader(s,quarter!):undefined}) : candidates.sort((a, b) => b.score - a.score || a.s.symbol.localeCompare(b.s.symbol));
    const members = basket && (ranked.length || (rules.restoreWinner && continuing.length)) ?
      [...continuing, ...ranked.filter(x => x.projected).map(x => x.s.symbol)] : [];
    // Weight the standardized return series by ex-ante risk. Use the same base target
    // for continuing and planned names without observing tomorrow's prices or fills.
    const coefficients = basket?.weights ? members.map(symbol => {
      const member = available.find(s => s.symbol === symbol);
      if (!member) throw new Error('Missing basket member ' + symbol);
      const risk = baseWeight(symbol) * stockVol(member, basket.days === 126 ? 'halfYear' : undefined);
      return basket.weights === 'root' ? Math.sqrt(risk) :
        basket.weights === 'capped' ? Math.min(risk, basket.pct) : risk;
    }) : undefined;
    const estimate = members.length ? basketExposure(members,
      (left, right) => correlation!(left, right, day.date, basket!.days), coefficients) : undefined;
    const halfYear = members.length && basket?.combine ?
      basketExposure(members, (left, right) => correlation!(left, right, day.date, 126)) : undefined;
    const targets=rules.equalRiskCap ? riskTargets(members,
      symbol=>stockVol(available.find(s=>s.symbol===symbol)!, 'halfYear'),
      (left,right)=>correlation!(left,right,day.date,126),baseWeight) : undefined;
    const state=day.week.exitMarket;
    const rangeCut=!!rules.rangeHalf && halveInRange(state,!!rules.weakRangeOnly);
    const sources=rules.sourceCap && contributionWeeks>=52 && ranked.length ?
      sourceShares(groups,symbol=>pastGains!.contribution(symbol)) : undefined;
    pending = ranked.map(({ s, score, deduction }) => {
      const signal = signalFor(s, score, day.date);
      if(rules.expandBudget) Object.assign(signal.fields!,{宽度样本:available.length,站上均线数:above,允许扩仓:+(expand&&leader(s,quarter!))});
      if(rules.leaderSeats || rules.rotateWeak || rules.leaderRelease || rules.expandBudget) Object.assign(signal.fields!,{
        强势资格:leader(s,quarter!)?1:0,信号季度回报:s.mom3!,同期大盘回报:quarter!});
      if(s.symbol===rotateTo)Object.assign(signal.fields!,{替换来源:rotateFrom!,强股半年回报:s.mom6,强股年度回报:s.mom12});
      const peerStats=references.get(s.symbol);
      if(peerStats)Object.assign(signal.fields!,{'同行样本数':peerStats.count,'行业参考动量%':round(peerStats.value*100),
        '行业参照':peerStats.count>=3?'剔除自身后的同行中位数':'市场贝塔替代'});
      if (rules.membership) signal.fields!.本次在指数内的观察起点 = indexEntry(s.symbol, day.date, rules.membership)!;
      if (rules.rankBy && s.persistence) Object.assign(signal.fields!, {
        '含息半年动量%': round(100 * s.persistence.total6), '含息年动量%': round(100 * s.persistence.total12),
        '日涨跌封顶后半年动量%': round(100 * s.persistence.win6), '日涨跌封顶后年动量%': round(100 * s.persistence.win12),
        '长期上涨日比例%': round(100 * s.persistence.up), '长期上涨量占比%': round(100 * s.persistence.upShare),
        '最大单日涨幅%': round(100 * s.persistence.jump),
      });
      if (s.persistence && rules.rankBy && ['amount', 'normalized', 'halfFlow', 'acrossFlow'].includes(rules.rankBy)) {
        Object.assign(signal.fields!, { '长期上涨成交额占比%': round(100 * s.persistence.upAmount),
          '长期相对量上涨占比%': round(100 * s.persistence.upRelative), '半年上涨量占比%': round(100 * s.persistence.halfShare) });
      }
      if (deduction !== undefined) signal.fields!.预计组合相关及行业扣分 = round(deduction);
      if (scaling) {
        signal.fields!['组合波动年化%'] = scaling.volPct === undefined ? '预热' : round(scaling.volPct);
        signal.fields!['组合波动缩放%'] = round(scaling.factor * 100);
      }
      if (breadth) signal.fields!['站上周均线比例%'] = round(participation);
      if (balance && s.path) Object.assign(signal.fields!, {
        '126 日市场贝塔': round(s.path.beta), '大盘中长线涨跌%': round(100 * s.path.market), '趋势拟合度%': round(s.path.quality * 100), '上涨周占比%': round(s.path.stable * 100),
      });
      if (stop) {
        const pct = entryStopPct(s, rules);
        stops.set(s.symbol, pct);
        signal.fields!['止损幅度%'] = round(pct);
      }
      if (rules.entryDrawdownBudgetPct) signal.fields!['近一年最大回撤%'] = round(s.yearDrawdownPct!);
      if (sizing) {
        signal.fields!['仓位预算波动%'] = round(sizingVolatility(s, rules));
        if (rules.scaleMomentumByVol) signal.fields!['排序波动%'] = round(stockVol(s, rules.riskMeasure));
      } else if (rules.riskMeasure) signal.fields!['排序与预算波动%'] = round(stockVol(s, rules.riskMeasure));
      if (rules.breakout && !s.node && !s.recovery) {
        const high = s.priorHigh![rules.breakout.days];
        signal.marker = '放量突破';
        Object.assign(signal.fields!, { 入场依据: signal.marker, 此前最高收盘: round(high), 五日量比: round(s.volumeRatio!) });
        signal.levels!.push({ label: '突破前高', price: high, color: '#f5c368', style: 2 });
      }
      if (quality?.minUpMonths || mix?.monthBonus) signal.fields!['11 个月中上涨月数'] = positiveMonths(s, rules)!;
      if (quality?.minDipPct) signal.fields!['上月末距年高%'] = round(s.dipPct!);
      if (quality?.maxStretch || mix?.stretchPenalty) signal.fields!['较周 EMA20 乖离%'] = round(100 * (s.close / s.ema20 - 1));
      if (mix?.volumePenalty) signal.fields!.五日量比 = round(s.volumeRatio!);
      if (rules.longTrend) signal.fields!['长期动量年化%'] = round(s.longReturnPct![rules.longTrend.years]!);
      if (rules.pullback) signal.fields!['近期涨跌%'] = round(s.recentPct![rules.pullback.days]);
      if (rules.momentumGate === 'current') {
        const factor = 1 + s.recentPct![21] / 100;
        signal.fields!['6 月动量%'] = round(100 * (factor * (1 + s.mom6) - 1));
        signal.fields!['12 月动量%'] = round(100 * (factor * (1 + s.mom12) - 1));
      }
      const volumeFactor = Math.min(s.contraction ? 1 : confirm?.noContraction ?? 1,
        confirm?.crowded && s.upShare >= confirm.crowded.over ? confirm.crowded.factor : 1);
      if (confirm) signal.fields!['量能新仓比例%'] = round(volumeFactor * 100);
      if (confirm?.minUpSharePct) signal.fields!['未缩量时上涨量门槛%'] = decision?.minUpSharePct ?? confirm.minUpSharePct;
      const contributionFactor = pastGains?.factor(s.symbol, false) ?? 1;
      if (pastGains) Object.assign(signal.fields!, { '历史收益贡献%': round(pastGains.contribution(s.symbol)),
        '收益集中缩放%': round(100 * contributionFactor) });
      const exposureFactor = weightsHeld?.factor(s.symbol) ?? 1;
      if (weightsHeld) Object.assign(signal.fields!, { '历史仓位均值%': round(weightsHeld.mean(s.symbol)),
        '历史仓位缩放%': round(100 * exposureFactor) });
      const first = estimate?.(s.symbol, stockVol(s, basket!.days === 126 ? 'halfYear' : undefined), basket!.pct);
      const second = halfYear?.(s.symbol, stockVol(s, 'halfYear'), basket!.pct);
      const exposureEstimate = first && second ? { ...first,
        ...combinedExposure(first.loading, second.loading, basket!.combine!, basket!.pct) } : first;
      if (first && second) Object.assign(signal.fields!, {
        '63 日共同风险%': round(first.loading), '126 日共同风险%': round(second.loading),
        '126 日组合相关系数': round(second.correlation) });
      if (exposureEstimate) Object.assign(signal.fields!, { 预计组合: members.join('、'),
        组合相关系数: round(exposureEstimate.correlation), '共同风险年化%': round(exposureEstimate.loading),
        '共同风险仓位上限%': round(100 * exposureEstimate.limit) });
      const peer = industry?.peerScale;
      let singleLimit = baseWeight(s.symbol);
      if (peer) {
        const count = 1 + members.filter(y => y !== s.symbol && groups.get(y) === groups.get(s.symbol)).length;
        const scale = Math.min(1, peer.normal / count) ** (peer.method === 'root' ? .5 : 1);
        singleLimit *= scale;
        Object.assign(signal.fields!, { 预计同组数量: count, '同组分散单股限额%': round(singleLimit * 100) });
      }
      const riskTarget=targets?.get(s.symbol);
      const share=sources?.get(groups.get(s.symbol)!)??0;
      const sourceScale=share>.25 ? Math.sqrt(.25/share) : 1;
      if (riskTarget!==undefined) signal.fields!['等风险参考权重%']=round(100*riskTarget);
      if (rules.sourceCap) Object.assign(signal.fields!,{'行业正贡献占比%':round(100*share),
        '来源分散缩放%':round(100*sourceScale),'贡献观察周数':Math.min(contributionWeeks,156)});
      if(rules.consistentMomentum)signal.fields!['前段含息动量%']=round(100*((1+s.persistence!.total12)/(1+s.persistence!.total6)-1));
      if(rules.rangeHalf)signal.fields!['震荡新仓比例%']=rangeCut?50:100;
      const widthTest=rules.breadthMomentum ? breadthSignal(s,day.week!.stocks,quarter!,day.week!.benchMomentum!) : undefined;
      if(widthTest)Object.assign(signal.fields!,{宽度样本:day.week!.stocks.length,站上均线数:widthTest.above,
        跑赢周期数:widthTest.wins,宽度减半:+widthTest.cut,额外减半:+(widthTest.cut&&!rangeCut),
        宽度季度回报:s.mom3!,宽度半年回报:s.mom6,宽度年度回报:s.mom12});
      const size = (rangeCut || widthTest?.cut ? .5 : 1) * Math.min(singleLimit, entryWeight(s, rules), exposureEstimate?.limit ?? 1, riskTarget??1) * sourceScale *
        reentryFactor * volumeFactor * contributionFactor * exposureFactor;
      if (industry?.positionCaps) signal.fields!['分组单股上限%'] = round(100 * baseWeight(s.symbol));
      if (entryMarket) {
        signal.fields!['大盘月涨跌%'] = round(market!.returnsPct![21]!);
        signal.fields!['大盘月波动年化%'] = round(market!.volPct);
      }
      if (recovery) {
        signal.fields!.大盘周线 = day.week!.marketStrong ? '强' : '弱';
        signal.fields!.大盘恢复均线 = round(recoveryAverage!);
      }
      if (reentry || entryMarket || recovery) {
        if (change !== undefined) signal.fields!['大盘动量%'] = round(change);
        signal.fields!['组合回撤%'] = round(drawdownPct);
        signal.fields!['新仓比例%'] = round(reentryFactor * 100);
      }
      sizes.set(s.symbol, size);
      if (rules.entryVolBudgetPct || rules.entryDrawdownBudgetPct || rules.scaleMomentumByVol || reentry || entryMarket ||
        recovery || industry?.positionCaps) {
        if (s.annualVolPct !== undefined) signal.fields!['63 日年化波动%'] = round(s.annualVolPct);
        signal.fields![rules.preSizeAtClose ? '建仓目标%' : '单股建仓上限%'] = round(size * pendingFactor * 100);
      }
      if (rules.preSizeAtClose) {
        const step = lot(s.symbol);
        const quantity = limitAdv(shares(equity * size * pendingFactor, s.close, step), s.adv20, step ?? 1);
        if (maxAdv !== undefined) signal.fields!.近二十日平均成交量 = round(s.adv20! / (step ?? 1));
        if (rules.cleanLookback) signal.fields!.跨源无分歧天数 = s.cleanDays!;
        fixedQuantities.set(s.symbol, quantity);
        signal.fields!.预定股数 = day.lots ? Math.round(quantity / (lot(s.symbol) ?? 1)) : quantity;
        if (day.lots) signal.fields!.每实股折算数量 = lot(s.symbol) ?? 1;
      }
      return signal;
    });
    if (d) for (const s of pending) Object.assign(s.fields!, {
      '组合回撤%': round(drawdownPct), '单股建仓上限%': round((sizes.get(s.symbol) ?? weight) * pendingFactor * 100),
      大盘周线: day.week.marketStrong ? '强' : '弱',
    });
    if (planner && pending.length) {
      const anticipated = holdings.positions.reduce((sum, p) => {
        const sell = exits.has(p.symbol) ? p.quantity : trims.get(p.symbol) ?? 0;
        if (!sell) return sum;
        const value = sell * bar(p.symbol).close * (1 - slippageBps / 10000);
        return sum + value - Math.max(minimumCommission, value * bps / 10000);
      }, holdings.cash);
      const planned = pending.filter((_, j) => ranked[j].projected);
      const targets = planned.map(s => sizes.get(s.symbol)! * pendingFactor);
      const weights = allocateCash(targets, Math.max(0, anticipated) / equity, planner);
      planned.forEach((s, j) => {
        const step = lot(s.symbol) ?? 1;
        // Closing allocation can only reduce the prior order. Preserve an existing volume cap.
        const qty = Math.min(fixedQuantities.get(s.symbol)!, shares(equity * weights[j], bar(s.symbol).close, step));
        fixedQuantities.set(s.symbol, qty);
        Object.assign(s.fields!, { '预计可用现金%': round(100 * anticipated / equity),
          '调整前目标%': round(100 * targets[j]), '建仓目标%': round(100 * weights[j]), 预定股数: Math.round(qty / step) });
      });
    }
    if(dynamic){
      const kept=holdings.positions.filter(p=>!isFund(p.symbol) && !exits.has(p.symbol));
      const valueAfterCuts=()=>kept.reduce((v,p)=>v+(p.quantity-(trims.get(p.symbol)??0))*bar(p.symbol).close,0);
      const before=valueAfterCuts(), ceiling=weeklyLimitPct*equity;
      if(before>ceiling)for(const p of kept){
        const symbol=p.symbol, remaining=p.quantity-(trims.get(symbol)??0);
        const target=floorToLot(remaining*ceiling/before,lot(symbol)??1);
        if(target<=0){
          exits.add(symbol);trims.delete(symbol);
          Object.assign(openSignals.get(symbol)!.fields!,{退出依据:'股票总仓位限制',退出信号日:day.date});
        }else if(target<p.quantity)trims.set(symbol,p.quantity-target);
      }
      weeklyCashRoom=Math.max(0,ceiling-kept.reduce((v,p)=>exits.has(p.symbol)?v:v+
        (p.quantity-(trims.get(p.symbol)??0))*bar(p.symbol).close,0));
      for(const s of pending)Object.assign(s.fields!,{'股票预算%':round(weeklyLimitPct*100),连续确认周数:strongWeeks,
        '股票可用额度':round(weeklyCashRoom)});
    }
    if(rules.expandBudget && !expand) weeklyCashRoom=Infinity;
    if(pool!==undefined || expand){
      const ceilingPct=expand ? 90 : pool!;
      // Lock the cost of fallback orders to the signal close too. Drift alone never forces sales.
      const retained=holdings.positions.reduce((v,p)=>isFund(p.symbol)||exits.has(p.symbol)?v:
        v+(p.quantity-(trims.get(p.symbol)??0))*bar(p.symbol).close,0);
      weeklyCashRoom=Math.max(0,ceilingPct*equity/100-retained);
      for(const s of pending)Object.assign(s.fields!,{'股票预算%':ceilingPct,'股票可用额度':round(weeklyCashRoom),
        '预计留仓金额':round(retained),'收盘账户权益':round(equity)});
    }
    if (reserve?.residualPlan && (fundBuys.length || reserve.treasury || rules.releaseFunds)) {
      let room=weeklyCashRoom;
      planFunds(pending.filter((s,j)=>{
        if(!ranked[j].projected)return false;
        if(!dynamic && pool===undefined && !rules.expandBudget)return true;
        const cost=fixedQuantities.get(s.symbol)!*bar(s.symbol).close;
        if(cost>room+1e-7)return false;
        room-=cost; return true;
      }));
    }
    if(rules.restoreWinner && !active && !slowMarket && reentryFactor===1 && pendingFactor===1 && !rangeCut){
      for(const s of available){
        const sym=s.symbol, original=openSignals.get(sym)?.fields;
        if(!original?.盈利保护信号日 || original.加回计划日 || exits.has(sym) || trims.has(sym) || !s.trend ||
           !leader(s,quarter!) || s.mom6<=0 || s.mom12<=0 || s.yearDrawdownPct===undefined)continue;
        const p=holdings.positions.find(v=>v.symbol===sym)!;
        const risk=targets!.get(sym)!;
        const basketLimit=estimate!(sym,stockVol(s,'halfYear'),basket!.pct).limit;
        const cap=equity*Math.min(baseWeight(sym),entryWeight(s,rules),risk,basketLimit)*(pastGains?.factor(sym,false)??1);
        const units=restoreUnits(p.quantity,Number(original.保护减股量),cap,s.close,Number(original.保护前峰),p.averageCost);
        const step=lot(sym)??1, qty=limitAdv(floorToLot(units,step),s.adv20,step);
        if(qty<=0)continue;
        const signal=signalFor(s,s.mom3!,day.date);
        signal.marker='盈利持仓恢复加仓';
        Object.assign(signal.fields!,{恢复加仓:1,入场依据:signal.marker,保护前峰:original.保护前峰,
          原减仓日:original.盈利保护信号日,保护减股量:original.保护减股量,信号季度回报:s.mom3!,
          同期大盘回报:quarter!,预定股数:Math.round(qty/step),每实股折算数量:step,
          股票金额上限:equity*recoveryCap,单股金额上限:cap,加仓信号股数:p.quantity,原持仓成本:p.averageCost,
          '等风险参考权重%':round(100*risk)});
        original.加回计划日=day.date;
        fixedQuantities.set(sym,qty);
        restores.push(signal);
      }
    }
    signals.push(...pending,...restores);
  }
  // PaperTrader 的逐次成交估值混合了不同时间的标记价，报告与账户快照统一使用同步收盘权益。
  let peak = MOMENTUM_CAPITAL, dd = 0;
  for (const p of equityCurve) {
    peak = Math.max(peak, p.equity);
    dd = Math.max(dd, 1 - p.equity / peak);
  }
  // 只有末日全部平仓之后才将剩余应收折作等值结算，在收入明细中单列，不能用于历史开仓。
  const receivable = income?.receivable ?? 0;
  if (receivable) await store.update(userId, a => { a.cash += receivable; a.realizedPnl += receivable; });
  const unsettled = saleDue + claims.reduce((sum,c) => sum + c.value,0);
  if (unsettled) await store.update(userId, a => { a.cash += unsettled; });
  const account = await trader.summary(userId);
  account.peakEquity = peak;
  account.maxDrawdownPct = round(dd * 100);
  return { equityCurve, trades: account.ledger, signals, account,
    interestLedger: cashTest?.ledger, incomeLedger: income?.ledger, payoutPct: income?.payoutPct, receivable,
    ...(lowFrictionSweep ? { cashSweepCurve, cashSweepLedger: lowFrictionSweep.ledger, dailyCash } : {}),
    avgExposurePct: round(100 * invested / days.length),
    maxWeightPct: round(100 * maxWeight), defense: brake ?
      { ...defense, brakeDates, ...(dynamic || brake.portfolio?.factor || brake.realized ? { partialDates } : {}) } : d ? defense : undefined };
}
