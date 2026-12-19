import { dailyLossFromEquity } from '../broker/daily-equity';
import { accountCurrency, convertWithRates, isSameCurrency, marketCurrency } from '../broker/currency';
import { getUsdExchangeRates } from '../broker/fx';
import { Position, AccountSnapshot } from '../../models/position';
import { ManualPosition, User, getRiskLimits } from '../../models/user';
import { RiskCheckResult } from '../../models/signal';
import { logger } from '../../utils/logger';
import { normalizeSymbol } from '../market-data/symbol';

export interface RiskCheckInput {
  user: User;
  symbol: string;
  market: string;
  suggestedPositionPct: number;
  direction?: 'buy' | 'sell';
  accountSnapshot: AccountSnapshot;
  manualPositions: ManualPosition[];
  /** Positive percentage points lost today; omitted when daily P&L is unavailable. */
  dailyLossPct?: number;
}

const CASH_EQUIVALENT_OR_BOND_SYMBOLS = new Set([
  // US T-Bills / Ultra-Short Treasury / Money Market ETFs
  'SGOV', 'BIL', 'SHV', 'GBIL', 'USFR', 'TFLO', 'TBIL', 'CLIP', 'BOXX',
  'JPST', 'MINT', 'PULS', 'ICSH', 'VMFXX', 'SPAXX', 'SWVXX',
  // US Treasury & Core Fixed-Income Bond ETFs
  'SHY', 'VGSH', 'IEI', 'IEF', 'TLT', 'EDV', 'ZROZ', 'BND', 'AGG',
  'SCHO', 'SCHR', 'GOVT', 'LQD', 'TIP', 'VTIP', 'STIP', 'MUB',
  'VCIT', 'VCSH', 'BSV', 'BIV', 'BLV', 'IGSB', 'IGIB', 'HYG', 'JNK',
  // HK Money Market & Bond ETFs
  '3053.HK', '3096.HK', '3196.HK', '3071.HK', '3122.HK', '3189.HK', '3416.HK', '2819.HK', '2821.HK',
  // A-Share Money Market & Bond ETFs
  '511880.SH', '511990.SH', '511660.SH', '511010.SH', '511090.SH', '511260.SH', '511360.SH',
  // Stablecoins
  'USDT', 'USDC', 'FDUSD', 'DAI', 'TUSD', 'USDS',
]);

/** Cash-equivalent T-Bills, money-market and bond ETFs are defensive holdings, not risky equity exposure. */
export function isCashEquivalentOrBondSymbol(symbol: string): boolean {
  const normalized = (symbol || '').trim().toUpperCase();
  if (!normalized) return false;
  if (CASH_EQUIVALENT_OR_BOND_SYMBOLS.has(normalized)) return true;
  const base = normalized.replace(/\.US$/i, '');
  if (CASH_EQUIVALENT_OR_BOND_SYMBOLS.has(base)) return true;
  // Normalize HK leading zeros (e.g. 03053.HK -> 3053.HK)
  if (/^0+\d+\.HK$/.test(normalized)) {
    const trimmedHk = normalized.replace(/^0+/, '');
    if (CASH_EQUIVALENT_OR_BOND_SYMBOLS.has(trimmedHk)) return true;
  }
  return false;
}

function positionKey(symbol: string, market: string): string {
  try { return `${market}:${normalizeSymbol(symbol, market as Position['market'])}`; }
  catch { return `${market}:${symbol}`; }
}

// 合并持仓：富途 + 用户手动填写（统一换算到账户结算币种）
function mergePositions(
  futuPositions: Position[],
  manualPositions: ManualPosition[],
  targetCurrency: string,
  rates: Record<string, number>,
): Position[] {
  const merged = futuPositions.map(position => {
    const posCurrency = position.currency?.trim() || marketCurrency(position.market);
    const directionSign = Math.sign(position.quantity);
    const signedMarketValue = directionSign !== 0
      ? directionSign * Math.abs(position.marketValue)
      : position.marketValue;
    return {
      ...position,
      marketValue: convertWithRates(signedMarketValue, posCurrency, targetCurrency, rates),
      currency: targetCurrency,
    };
  });
  
  for (const manual of manualPositions) {
    // 检查手动填写的持仓是否更新超过24小时
    const hoursOld = (Date.now() - manual.updatedAt.getTime()) / 3600000;
    if (hoursOld > 24) {
      logger.warn(`User manual position for ${manual.symbol} is ${hoursOld.toFixed(0)}h old, skipping`);
      continue;
    }
    
    const manualValue = convertWithRates(
      manual.quantity * (manual.avgCost ?? 0),
      marketCurrency(manual.market),
      targetCurrency,
      rates,
    );
    const existing = merged.find(
      p => positionKey(p.symbol, p.market) === positionKey(manual.symbol, manual.market)
    );
    
    if (existing) {
      // 相同标的合并市值与方向
      existing.marketValue += manualValue;
      existing.quantity += manual.quantity;
    } else {
      merged.push({
        symbol: manual.symbol,
        market: manual.market,
        quantity: manual.quantity,
        marketValue: manualValue,
        positionPct: 0,
        currency: targetCurrency,
      });
    }
  }
  
  return merged;
}

