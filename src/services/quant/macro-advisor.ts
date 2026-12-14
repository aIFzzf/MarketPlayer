import { logger } from '../../utils/logger';
import type { ChartMarket } from '../../types/market';
import type { Candlestick } from '../market-data/types';
import { getMacroLeiOverview, type MacroLeiIndicator, type MacroLeiOverview } from '../market-data/macro-lei';
import {
  DEFAULT_REGRESSION_SYMBOLS,
  fetchPublicHistory,
  runQuantAutoRegression,
  STRATEGY_PRESETS,
  weightedWinRatePct,
  type RegressionReport,
  type StrategyPreset,
} from './regression';

export type MacroRegimeId = 'expansion' | 'recovery' | 'slowdown' | 'contraction';
export type MacroTone = 'pos' | 'warn' | 'neg';
export type AdvisorMarketKey = 'us' | 'hk' | 'commodity' | 'defensive';
export type MarketStance = 'overweight' | 'neutral' | 'underweight' | 'defensive';

export interface MacroRiskOverlay {
  positionScale: number;
  maxTotalPositionPct: number;
  stopLossPct: number;
  takeProfitPct: number;
  cooldownBars: number;
  disableMeanReversion: boolean;
}

export interface MacroRegimeClassification {
  regime: MacroRegimeId;
  label: string;
  tone: MacroTone;
  summary: string;
  drivers: string[];
  riskOverlay: MacroRiskOverlay;
}

export interface MarketQuantAdvice {
  market: AdvisorMarketKey;
  marketLabel: string;
  stance: MarketStance;
  stanceLabel: string;
  suggestedAllocationPct: number;
  recommendedStrategy: StrategyPreset;
  avoidStrategies: StrategyPreset[];
  symbols: string[];
  rationale: string;
  riskControls: {
    stopLossPct: number;
    takeProfitPct: number;
    positionScale: number;
    cooldownBars: number;
  };
}

export interface MacroQuantAdvice {
  generatedAt: string;
  macroSource: MacroLeiOverview['source'];
  macroFetchedAt: string;
  leiScore: number;
  regime: MacroRegimeId;
  label: string;
  tone: MacroTone;
  summary: string;
  drivers: string[];
  riskOverlay: MacroRiskOverlay;
  marketAdvice: MarketQuantAdvice[];
  disclaimer: string;
}

export interface MacroBacktestMetricsSummary {
  rounds: number;
  sampleCount: number;
  dataMode: 'market' | 'synthetic';
  strategiesUsed: StrategyPreset[];
  stopLossPct: number;
  takeProfitPct: number;
  cooldownBars: number;
  positionScale: number;
  avgReturnPct: number;
  avgAlphaPct: number;
  avgSharpe: number;
  avgWinRatePct: number;
  worstMaxDrawdownPct: number;
  totalPaperTrades: number;
}

export interface MacroGuidedBacktestResult {
  advice: MacroQuantAdvice;
  baselineSummary: MacroBacktestMetricsSummary;
  macroGuidedSummary: MacroBacktestMetricsSummary;
  comparison: {
    returnDeltaPct: number;
    drawdownDeltaPct: number;
    sharpeDelta: number;
  };
  warnings: string[];
}

export const MACRO_ADVISOR_DISCLAIMER =
  '仅供量化研究与决策辅助，不构成投资建议；任何实盘委托均须在交易台二次确认。';

const MEAN_REVERSION_STRATEGIES: readonly StrategyPreset[] = ['rsi_range', 'macd_rsi_or'];

const MARKET_SYMBOLS: Record<AdvisorMarketKey, string[]> = {
  us: ['SPY.US', 'AAPL.US', 'NVDA.US'],
  hk: ['700.HK', '3968.HK', '3033.HK'],
  commodity: ['GC=F'],
  defensive: ['SGOV.US', 'TLT.US'],
};