export function isReducingExposure(
  signedCurrentPositionPct: number,
  deltaPositionPct: number,
): boolean {
  const currentAbs = Math.abs(signedCurrentPositionPct);
  const projectedSigned = signedCurrentPositionPct + deltaPositionPct;
  const projectedAbs = Math.abs(projectedSigned);
  return projectedAbs < currentAbs &&
    Math.sign(projectedSigned) !== -Math.sign(signedCurrentPositionPct);
}

export async function checkRisk(input: RiskCheckInput): Promise<RiskCheckResult & { isReducingExposure?: boolean }> {
  const { user, symbol, market, suggestedPositionPct, accountSnapshot, manualPositions } = input;
  
  const limits = getRiskLimits(user);
  const warningMessages: string[] = [];
  const blockReasons: string[] = [];
  
  // 合并持仓并按需换算到账户结算币种
  const targetCurrency = accountCurrency(accountSnapshot);
  const foreignCurrencies = new Set<string>();
  for (const position of accountSnapshot.positions) {
    const posCurrency = position.currency?.trim() || marketCurrency(position.market);
    if (position.marketValue !== 0 && !isSameCurrency(posCurrency, targetCurrency)) {
      foreignCurrencies.add(posCurrency.toUpperCase());
    }
  }
  for (const manual of manualPositions) {
    const hoursOld = (Date.now() - manual.updatedAt.getTime()) / 3600000;
    if (hoursOld > 24) continue;
    const rawValue = manual.quantity * (manual.avgCost ?? 0);
    const manualCurrency = marketCurrency(manual.market);
    if (rawValue !== 0 && !isSameCurrency(manualCurrency, targetCurrency)) {
      foreignCurrencies.add(manualCurrency);
    }
  }
  const rates = foreignCurrencies.size > 0
    ? await getUsdExchangeRates([targetCurrency, ...foreignCurrencies])
    : {};
  const allPositions = mergePositions(accountSnapshot.positions, manualPositions, targetCurrency, rates);
  const totalAssets = accountSnapshot.totalAssets;
  
  const brokerName = { longbridge: '长桥', futu: '富途' }[accountSnapshot.broker] ?? accountSnapshot.broker;
  const coverageNote = `风控仅覆盖${brokerName}账户，如您在其他平台持有相同标的，请在确认前手动核查总仓位`;
  if (!Number.isFinite(totalAssets) || totalAssets <= 0) {
    return {
      status: 'blocked', currentSinglePositionPct: 0, projectedSinglePositionPct: 0,
      currentTotalPositionPct: 0, projectedTotalPositionPct: 0,
      availableCash: accountSnapshot.availableCash,
      singlePositionLimit: limits.singlePositionLimit, totalPositionLimit: limits.totalPositionLimit,
      warningMessages: [], blockReasons: ['账户总资产无效或小于等于0，无法计算下单仓位'],
      dataSource: accountSnapshot.source, checkedAt: new Date(), coverageNote,
    };
  }

  // 计算当前该标的持仓占比（保留多空方向符号，对外暴露绝对敞口占比）
  const currentSymbolPosition = allPositions.find(
    p => positionKey(p.symbol, p.market) === positionKey(symbol, market)
  );
  const signedSinglePositionPct = currentSymbolPosition
    ? (currentSymbolPosition.marketValue / totalAssets) * 100
    : 0;
  const currentSinglePositionPct = Math.abs(signedSinglePositionPct);
  
  // 计算下单后预计占比
  const delta = (input.direction === 'sell' ? -1 : 1) * suggestedPositionPct;
  const projectedSignedSinglePositionPct = signedSinglePositionPct + delta;
  const projectedSinglePositionPct = Math.abs(projectedSignedSinglePositionPct);
  
  // 当前总仓位：自动剔除债券/美债ETF/货币基金等现金等价防御仓位，仅按风险权益敞口累计
  const isBondOrder = isCashEquivalentOrBondSymbol(symbol);
  let excludedBondPct = 0;
  let currentTotalPositionPct = 0;
  for (const p of allPositions) {
    const pct = (Math.abs(p.marketValue) / totalAssets) * 100;
    if (isCashEquivalentOrBondSymbol(p.symbol)) {
      excludedBondPct += pct;
    } else {
      currentTotalPositionPct += pct;
    }
  }
  const projectedTotalPositionPct = isBondOrder
    ? currentTotalPositionPct
    : currentTotalPositionPct - currentSinglePositionPct + projectedSinglePositionPct;
  const effectiveCoverageNote = excludedBondPct > 0.05
    ? `${coverageNote}（已剔除债券/货基类防御仓位 ${excludedBondPct.toFixed(1)}%，仅按风险资产计算总仓位上限）`
    : coverageNote;
  
  // 判断是否为纯减仓/平空单（同方向减少敞口且未反向翻仓）
  const reducingExposure = isReducingExposure(signedSinglePositionPct, delta);
  const closingPct = Math.sign(delta) === -Math.sign(signedSinglePositionPct)
    ? Math.min(suggestedPositionPct, currentSinglePositionPct)
    : 0;
  const openingExposurePct = Math.max(0, suggestedPositionPct - closingPct);

  // 可用资金 / 保证金检查：平多/平空不占用新资金，开多/开空/加空均按新增敞口校验资金或保证金
  const availableCash = accountSnapshot.availableCash;
  const requiredCash = totalAssets * (openingExposurePct / 100);
  
  // ---- 风控规则检查 ----
  // Count held symbols before netting: opposite holdings at different brokers
  // still represent an open symbol, even when their net quantity is zero.
  // Defensive cash-equivalent/bond ETFs do not consume risky open-position slots.
  const openPositions = new Set([...accountSnapshot.positions,
    ...manualPositions.filter(p => Date.now() - p.updatedAt.getTime() <= 24 * 3600000),
  ].filter(p => Number(p.quantity) !== 0 && !isCashEquivalentOrBondSymbol(p.symbol))
    .map(p => positionKey(p.symbol, p.market)));
  if (!isBondOrder && user.maxOpenPositions != null && !openPositions.has(positionKey(symbol, market)) &&
      openPositions.size >= user.maxOpenPositions) {
    blockReasons.push(`当前持仓标的数${openPositions.size}，已达上限${user.maxOpenPositions}，不能新开标的仓位`);
  }
  const limit = user.maxDailyLossPct;
  const dailyLossPct = input.dailyLossPct ?? accountSnapshot.dailyLossPct ??
    (limit == null ? undefined : await dailyLossFromEquity(user.id, accountSnapshot));
  const dailyLossPassed = limit == null || (accountSnapshot.source === 'live' &&
    Number.isFinite(dailyLossPct) && dailyLossPct! < Number(limit));
  if (!dailyLossPassed) {
    blockReasons.push(accountSnapshot.source !== 'live' || !Number.isFinite(dailyLossPct)
      ? '无法核实当日亏损，已阻止委托'
      : `当日亏损${dailyLossPct!.toFixed(2)}%，已达上限${limit}%`);
  }

  // 规则1：单标的上限（纯减仓/平空单及现金等价/债券ETF豁免拦截）
  if (!reducingExposure && !isBondOrder && projectedSinglePositionPct > limits.singlePositionLimit) {
    if (currentSinglePositionPct >= limits.singlePositionLimit) {
      blockReasons.push(
        `${symbol}当前持仓${currentSinglePositionPct.toFixed(1)}%，已达单标的上限${limits.singlePositionLimit}%`
      );
    } else {
      warningMessages.push(
        `确认后${symbol}将达${projectedSinglePositionPct.toFixed(1)}%，超出上限${limits.singlePositionLimit}%`
      );
    }
  }
  
  // 规则2：总仓位上限（纯减仓/平空单及现金等价/债券ETF豁免拦截）
  if (!reducingExposure && !isBondOrder && projectedTotalPositionPct > limits.totalPositionLimit) {
    if (currentTotalPositionPct >= limits.totalPositionLimit) {
      blockReasons.push(
        `当前风险总仓位${currentTotalPositionPct.toFixed(1)}%，已达上限${limits.totalPositionLimit}%`
      );
    } else {
      warningMessages.push(
        `确认后风险总仓位将达${projectedTotalPositionPct.toFixed(1)}%，超出上限${limits.totalPositionLimit}%`
      );
    }
  }
  
  // 规则3：单笔委托上限（纯减仓/平空单及现金等价/债券ETF豁免拦截）
  if (!reducingExposure && !isBondOrder && Number.isFinite(limits.singleOrderLimit) && suggestedPositionPct > limits.singleOrderLimit) {
    blockReasons.push(
      `单笔委托仓位${suggestedPositionPct.toFixed(1)}%超出单笔上限${limits.singleOrderLimit}%`
    );
  }

  // 规则4：可用资金/保证金检查（纯减仓/平空单不占用资金）
  if (requiredCash > 0 && requiredCash > availableCash) {
    blockReasons.push(
      `可用资金不足，需要约$${requiredCash.toFixed(0)}，当前可用$${availableCash.toFixed(0)}`
    );
  }
  
  // 确定最终状态
  let status: 'pass' | 'warning' | 'blocked';
  if (blockReasons.length > 0) {
    status = 'blocked';
  } else if (warningMessages.length > 0) {
    status = 'warning';
  } else {
    status = 'pass';
  }
  
  return {
    status, dailyLossPassed, dailyLossPct,
    isReducingExposure: reducingExposure,
    currentSinglePositionPct,
    projectedSinglePositionPct,
    currentTotalPositionPct,
    projectedTotalPositionPct,
    availableCash,
    singlePositionLimit: limits.singlePositionLimit,
    totalPositionLimit: limits.totalPositionLimit,
    warningMessages,
    blockReasons,
    dataSource: accountSnapshot.source,
    checkedAt: new Date(),
    coverageNote: effectiveCoverageNote,
  };
}