const MARKET_LABELS: Record<AdvisorMarketKey, string> = {
  us: '美股',
  hk: '港股',
  commodity: '黄金 / 大宗',
  defensive: '防御 / 现金与美债',
};

const STANCE_LABELS: Record<MarketStance, string> = {
  overweight: '超配',
  neutral: '标配',
  underweight: '低配',
  defensive: '防御配置',
};

function findIndicator(overview: MacroLeiOverview, id: string): MacroLeiIndicator | undefined {
  return overview.indicators.find(item => item.id === id);
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function average(values: number[]): number {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
}

export function classifyMacroRegime(overview: MacroLeiOverview): MacroRegimeClassification {
  const score = overview.regimeSummary.score;
  const rateSpreadInd = findIndicator(overview, 'rate_spread');
  const rateSpread =
    rateSpreadInd?.numericValue ??
    roundTo(overview.regimeSummary.latestSpreadBp / 100, 2);
  const claimsInd = findIndicator(overview, 'jobless_claims');
  const ismInd = findIndicator(overview, 'ism_new_orders');
  const creditInd = findIndicator(overview, 'credit_index');
  const nfpInd = findIndicator(overview, 'nfp');
  const hoursInd = findIndicator(overview, 'weekly_hours');
  const permitsInd = findIndicator(overview, 'building_permits');
  const usCnSpreadInd = findIndicator(overview, 'us_cn_spread');
  const hkBalanceInd = findIndicator(overview, 'hk_aggregate_balance');

  const claimsVal = claimsInd?.numericValue;
  const ismVal = ismInd?.numericValue ?? 50;
  const creditVal = creditInd?.numericValue;
  const nfpVal = nfpInd?.numericValue;
  const hoursVal = hoursInd?.numericValue;
  const permitsVal = permitsInd?.numericValue;

  const currentFedFunds = overview.dotPlot.currentFedFunds;
  const dotMedians = overview.dotPlot.latest.medians;
  const dotNearMedian = dotMedians[0] ?? currentFedFunds;
  const dot2027Median = dotMedians[1] ?? overview.regimeSummary.dot2027Median;
  const dotPlotSignalsCuts =
    dot2027Median <= currentFedFunds - 0.25 || dotNearMedian < currentFedFunds;

  const creditStressed =
    (creditVal !== undefined && creditVal > 0.1) || creditInd?.status === 'neg';
  const severeCreditStress = creditVal !== undefined && creditVal >= 0.35;
  const severeLaborStress =
    (claimsVal !== undefined && claimsVal >= 28) ||
    (nfpVal !== undefined && nfpVal < 50);

  const drivers: string[] = [
    `LEI 扩散评分 ${score}/100（扩张 ${overview.regimeSummary.posCount} / 中性 ${overview.regimeSummary.warnCount} / 警戒 ${overview.regimeSummary.negCount}）`,
    `10Y-FedFunds 利差 ${rateSpread >= 0 ? '+' : ''}${rateSpread.toFixed(2)}%`,
  ];

  if (ismInd) {
    drivers.push(`ISM 制造业新订单 ${ismInd.value}`);
  }
  if (creditInd) {
    drivers.push(`领先信贷指数 NFCI ${creditInd.value}（${creditInd.badge}）`);
  }
  if (claimsInd) {
    drivers.push(`初请失业金 ${claimsInd.value}`);
  }
  if (nfpInd) {
    drivers.push(`非农就业 ${nfpInd.value}`);
  }
  if (hoursInd && hoursVal !== undefined && hoursVal < 40.0) {
    drivers.push(`制造业周工时偏弱（${hoursInd.value}）`);
  }
  if (permitsInd && permitsVal !== undefined && permitsVal < 142) {
    drivers.push(`住宅开工许可承压（${permitsInd.value}）`);
  }
  if (dotPlotSignalsCuts) {
    drivers.push(
      `FOMC 点阵图指向降息路径（当前 ${currentFedFunds.toFixed(2)}% → 2027 中位数 ${dot2027Median.toFixed(3)}%）`,
    );
  }
  if (hkBalanceInd) {
    const hkTone =
      hkBalanceInd.numericValue < 500
        ? '港元偏紧'
        : hkBalanceInd.numericValue >= 800
          ? '流动性充裕'
          : '流动性中性';
    drivers.push(`香港银行总结余 ${hkBalanceInd.value}（${hkTone}）`);
  }
  if (usCnSpreadInd) {
    drivers.push(`中美 10Y 利差 ${usCnSpreadInd.value}（${usCnSpreadInd.badge}）`);
  }

  if (score < 35 || severeCreditStress || severeLaborStress) {
    const stressReasons: string[] = [];
    if (score < 35) stressReasons.push(`LEI 评分跌破 35（当前 ${score}）`);
    if (severeCreditStress) stressReasons.push(`信贷条件显著收紧（NFCI ${creditVal?.toFixed(2)}）`);
    if (severeLaborStress) stressReasons.push('劳动力市场出现显著走弱信号');
    return {
      regime: 'contraction',
      label: '收缩 · 避险防御',
      tone: 'neg',
      summary: `${stressReasons.join('，')}；优先压缩权益风险敞口、提高现金与黄金/美债防御比重，禁用左侧抄底策略。`,
      drivers,
      riskOverlay: {
        positionScale: 0.4,
        maxTotalPositionPct: 35,
        stopLossPct: 3.5,
        takeProfitPct: 9,
        cooldownBars: 7,
        disableMeanReversion: true,
      },
    };
  }

  if (score >= 65 && rateSpread > -0.25 && !creditStressed) {
    return {
      regime: 'expansion',
      label: '扩张 · 风险偏好',
      tone: 'pos',
      summary:
        '领先指标多数处于扩张区间，收益率曲线与金融条件保持友好，适合顺势趋势跟踪并适度放宽止盈空间。',
      drivers,
      riskOverlay: {
        positionScale: 1.0,
        maxTotalPositionPct: 80,
        stopLossPct: 6,
        takeProfitPct: 16,
        cooldownBars: 3,
        disableMeanReversion: false,
      },
    };
  }

  if (score >= 50 && (ismVal >= 50 || rateSpread > 0 || dotPlotSignalsCuts)) {
    return {
      regime: 'recovery',
      label: '筑底复苏 · 左侧布局',
      tone: 'pos',
      summary:
        '经济动能边际企稳且具备新订单回暖、利差修复或降息预期催化，适合趋势确认叠加逢低分批布局。',
      drivers,
      riskOverlay: {
        positionScale: 0.85,
        maxTotalPositionPct: 70,
        stopLossPct: 5.5,
        takeProfitPct: 14,
        cooldownBars: 4,
        disableMeanReversion: false,
      },
    };
  }

  return {
    regime: 'slowdown',
    label: '温和放缓 · 防御平衡',
    tone: 'warn',
    summary:
      '宏观景气度边际放缓，需下调权益总仓位并收紧止损与冷静期，避免逆势均值回归策略反复止损。',
    drivers,
    riskOverlay: {
      positionScale: 0.65,
      maxTotalPositionPct: 55,
      stopLossPct: 4.5,
      takeProfitPct: 11,
      cooldownBars: 5,
      disableMeanReversion: true,
    },
  };
}

interface MarketRegimeTemplate {
  stance: MarketStance;
  suggestedAllocationPct: number;
  recommendedStrategy: StrategyPreset;
  avoidStrategies: StrategyPreset[];
  rationale: string;
}

const MARKET_TEMPLATES: Record<MacroRegimeId, Record<AdvisorMarketKey, MarketRegimeTemplate>> = {
  expansion: {
    us: {
      stance: 'overweight',
      suggestedAllocationPct: 45,
      recommendedStrategy: 'ema_cross',
      avoidStrategies: ['rsi_range'],
      rationale: '盈利与资本开支周期上行，美股大盘与科技龙头适合顺势 EMA 趋势跟踪并让利润奔跑。',
    },
    hk: {
      stance: 'overweight',
      suggestedAllocationPct: 25,
      recommendedStrategy: 'kdj_cross',
      avoidStrategies: ['macd_rsi_or'],
      rationale: '全球风险偏好改善叠加金融条件宽松，港股科技与高股息金融适合波段 KDJ 动能捕捉。',
    },
    commodity: {
      stance: 'neutral',
      suggestedAllocationPct: 15,
      recommendedStrategy: 'ema_cross',
      avoidStrategies: ['rsi_range'],
      rationale: '扩张期黄金作为通胀与地缘对冲保留标配仓位，以中长周期趋势跟随为主。',
    },
    defensive: {
      stance: 'underweight',
      suggestedAllocationPct: 15,
      recommendedStrategy: 'rsi_range',
      avoidStrategies: ['kdj_cross'],
      rationale: '仅保留基础现金/短债流动性缓冲，等待回撤或周期切换时再提升防御比重。',
    },
  },
  recovery: {
    us: {
      stance: 'overweight',
      suggestedAllocationPct: 35,
      recommendedStrategy: 'ema_kdj_and',
      avoidStrategies: ['macd_rsi_or'],
      rationale: '复苏初期波动仍存，采用 EMA+KDJ 双重确认策略可在控制假突破的同时捕捉修复主升段。',
    },
    hk: {
      stance: 'overweight',
      suggestedAllocationPct: 25,
      recommendedStrategy: 'kdj_cross',
      avoidStrategies: ['macd_cross'],
      rationale: '降息预期与制造业订单回暖利好估值弹性较高的港股资产，适合 KDJ 拐点右侧介入。',
    },
    commodity: {
      stance: 'overweight',
      suggestedAllocationPct: 20,
      recommendedStrategy: 'ema_cross',
      avoidStrategies: ['rsi_range'],
      rationale: 'FOMC 降息路径预期压低实际利率中枢，黄金趋势胜率提升，宜保持超配顺势持有。',
    },
    defensive: {
      stance: 'neutral',
      suggestedAllocationPct: 20,
      recommendedStrategy: 'rsi_range',
      avoidStrategies: ['kdj_cross'],
      rationale: '保留适度短久期现金与长债配置，兼顾降息资本利得与回撤保护。',
    },
  },
  slowdown: {
    us: {
      stance: 'neutral',
      suggestedAllocationPct: 25,
      recommendedStrategy: 'ema_kdj_and',
      avoidStrategies: ['rsi_range', 'macd_rsi_or'],
      rationale: '增速放缓阶段分化加剧，仅在 EMA 与 KDJ 共振确认时参与龙头趋势，禁用左侧抄底。',
    },
    hk: {
      stance: 'underweight',
      suggestedAllocationPct: 15,
      recommendedStrategy: 'kdj_cross',
      avoidStrategies: ['rsi_range', 'macd_rsi_or'],
      rationale: '外需与风险偏好承压，压低港股仓位上限并严格执行 4.5% 止损与 5 根 K 线冷静期。',
    },
    commodity: {
      stance: 'overweight',
      suggestedAllocationPct: 25,
      recommendedStrategy: 'ema_cross',
      avoidStrategies: ['rsi_range'],
      rationale: '放缓期避险与降息定价共振，黄金具备较强抗跌与趋势延续特征，提升至超配。',
    },
    defensive: {
      stance: 'defensive',
      suggestedAllocationPct: 35,
      recommendedStrategy: 'ema_cross',
      avoidStrategies: ['macd_rsi_or'],
      rationale: '提高短债现金（SGOV）与长久期美债（TLT）防御底仓，平滑组合最大回撤。',
    },
  },
  contraction: {
    us: {
      stance: 'underweight',
      suggestedAllocationPct: 10,
      recommendedStrategy: 'ema_kdj_and',
      avoidStrategies: ['rsi_range', 'macd_rsi_or', 'kdj_cross'],
      rationale: '收缩/信贷收紧期严格压缩权益暴露，仅允许高确定性趋势共振小仓位试探，杜绝逆势接飞刀。',
    },
    hk: {
      stance: 'underweight',
      suggestedAllocationPct: 10,
      recommendedStrategy: 'ema_kdj_and',
      avoidStrategies: ['rsi_range', 'macd_rsi_or', 'kdj_cross'],
      rationale: '流动性收紧对离岸市场冲击较大，严控单笔止损 3.5% 并拉长止损后冷静期至 7 根 K 线。',
    },
    commodity: {
      stance: 'overweight',
      suggestedAllocationPct: 30,
      recommendedStrategy: 'ema_cross',
      avoidStrategies: ['rsi_range', 'macd_rsi_or'],
      rationale: '避险买盘与宽松预期强化黄金配置价值，作为收缩期的核心趋势对冲资产。',
    },
    defensive: {
      stance: 'defensive',
      suggestedAllocationPct: 50,
      recommendedStrategy: 'ema_cross',
      avoidStrategies: ['rsi_range', 'macd_rsi_or'],
      rationale: '现金为王并配置高信用美债 ETF（SGOV/TLT），守住本金并等待 LEI 触底回升。',
    },
  },
};

function buildHkLiquidityNote(overview: MacroLeiOverview): string {
  const hkBalanceInd = findIndicator(overview, 'hk_aggregate_balance');
  const usCnSpreadInd = findIndicator(overview, 'us_cn_spread');
  const parts: string[] = [];

  if (hkBalanceInd) {
    const val = hkBalanceInd.numericValue;
    if (val < 500) {
      parts.push(`香港银行总结余 ${hkBalanceInd.value}（<500亿港元，港元流动性偏紧/HIBOR 承压，宜控制追高节奏）`);
    } else if (val >= 800) {
      parts.push(`香港银行总结余 ${hkBalanceInd.value}（流动性充裕，支撑港股估值修复）`);
    } else {
      parts.push(`香港银行总结余 ${hkBalanceInd.value}（港元流动性中性）`);
    }
  }

  if (usCnSpreadInd) {
    const spread = usCnSpreadInd.numericValue;
    if (spread > 2.6) {
      parts.push(`中美 10Y 利差 ${usCnSpreadInd.value}（利差偏宽，注意 USD/CNY 与外资流向扰动）`);
    } else if (spread <= 1.8) {
      parts.push(`中美 10Y 利差 ${usCnSpreadInd.value}（利差收窄，利好外资回流港股）`);
    } else {
      parts.push(`中美 10Y 利差 ${usCnSpreadInd.value}（汇率压力可控）`);
    }
  }

  return parts.length ? ` 跨境流动性：${parts.join('；')}。` : '';
}

export function buildMacroQuantAdvice(overview: MacroLeiOverview): MacroQuantAdvice {
  const classification = classifyMacroRegime(overview);
  const templates = MARKET_TEMPLATES[classification.regime];
  const markets: AdvisorMarketKey[] = ['us', 'hk', 'commodity', 'defensive'];
  const hkLiquidityNote = buildHkLiquidityNote(overview);

  const marketAdvice: MarketQuantAdvice[] = markets.map(market => {
    const tpl = templates[market];
    const rationale = market === 'hk' ? `${tpl.rationale}${hkLiquidityNote}` : tpl.rationale;
    return {
      market,
      marketLabel: MARKET_LABELS[market],
      stance: tpl.stance,
      stanceLabel: STANCE_LABELS[tpl.stance],
      suggestedAllocationPct: tpl.suggestedAllocationPct,
      recommendedStrategy: tpl.recommendedStrategy,
      avoidStrategies: [...tpl.avoidStrategies],
      symbols: [...MARKET_SYMBOLS[market]],
      rationale,
      riskControls: {
        stopLossPct: classification.riskOverlay.stopLossPct,
        takeProfitPct: classification.riskOverlay.takeProfitPct,
        positionScale: classification.riskOverlay.positionScale,
        cooldownBars: classification.riskOverlay.cooldownBars,
      },
    };
  });

  return {
    generatedAt: new Date().toISOString(),
    macroSource: overview.source,
    macroFetchedAt: overview.fetchedAt,
    leiScore: overview.regimeSummary.score,
    regime: classification.regime,
    label: classification.label,
    tone: classification.tone,
    summary: classification.summary,
    drivers: classification.drivers,
    riskOverlay: classification.riskOverlay,
    marketAdvice,
    disclaimer: MACRO_ADVISOR_DISCLAIMER,
  };
}

export async function getMacroQuantAdvice(options?: {
  forceRefresh?: boolean;
}): Promise<MacroQuantAdvice> {
  const overview = await getMacroLeiOverview(Boolean(options?.forceRefresh));
  return buildMacroQuantAdvice(overview);
}

function summarizeReport(
  report: RegressionReport,
  params: {
    strategiesUsed: StrategyPreset[];
    stopLossPct: number;
    takeProfitPct: number;
    cooldownBars: number;
    positionScale: number;
  },
): MacroBacktestMetricsSummary {
  const eligible = report.results.filter(row => row.dataSource !== 'synthetic');
  const rows = eligible.length ? eligible : report.results;
  const dataMode: 'market' | 'synthetic' = eligible.length ? 'market' : 'synthetic';

  const avgReturnPct = average(rows.map(row => row.metrics.returnPct));
  const avgAlphaPct = average(rows.map(row => row.metrics.alphaPct));
  const avgSharpe = average(rows.map(row => row.metrics.sharpe));
  const avgWinRatePct = weightedWinRatePct(rows);
  const worstDrawdownPct = rows.length
    ? Math.max(...rows.map(row => row.metrics.maxDrawdownPct))
    : 0;
  const totalPaperTrades = rows.reduce((sum, row) => sum + row.metrics.paperTrades, 0);

  return {
    rounds: report.rounds,
    sampleCount: rows.length,
    dataMode,
    strategiesUsed: params.strategiesUsed,
    stopLossPct: params.stopLossPct,
    takeProfitPct: params.takeProfitPct,
    cooldownBars: params.cooldownBars,
    positionScale: params.positionScale,
    avgReturnPct: roundTo(avgReturnPct, 2),
    avgAlphaPct: roundTo(avgAlphaPct, 2),
    avgSharpe: roundTo(avgSharpe, 3),
    avgWinRatePct: roundTo(avgWinRatePct, 2),
    worstMaxDrawdownPct: roundTo(worstDrawdownPct, 2),
    totalPaperTrades,
  };
}

export async function runMacroGuidedBacktest(options?: {
  forceRefresh?: boolean;
  rounds?: number;
  fetchMarketData?: boolean;
  fetchCandlesticks?: (symbol: string, market: ChartMarket) => Promise<Candlestick[]>;
}): Promise<MacroGuidedBacktestResult> {
  const rounds = Math.min(10, Math.max(1, Math.trunc(options?.rounds ?? 5)));
  const fetchMarketData = options?.fetchMarketData ?? (process.env.NODE_ENV !== 'test');
  const advice = await getMacroQuantAdvice({ forceRefresh: options?.forceRefresh });

  const symbols = DEFAULT_REGRESSION_SYMBOLS.map(item => ({ ...item }));
  const baselineStrategies: StrategyPreset[] = [...STRATEGY_PRESETS];

  const recommendedSet = new Set<StrategyPreset>();
  for (const item of advice.marketAdvice) {
    if (item.market === 'defensive') continue;
    if (
      advice.riskOverlay.disableMeanReversion &&
      MEAN_REVERSION_STRATEGIES.includes(item.recommendedStrategy)
    ) {
      continue;
    }
    recommendedSet.add(item.recommendedStrategy);
  }
  const guidedStrategies: StrategyPreset[] = recommendedSet.size
    ? [...recommendedSet]
    : ['ema_kdj_and', 'ema_cross'];

  // Share fetched historical bars between baseline and macro-guided runs so they compare identically.
  const barCache = new Map<string, Promise<Candlestick[]>>();
  const baseFetcher = options?.fetchCandlesticks ?? (fetchMarketData ? fetchPublicHistory : undefined);
  const cachedFetcher = baseFetcher
    ? (symbol: string, market: ChartMarket): Promise<Candlestick[]> => {
        const key = `${market}:${symbol}`;
        let pending = barCache.get(key);
        if (!pending) {
          pending = baseFetcher(symbol, market);
          barCache.set(key, pending);
        }
        return pending;
      }
    : undefined;

  const baselineCooldownBars = 5;

  // Strictly isolated offline paper-trading comparison; never touches live brokers.
  const [baselineReport, guidedReport] = await Promise.all([
    runQuantAutoRegression({
      rounds,
      symbols,
      strategies: baselineStrategies,
      fetchMarketData,
      stopLossPct: 5,
      takeProfitPct: 10,
      cooldownBars: baselineCooldownBars,
      positionScale: 1,
      ...(cachedFetcher ? { fetchCandlesticks: cachedFetcher } : {}),
    }),
    runQuantAutoRegression({
      rounds,
      symbols,
      strategies: guidedStrategies,
      fetchMarketData,
      stopLossPct: advice.riskOverlay.stopLossPct,
      takeProfitPct: advice.riskOverlay.takeProfitPct,
      cooldownBars: advice.riskOverlay.cooldownBars,
      positionScale: advice.riskOverlay.positionScale,
      ...(cachedFetcher ? { fetchCandlesticks: cachedFetcher } : {}),
    }),
  ]);

  const baselineSummary = summarizeReport(baselineReport, {
    strategiesUsed: baselineStrategies,
    stopLossPct: 5,
    takeProfitPct: 10,
    cooldownBars: baselineCooldownBars,
    positionScale: 1,
  });

  const macroGuidedSummary = summarizeReport(guidedReport, {
    strategiesUsed: guidedStrategies,
    stopLossPct: advice.riskOverlay.stopLossPct,
    takeProfitPct: advice.riskOverlay.takeProfitPct,
    cooldownBars: advice.riskOverlay.cooldownBars,
    positionScale: advice.riskOverlay.positionScale,
  });

  const warningsSet = new Set<string>([...baselineReport.warnings, ...guidedReport.warnings]);
  if (baselineSummary.dataMode === 'synthetic' || macroGuidedSummary.dataMode === 'synthetic') {
    const fallbackWarning =
      'Historical market data unavailable; macro-guided backtest fell back to synthetic bars (engineering check only).';
    warningsSet.add(fallbackWarning);
    logger.warn('Macro-guided backtest fell back to synthetic bars', {
      regime: advice.regime,
      fetchMarketData,
      baselineDataMode: baselineSummary.dataMode,
      guidedDataMode: macroGuidedSummary.dataMode,
    });
  }

  return {
    advice,
    baselineSummary,
    macroGuidedSummary,
    comparison: {
      returnDeltaPct: roundTo(
        macroGuidedSummary.avgReturnPct - baselineSummary.avgReturnPct,
        2,
      ),
      drawdownDeltaPct: roundTo(
        macroGuidedSummary.worstMaxDrawdownPct - baselineSummary.worstMaxDrawdownPct,
        2,
      ),
      sharpeDelta: roundTo(
        macroGuidedSummary.avgSharpe - baselineSummary.avgSharpe,
        3,
      ),
    },
    warnings: [...warningsSet],
  };
}
