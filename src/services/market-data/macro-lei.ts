import axios from 'axios';
import { logger } from '../../utils/logger';
import { getForwardMacroTimeline, type MacroTimelineEvent } from './macro-timeline';

export type MacroLeiCategory = 'labor' | 'consumption' | 'investment' | 'market' | 'global_liquidity';
export type MacroLeiStatus = 'pos' | 'warn' | 'neg';

export interface MacroLeiCategoryMeta {
  id: MacroLeiCategory;
  icon: string;
  label: string;
  title: string;
  desc: string;
}

export const MACRO_LEI_CATEGORIES: MacroLeiCategoryMeta[] = [
  { id: 'labor', icon: '👷', label: '劳动力', title: '劳动力市场（Labor Market）', desc: '就业与工时是经济拐点最敏感的先行与同步锚' },
  { id: 'consumption', icon: '🛒', label: '消费与预期', title: '消费与经济预期（Consumption & Expectations）', desc: '占美国 GDP 约 70%，决定需求韧性与盈利前景' },
  { id: 'investment', icon: '🏗️', label: '投资与信贷', title: '投资、地产与信贷（Investment & Credit）', desc: '资本开支、制造业新订单、地产开工与金融条件' },
  { id: 'market', icon: '📈', label: '利差与股市', title: '利率预期与权益市场（Rates & Equities）', desc: '收益率曲线定价未来政策路径，股市领先基本面 3–6 个月' },
  { id: 'global_liquidity', icon: '🌏', label: '跨境利差与港股', title: '跨境利差与港股流动性（FX Rate Spreads & HK Liquidity）', desc: '美日/美欧/中美利差驱动汇率与套息资金，香港银行总结余锚定港股流动性' },
];

export interface FredPoint {
  day: string;
  value: number;
}

export interface MacroLeiIndicator {
  id: string;
  cat: MacroLeiCategory;
  name: string;
  en: string;
  fredSeries?: string;
  value: string;
  prev: string;
  numericValue: number;
  numericPrev: number;
  status: MacroLeiStatus;
  badge: string;
  note: string;
  implication: string;
  series: number[];
  dates: string[];
  latestDate: string;
  source: 'FRED' | 'HKMA' | 'Eastmoney' | 'Yahoo' | 'baseline';
  url: string;
  secondaryUrl?: string;
}

export interface DotPlotSnapshot {
  label: string;
  years: string[];
  medians: number[];
  dots: number[][];
}

export interface SpreadPoint {
  label: string;
  t10: number;
  ff: number;
  spread: number;
}

export interface MacroLeiOverview {
  fetchedAt: string;
  source: 'live' | 'partial' | 'fallback';
  liveCount: number;
  totalFredSeries: number;
  staleCount?: number;
  degraded?: boolean;
  cacheTtlSeconds?: number;
  regimeSummary: {
    score: number;
    label: string;
    status: MacroLeiStatus;
    posCount: number;
    warnCount: number;
    negCount: number;
    summaryText: string;
    latestSpreadBp: number;
    latest10Y: number;
    latestFedFunds: number;
    latestNfp: string;
    latestUnrate: string;
    latestClaims: string;
    dot2027Median: number;
  };
  dotPlot: {
    currentFedFunds: number;
    latest: DotPlotSnapshot;
    prev: DotPlotSnapshot;
  };
  spreadSeries: {
    '1y': SpreadPoint[];
    '3y': SpreadPoint[];
    '5y': SpreadPoint[];
  };
  indicators: MacroLeiIndicator[];
  timeline: MacroTimelineEvent[];
}

const FRED_SERIES_IDS = [
  'PAYEMS',
  'UNRATE',
  'AWHMAN',
  'ICSA',
  'AMTMNO',
  'UMCSENT',
  'NEWORDER',
  'PERMIT',
  'NFCI',
  'DGS10',
  'FEDFUNDS',
  'SP500',
  'IRLTLT01JPM156N',
  'IRLTLT01EZM156N',
] as const;

export const HKMA_AGGREGATE_BALANCE_URL =
  'https://api.hkma.gov.hk/public/market-data-and-statistics/daily-monetary-statistics/daily-figures-interbank-liquidity?pagesize=60';

export const YAHOO_USD_JPY_URL =
  'https://query1.finance.yahoo.com/v8/finance/chart/JPY=X?range=6mo&interval=1d';

export const EASTMONEY_CN10Y_URL =
  'https://datacenter.eastmoney.com/api/data/get?type=RPTA_WEB_TREASURYYIELD&sty=SOLAR_DATE,EMM00166466,EMG00001310&st=SOLAR_DATE&sr=-1&p=1&ps=500';

export const EASTMONEY_ISM_PMI_URL =
  'https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPT_ECONOMICVALUE_USA&columns=REPORT_DATE,VALUE&filter=(INDICATOR_ID=%22EMG00002790%22)&pageSize=24&sortColumns=REPORT_DATE&sortTypes=-1';

export const EASTMONEY_US_MACRO_URL =
  'https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPT_ECONOMICVALUE_USA&columns=INDICATOR_ID,REPORT_DATE,VALUE&filter=(INDICATOR_ID%20in%20(%22EMG00152118%22,%22EMG00001039%22,%22EMG00002846%22,%22EMG00342254%22,%22EMG00003224%22,%22EMG00342250%22,%22EMG00358536%22))&pageSize=300&sortColumns=REPORT_DATE&sortTypes=-1';

export const BLS_WEEKLY_HOURS_URL =
  'https://api.bls.gov/publicAPI/v1/timeseries/data/CES3000000007';

export const CHICAGO_FED_NFCI_URL =
  'https://www.chicagofed.org/-/media/publications/nfci/nfci-data-series-csv.csv';

export const YAHOO_SP500_URL =
  'https://query1.finance.yahoo.com/v8/finance/chart/%5EGSPC?range=1y&interval=1d';

export const JAPAN_MOF_JGB_URL =
  'https://www.mof.go.jp/english/policy/jgbs/reference/interest_rate/jgbcme.csv';

export const JAPAN_MOF_JGB_HIST_URL =
  'https://www.mof.go.jp/english/policy/jgbs/reference/interest_rate/historical/jgbcme_all.csv';

export const ECB_EU10Y_URL =
  'https://data-api.ecb.europa.eu/service/data/YC/B.U2.EUR.4F.G_N_A.SV_C_YM.SR_10Y?lastNObservations=260&detail=dataonly&format=csvdata';

type FredSeriesId = (typeof FRED_SERIES_IDS)[number];

const CACHE_TTL_MS = 10 * 60 * 1000;
const DEGRADED_CACHE_TTL_MS = 30 * 1000;
const LAST_GOOD_TTL_MS = 24 * 60 * 60 * 1000;
const FRED_TIMEOUT_MS = 4500;
const FALLBACK_SOURCE_TIMEOUT_MS = 9000;
const FRED_CONCURRENCY = 4;
const FRED_FAIL_FAST_THRESHOLD = 2;
const MIN_RELIABLE_LIVE_COUNT = 10;

const BASELINE_DOT_PLOT: MacroLeiOverview['dotPlot'] = {
  currentFedFunds: 3.75,
  latest: {
    label: '最新 SEP（2026 Q4）',
    years: ['2026', '2027', '2028', '长期'],
    medians: [3.625, 3.125, 2.875, 2.875],
    dots: [
      [3.875, 3.875, 3.875, 3.625, 3.625, 3.625, 3.625, 3.625, 3.625, 3.625, 3.625, 3.375, 3.375, 3.375, 3.375, 3.375, 3.125, 3.125, 2.875],
      [3.625, 3.625, 3.375, 3.375, 3.375, 3.125, 3.125, 3.125, 3.125, 3.125, 3.125, 2.875, 2.875, 2.875, 2.875, 2.625, 2.625, 2.625, 2.375],
      [3.375, 3.125, 3.125, 3.125, 2.875, 2.875, 2.875, 2.875, 2.875, 2.875, 2.875, 2.625, 2.625, 2.625, 2.625, 2.625, 2.375, 2.375, 2.375],
      [3.50, 3.25, 3.25, 3.00, 3.00, 3.00, 3.00, 2.875, 2.875, 2.875, 2.875, 2.75, 2.75, 2.75, 2.75, 2.50, 2.50, 2.50, 2.50],
    ],
  },
  prev: {
    label: '上次对比（2026 Q3）',
    years: ['2026', '2027', '2028', '长期'],
    medians: [3.875, 3.375, 3.0, 2.875],
    dots: [
      [4.125, 4.125, 3.875, 3.875, 3.875, 3.875, 3.875, 3.875, 3.875, 3.875, 3.625, 3.625, 3.625, 3.625, 3.625, 3.375, 3.375, 3.375, 3.125],
      [3.875, 3.625, 3.625, 3.625, 3.375, 3.375, 3.375, 3.375, 3.375, 3.375, 3.125, 3.125, 3.125, 3.125, 2.875, 2.875, 2.875, 2.625, 2.625],
      [3.50, 3.375, 3.375, 3.125, 3.125, 3.125, 3.00, 3.00, 3.00, 3.00, 3.00, 2.875, 2.875, 2.875, 2.75, 2.75, 2.625, 2.625, 2.50],
      [3.50, 3.25, 3.25, 3.00, 3.00, 3.00, 2.875, 2.875, 2.875, 2.875, 2.875, 2.75, 2.75, 2.75, 2.75, 2.50, 2.50, 2.50, 2.50],
    ],
  },
};

const BASELINE_SPREAD_SERIES: MacroLeiOverview['spreadSeries'] = {
  '1y': [
    { label: '26Q1', t10: 4.25, ff: 4.5, spread: -0.25 },
    { label: '26Q2', t10: 4.42, ff: 4.25, spread: 0.17 },
    { label: '26Q3', t10: 4.18, ff: 4.0, spread: 0.18 },
    { label: '26Q4', t10: 4.37, ff: 3.75, spread: 0.62 },
  ],
  '3y': [
    { label: '24Q1', t10: 4.2, ff: 5.33, spread: -1.13 },
    { label: '24Q2', t10: 4.45, ff: 5.33, spread: -0.88 },
    { label: '24Q3', t10: 3.85, ff: 5.0, spread: -1.15 },
    { label: '24Q4', t10: 4.3, ff: 4.5, spread: -0.2 },
    { label: '25Q1', t10: 4.55, ff: 4.5, spread: 0.05 },
    { label: '25Q2', t10: 4.4, ff: 4.25, spread: 0.15 },
    { label: '25Q3', t10: 4.22, ff: 4.25, spread: -0.03 },
    { label: '25Q4', t10: 4.35, ff: 4.0, spread: 0.35 },
    { label: '26Q1', t10: 4.25, ff: 4.0, spread: 0.25 },
    { label: '26Q2', t10: 4.42, ff: 3.88, spread: 0.54 },
    { label: '26Q3', t10: 4.18, ff: 3.75, spread: 0.43 },
    { label: '26Q4', t10: 4.37, ff: 3.75, spread: 0.62 },
  ],
  '5y': [
    { label: '22Q1', t10: 2.35, ff: 0.33, spread: 2.02 },
    { label: '22Q3', t10: 3.8, ff: 3.08, spread: 0.72 },
    { label: '23Q1', t10: 3.6, ff: 4.83, spread: -1.23 },
    { label: '23Q3', t10: 4.6, ff: 5.33, spread: -0.73 },
    { label: '24Q1', t10: 4.2, ff: 5.33, spread: -1.13 },
    { label: '24Q3', t10: 3.85, ff: 5.0, spread: -1.15 },
    { label: '25Q1', t10: 4.55, ff: 4.5, spread: 0.05 },
    { label: '25Q3', t10: 4.22, ff: 4.25, spread: -0.03 },
    { label: '26Q1', t10: 4.25, ff: 4.0, spread: 0.25 },
    { label: '26Q4', t10: 4.37, ff: 3.75, spread: 0.62 },
  ],
};

const BASELINE_DATES = [
  '2025-12-01', '2026-01-01', '2026-02-01', '2026-03-01',
  '2026-04-01', '2026-05-01', '2026-06-01', '2026-07-01',
  '2026-08-01', '2026-09-01', '2026-10-01', '2026-11-01',
];

function baselineIndicators(): MacroLeiIndicator[] {
  return [
    {
      id: 'nfp',
      cat: 'labor',
      name: '非农就业人数（NFP）',
      en: 'Non-Farm Payrolls · 月度',
      fredSeries: 'PAYEMS',
      value: '+185K',
      prev: '前值 +162K',
      numericValue: 185,
      numericPrev: 162,
      status: 'pos',
      badge: '就业稳健',
      note: '新增就业高于 15 万荣枯线，失业率 4.1%，支撑软着陆预期。',
      implication: '若连续两月跌破 +100K 且失业率突破 4.5%（萨姆规则），需提高防御配置（美债/黄金）。',
      series: [142, 158, 175, 130, 148, 165, 190, 155, 149, 170, 162, 185],
      dates: [...BASELINE_DATES],
      latestDate: BASELINE_DATES[BASELINE_DATES.length - 1],
      source: 'baseline',
      url: 'https://tradingeconomics.com/united-states/non-farm-payrolls',
    },
    {
      id: 'weekly_hours',
      cat: 'labor',
      name: '制造业平均每周工作小时数',
      en: 'Average Weekly Hours (Manufacturing) · LEI',
      fredSeries: 'AWHMAN',
      value: '40.1 小时',
      prev: '前值 40.3 小时',
      numericValue: 40.1,
      numericPrev: 40.3,
      status: 'warn',
      badge: '小幅走弱',
      note: '企业在裁员前通常会先削减加班工时，该指标领先就业拐点 1–2 个季度。',
      implication: '持续低于 40.0 小时往往预示制造业景气收缩，不利于周期股与工业品。',
      series: [40.8, 40.7, 40.6, 40.6, 40.5, 40.4, 40.4, 40.3, 40.2, 40.3, 40.3, 40.1],
      dates: [...BASELINE_DATES],
      latestDate: BASELINE_DATES[BASELINE_DATES.length - 1],
      source: 'baseline',
      url: 'https://tradingeconomics.com/united-states/average-weekly-hours',
    },
    {
      id: 'jobless_claims',
      cat: 'labor',
      name: '平均每周初请失业金人数',
      en: 'Initial Jobless Claims · LEI 高频',
      fredSeries: 'ICSA',
      value: '21.8 万',
      prev: '前值 22.4 万',
      numericValue: 21.8,
      numericPrev: 22.4,
      status: 'pos',
      badge: '低位健康',
      note: '每周四公布的高频劳动力温度计，远低于 30 万衰退警戒线。',
      implication: '4 周移动均值快速升破 26–30 万时，通常伴随美债收益率急跌与科技股波动放大。',
      series: [23.1, 22.8, 24.2, 23.5, 22.9, 21.7, 22.3, 23.0, 22.5, 22.1, 22.4, 21.8],
      dates: [...BASELINE_DATES],
      latestDate: BASELINE_DATES[BASELINE_DATES.length - 1],
      source: 'baseline',
      url: 'https://tradingeconomics.com/united-states/jobless-claims',
    },
    {
      id: 'mfg_pmi',
      cat: 'consumption',
      name: '制造业消费品和原材料新订单 / PMI',
      en: 'Manufacturing New Orders & PMI · LEI',
      fredSeries: 'AMTMNO',
      value: '+0.8% MoM',
      prev: '前值 -0.2% MoM',
      numericValue: 0.8,
      numericPrev: -0.2,
      status: 'pos',
      badge: '订单回暖',
      note: '制造业新订单环比转正，反映下游消费品补库与原材料需求边际改善。',
      implication: '制造业新订单连续扩张且 PMI 站上 50 时，顺周期板块、港股及工业金属胜率提升。',
      series: [-0.4, 0.2, 0.5, -0.3, 0.1, 0.4, 0.3, -0.1, 0.2, 0.4, -0.2, 0.8],
      dates: [...BASELINE_DATES],
      latestDate: BASELINE_DATES[BASELINE_DATES.length - 1],
      source: 'baseline',
      url: 'https://tradingeconomics.com/united-states/manufacturing-pmi',
    },
    {
      id: 'consumer_exp',
      cat: 'consumption',
      name: '平均消费者商业与经济预期',
      en: 'Consumer Sentiment & Business Expectations · LEI',
      fredSeries: 'UMCSENT',
      value: '74.2',
      prev: '前值 76.5',
      numericValue: 74.2,
      numericPrev: 76.5,
      status: 'warn',
      badge: '中性偏谨慎',
      note: '密歇根消费者信心与预期指标，反映居民对未来 6 个月收入与就业信心。',
      implication: '预期指数跌破 70 往往领先可选消费营收增速下滑 1–2 个季度。',
      series: [78.0, 77.4, 79.1, 76.8, 75.2, 74.9, 76.1, 77.2, 76.9, 76.0, 76.5, 74.2],
      dates: [...BASELINE_DATES],
      latestDate: BASELINE_DATES[BASELINE_DATES.length - 1],
      source: 'baseline',
      url: 'https://tradingeconomics.com/united-states/consumer-confidence',
    },
    {
      id: 'cap_goods',
      cat: 'investment',
      name: '制造业非国防资本品(不含飞机)新订单',
      en: 'Non-Defense Capital Goods Orders ex-Aircraft · LEI',
      fredSeries: 'NEWORDER',
      value: '+0.6% MoM',
      prev: '前值 +0.2% MoM',
      numericValue: 0.6,
      numericPrev: 0.2,
      status: 'pos',
      badge: 'CapEx 回暖',
      note: '核心企业设备投资风向标（剔除国防与波音飞机大单干扰）。',
      implication: 'AI 算力与制造业回流支撑核心资本品订单持续正增长，利好半导体与工业自动化。',
      series: [-0.3, 0.1, 0.4, -0.2, 0.2, 0.5, 0.1, 0.3, 0.4, 0.1, 0.2, 0.6],
      dates: [...BASELINE_DATES],
      latestDate: BASELINE_DATES[BASELINE_DATES.length - 1],
      source: 'baseline',
      url: 'https://tradingeconomics.com/united-states/non-defense-capital-goods-orders-ex-aircraft',
    },
    {
      id: 'ism_new_orders',
      cat: 'investment',
      name: 'ISM 制造业新订单',
      en: 'ISM Manufacturing New Orders · LEI',
      value: '52.4',
      prev: '前值 50.6',
      numericValue: 52.4,
      numericPrev: 50.6,
      status: 'pos',
      badge: '加速扩张',
      note: 'ISM 体系中最具前瞻性的分项，直接领先工业产出与标普 500 EPS 增速。',
      implication: '新订单突破 52 通常对应风险资产风险偏好抬升，成长与周期共振。',
      series: [46.8, 47.5, 48.9, 49.2, 48.4, 49.7, 50.3, 49.9, 50.8, 51.1, 50.6, 52.4],
      dates: [...BASELINE_DATES],
      latestDate: BASELINE_DATES[BASELINE_DATES.length - 1],
      source: 'baseline',
      url: 'https://tradingeconomics.com/united-states/ism-manufacturing-new-orders',
    },
    {
      id: 'building_permits',
      cat: 'investment',
      name: '新私人住宅建筑开工许可证',
      en: 'Building Permits (SAAR) · LEI',
      fredSeries: 'PERMIT',
      value: '141.2 万套',
      prev: '前值 146.0 万套',
      numericValue: 141.2,
      numericPrev: 146.0,
      status: 'neg',
      badge: '高利率压制',
      note: '按揭利率仍处高位，领先地产施工、家居与建材产业链 3–6 个月。',
      implication: '需观察美联储降息带动 30Y 房贷利率回落后，开工许可是否止跌回升。',
      series: [152, 150, 149, 148, 146, 147, 145, 144, 145, 147, 146, 141.2],
      dates: [...BASELINE_DATES],
      latestDate: BASELINE_DATES[BASELINE_DATES.length - 1],
      source: 'baseline',
      url: 'https://tradingeconomics.com/united-states/building-permits',
    },
    {
      id: 'credit_index',
      cat: 'investment',
      name: '领先信贷指数 / 金融条件',
      en: 'Chicago Fed NFCI / Financial Conditions · LEI',
      fredSeries: 'NFCI',
      value: '-0.38',
      prev: '前值 -0.42',
      numericValue: -0.38,
      numericPrev: -0.42,
      status: 'pos',
      badge: '信贷宽松',
      note: '低于 0 表示金融与信贷条件宽松（整合高收益债利差、银行放贷标准与回购流动性）。',
      implication: '若该指数快速转正（信贷收紧），往往是股市回调与流动性冲击的早期信号。',
      series: [-0.1, -0.18, -0.22, -0.15, -0.28, -0.31, -0.35, -0.4, -0.39, -0.44, -0.42, -0.38],
      dates: [...BASELINE_DATES],
      latestDate: BASELINE_DATES[BASELINE_DATES.length - 1],
      source: 'baseline',
      url: 'https://tradingeconomics.com/united-states/financial-conditions-index',
    },
    {
      id: 'rate_spread',
      cat: 'market',
      name: '10年期国债 - 联邦基金利率差',
      en: '10Y Treasury minus Fed Funds Rate · LEI',
      fredSeries: 'DGS10-FEDFUNDS',
      value: '+0.62%',
      prev: '前值 +0.48%',
      numericValue: 0.62,
      numericPrev: 0.48,
      status: 'pos',
      badge: '曲线陡峭化',
      note: '10Y (4.37%) - Fed Funds (3.75%)，反映市场对未来降息路径与通胀溢价的综合预期。',
      implication: '从深度倒挂转为正斜率（牛陡）阶段需警惕衰退滞后效应，但长期利好银行净息差。',
      series: [-1.15, -0.95, -0.82, -0.6, -0.35, -0.12, 0.05, 0.18, 0.3, 0.41, 0.48, 0.62],
      dates: [...BASELINE_DATES],
      latestDate: BASELINE_DATES[BASELINE_DATES.length - 1],
      source: 'baseline',
      url: 'https://tradingeconomics.com/united-states/government-bond-yield',
      secondaryUrl: 'https://tradingeconomics.com/united-states/interest-rate',
    },
    {
      id: 'stock_index',
      cat: 'market',
      name: '股票价格指数（S&P 500）',
      en: 'US Stock Market Index · LEI',
      fredSeries: 'SP500',
      value: '7,046.57',
      prev: '前值 7,191.10',
      numericValue: 7046.57,
      numericPrev: 7191.1,
      status: 'warn',
      badge: '高位震荡',
      note: '股市作为贴现未来现金流的领先指标，与领先信贷指数共同刻画金融周期位置。',
      implication: '配合 EMA20/120 趋势线与宏观利差综合判断权益仓位上限。',
      series: [6420, 6510, 6680, 6750, 6810, 6920, 7010, 7120, 7080, 7210, 7191, 7046.57],
      dates: [...BASELINE_DATES],
      latestDate: BASELINE_DATES[BASELINE_DATES.length - 1],
      source: 'baseline',
      url: 'https://tradingeconomics.com/united-states/stock-market',
    },
    {
      id: 'us_jp_spread',
      cat: 'global_liquidity',
      name: '美日 10Y 利率差（US - JP）',
      en: 'US 10Y minus Japan 10Y Yield Spread · FX Carry',
      fredSeries: 'DGS10-IRLTLT01JPM156N',
      value: '+2.85%',
      prev: '前值 +3.05%',
      numericValue: 2.85,
      numericPrev: 3.05,
      status: 'warn',
      badge: '套息震荡',
      note: 'US 10Y (4.37%) - JP 10Y (1.52%)，决定美元兑日元动能与日元套息交易（Carry Trade）稳定性。',
      implication: '套息交易平仓风险与 USD/JPY 动能风向标；美日利差快速收窄往往触发纳斯达克与全球科技股剧烈波动。',
      series: [3.42, 3.38, 3.31, 3.28, 3.24, 3.19, 3.15, 3.12, 3.08, 3.1, 3.05, 2.85],
      dates: [...BASELINE_DATES],
      latestDate: BASELINE_DATES[BASELINE_DATES.length - 1],
      source: 'baseline',
      url: 'https://tradingeconomics.com/japan/government-bond-yield',
      secondaryUrl: 'https://tradingeconomics.com/united-states/government-bond-yield',
    },
    {
      id: 'usd_jpy_fx',
      cat: 'global_liquidity',
      name: '美日汇率与偏离差（USD/JPY）',
      en: 'USD/JPY Spot & 60D Deviation · Yen Carry',
      fredSeries: 'JPY=X',
      value: '154.50',
      prev: '前值 153.80 · 较60日均 +1.20 (+0.78%)',
      numericValue: 154.5,
      numericPrev: 153.8,
      status: 'warn',
      badge: '日元偏弱',
      note: 'USD/JPY 实时汇率与 60 日均线偏离差，与美日 10Y 利差联动，155–160+ 区间易触发日本财务省/央行干预与套息交易平仓波动。',
      implication: '美元兑日元大幅升破 158 存在干预急跌风险，跌破 145 且快速升值往往伴随日元套息平仓与纳指回调。',
      series: [151.2, 152.1, 153.4, 154.0, 152.8, 153.5, 154.2, 155.1, 154.6, 153.9, 153.8, 154.5],
      dates: [...BASELINE_DATES],
      latestDate: BASELINE_DATES[BASELINE_DATES.length - 1],
      source: 'baseline',
      url: 'https://tradingeconomics.com/japan/currency',
    },
    {
      id: 'us_eu_spread',
      cat: 'global_liquidity',
      name: '美欧 10Y 利率差（US - EU）',
      en: 'US 10Y minus Euro Area 10Y Yield Spread · DXY',
      fredSeries: 'DGS10-IRLTLT01EZM156N',
      value: '+1.82%',
      prev: '前值 +1.74%',
      numericValue: 1.82,
      numericPrev: 1.74,
      status: 'pos',
      badge: '美元温和',
      note: 'US 10Y (4.37%) - 欧元区 10Y (2.55%)，是美元指数（DXY）与 EUR/USD 趋势的核心定价锚。',
      implication: '美欧利差持续走阔推升 DXY 并压制非美权益与黄金；利差收窄则利好欧元、新兴市场与大宗商品。',
      series: [1.55, 1.6, 1.68, 1.62, 1.7, 1.75, 1.72, 1.78, 1.8, 1.76, 1.74, 1.82],
      dates: [...BASELINE_DATES],
      latestDate: BASELINE_DATES[BASELINE_DATES.length - 1],
      source: 'baseline',
      url: 'https://tradingeconomics.com/euro-area/government-bond-yield',
      secondaryUrl: 'https://tradingeconomics.com/united-states/government-bond-yield',
    },
    {
      id: 'us_cn_spread',
      cat: 'global_liquidity',
      name: '中美 10Y 利率差（US - CN）',
      en: 'US 10Y minus China 10Y Yield Spread · CNY & HK',
      fredSeries: 'DGS10-IRLTLT01CNM156N',
      value: '+2.55%',
      prev: '前值 +2.48%',
      numericValue: 2.55,
      numericPrev: 2.48,
      status: 'warn',
      badge: '汇压中性',
      note: 'US 10Y (4.37%) - 中国 10Y (1.82%)，直接影响人民币汇率（USD/CNY）压力与外资配置港股/A股节奏。',
      implication: '中美利差走阔加大 USD/CNY 贬值与外资流出压力；利差收窄通常伴随港股与 A 股估值修复。',
      series: [2.18, 2.24, 2.3, 2.35, 2.4, 2.38, 2.42, 2.45, 2.5, 2.46, 2.48, 2.55],
      dates: [...BASELINE_DATES],
      latestDate: BASELINE_DATES[BASELINE_DATES.length - 1],
      source: 'baseline',
      url: 'https://tradingeconomics.com/china/government-bond-yield',
      secondaryUrl: 'https://tradingeconomics.com/united-states/government-bond-yield',
    },
    {
      id: 'hk_aggregate_balance',
      cat: 'global_liquidity',
      name: '香港银行体系总结余（HKMA）',
      en: 'HKMA Aggregate Balance · HKD Liquidity',
      value: '448.2 亿港元',
      prev: '前值 447.8 亿港元',
      numericValue: 448.2,
      numericPrev: 447.8,
      status: 'neg',
      badge: '流动性偏紧',
      note: '金管局银行体系总结余（HKMA 官方日度数据），低于 500 亿港元反映港元流动性偏紧、HIBOR 易承压。',
      implication: '港股（^HSI / 700.HK / 3968.HK）直接流动性锚：< 500 亿港元提示港元偏紧与 HIBOR 上行压力，扩张期则支撑港股估值修复。',
      series: [451.0, 450.4, 449.8, 449.5, 448.9, 448.6, 448.4, 448.1, 447.9, 448.0, 447.8, 448.2],
      dates: [...BASELINE_DATES],
      latestDate: BASELINE_DATES[BASELINE_DATES.length - 1],
      source: 'baseline',
      url: 'https://www.hkma.gov.hk/eng/data-publications-and-research/data-and-statistics/daily-monetary-statistics/',
    },
  ];
}

export function parseFredCsv(csv: string, seriesId: string): FredPoint[] {
  const trimmed = csv.trim();
  if (!trimmed) throw new Error(`Empty FRED CSV for ${seriesId}`);
  const [header, ...lines] = trimmed.split(/\r?\n/);
  const expectedPrefix = header.split(',')[0];
  const headerSeries = header.split(',')[1];
  if ((expectedPrefix !== 'observation_date' && expectedPrefix !== 'DATE') || headerSeries !== seriesId) {
    throw new Error(`Unexpected FRED CSV header for ${seriesId}: ${header}`);
  }
  const points = new Map<string, number>();
  for (const line of lines) {
    const [day, raw] = line.split(',');
    if (
      !day ||
      !raw ||
      !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
      !Number.isFinite(Date.parse(day)) ||
      new Date(day).toISOString().slice(0, 10) !== day ||
      !/^-?\d+(?:\.\d+)?$/.test(raw.trim())
    ) {
      continue;
    }
    const value = Number(raw.trim());
    if (Number.isFinite(value)) points.set(day, value);
  }
  return [...points.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([day, value]) => ({ day, value }));
}

export function computeMonthlyDiff(points: FredPoint[]): FredPoint[] {
  const result: FredPoint[] = [];
  for (let i = 1; i < points.length; i++) {
    const diff = Number((points[i].value - points[i - 1].value).toFixed(2));
    result.push({ day: points[i].day, value: diff });
  }
  return result;
}

export function computeMonthlyPctChange(points: FredPoint[]): FredPoint[] {
  const result: FredPoint[] = [];
  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1].value;
    if (prev === 0) continue;
    const pct = Number((((points[i].value - prev) / Math.abs(prev)) * 100).toFixed(2));
    result.push({ day: points[i].day, value: pct });
  }
  return result;
}

function monthKey(day: string): string {
  return day.slice(0, 7);
}

function formatMonthLabel(ym: string): string {
  return `${ym.slice(2, 4)}/${ym.slice(5, 7)}`;
}

function formatQuarterLabel(ym: string): string {
  const year = ym.slice(2, 4);
  const month = Number(ym.slice(5, 7));
  const q = Math.ceil(month / 3);
  return `${year}Q${q}`;
}

export function computeRateSpreadSeries(
  dgs10: FredPoint[],
  fedFunds: FredPoint[],
): {
  monthly: Array<SpreadPoint & { day: string }>;
  spreadSeries: MacroLeiOverview['spreadSeries'];
} {
  if (!dgs10.length || !fedFunds.length) {
    return { monthly: [], spreadSeries: BASELINE_SPREAD_SERIES };
  }

  // Latest DGS10 observation per YYYY-MM
  const t10ByMonth = new Map<string, FredPoint>();
  for (const pt of dgs10) {
    t10ByMonth.set(monthKey(pt.day), pt);
  }

  // Latest FEDFUNDS observation per YYYY-MM
  const ffByMonth = new Map<string, FredPoint>();
  for (const pt of fedFunds) {
    ffByMonth.set(monthKey(pt.day), pt);
  }

  const months = [...t10ByMonth.keys()].sort();
  const ffMonths = [...ffByMonth.keys()].sort();
  const monthly: Array<SpreadPoint & { day: string }> = [];

  for (const ym of months) {
    const t10Pt = t10ByMonth.get(ym)!;
    // Match same month or most recent earlier FEDFUNDS month
    let ffPt = ffByMonth.get(ym);
    if (!ffPt) {
      for (let i = ffMonths.length - 1; i >= 0; i--) {
        if (ffMonths[i] <= ym) {
          ffPt = ffByMonth.get(ffMonths[i]);
          break;
        }
      }
    }
    if (!ffPt) continue;
    const t10 = Number(t10Pt.value.toFixed(2));
    const ff = Number(ffPt.value.toFixed(2));
    const spread = Number((t10 - ff).toFixed(2));
    monthly.push({
      day: t10Pt.day,
      label: formatMonthLabel(ym),
      t10,
      ff,
      spread,
    });
  }

  if (monthly.length < 4) {
    return { monthly, spreadSeries: BASELINE_SPREAD_SERIES };
  }

  const last12 = monthly.slice(-12);
  const oneYear: SpreadPoint[] = last12.map(({ label, t10, ff, spread }) => ({ label, t10, ff, spread }));

  const sampleEvery = (rows: Array<SpreadPoint & { day: string }>, step: number): SpreadPoint[] => {
    const out: SpreadPoint[] = [];
    for (let i = rows.length - 1; i >= 0; i -= step) {
      const r = rows[i];
      out.unshift({
        label: formatQuarterLabel(monthKey(r.day)),
        t10: r.t10,
        ff: r.ff,
        spread: r.spread,
      });
    }
    return out;
  };

  const threeYear = sampleEvery(monthly.slice(-36), 3);
  const fiveYear = sampleEvery(monthly.slice(-60), 6);

  return {
    monthly,
    spreadSeries: {
      '1y': oneYear,
      '3y': threeYear.length >= 2 ? threeYear : oneYear,
      '5y': fiveYear.length >= 2 ? fiveYear : threeYear,
    },
  };
}

export interface CrossBorderSpreadPoint {
  day: string;
  us10y: number;
  foreign10y: number;
  spread: number;
}

export function computeCrossBorderSpreadSeries(
  us10y: FredPoint[],
  foreign10y: FredPoint[],
): CrossBorderSpreadPoint[] {
  if (!us10y.length || !foreign10y.length) return [];

  const usByMonth = new Map<string, FredPoint>();
  for (const pt of us10y) {
    usByMonth.set(monthKey(pt.day), pt);
  }

  const foreignByMonth = new Map<string, FredPoint>();
  for (const pt of foreign10y) {
    foreignByMonth.set(monthKey(pt.day), pt);
  }

  const usMonths = [...usByMonth.keys()].sort();
  const foreignMonths = [...foreignByMonth.keys()].sort();
  const out: CrossBorderSpreadPoint[] = [];

  for (const ym of usMonths) {
    const usPt = usByMonth.get(ym)!;
    let fPt = foreignByMonth.get(ym);
    if (!fPt) {
      for (let i = foreignMonths.length - 1; i >= 0; i--) {
        if (foreignMonths[i] <= ym) {
          fPt = foreignByMonth.get(foreignMonths[i]);
          break;
        }
      }
    }
    if (!fPt) continue;
    const us = Number(usPt.value.toFixed(2));
    const foreign = Number(fPt.value.toFixed(2));
    const spread = Number((us - foreign).toFixed(2));
    out.push({ day: usPt.day, us10y: us, foreign10y: foreign, spread });
  }

  return out;
}

export function parseHkmaAggregateBalance(payload: unknown): FredPoint[] {
  if (!payload || typeof payload !== 'object') return [];
  const result = (payload as { result?: unknown }).result;
  if (!result || typeof result !== 'object') return [];
  const records = (result as { records?: unknown }).records;
  if (!Array.isArray(records)) return [];

  const points = new Map<string, number>();
  for (const rec of records) {
    if (!rec || typeof rec !== 'object') continue;
    const rawDay = (rec as { end_of_date?: unknown }).end_of_date;
    const recordObj = rec as { closing_balance?: unknown; closing_aggregate_balance?: unknown; opening_balance?: unknown };
    const rawBalance = recordObj.closing_balance ?? recordObj.closing_aggregate_balance ?? recordObj.opening_balance;
    if (typeof rawDay !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(rawDay)) continue;
    if (!Number.isFinite(Date.parse(rawDay)) || new Date(rawDay).toISOString().slice(0, 10) !== rawDay) {
      continue;
    }
    if (rawBalance === null || rawBalance === undefined) continue;
    const rawStr = typeof rawBalance === 'number' ? String(rawBalance) : String(rawBalance).trim();
    if (!rawStr) continue;
    const num = Number(rawStr);
    if (!Number.isFinite(num) || num < 0) continue;
    // HKMA reports closing_balance in HK$ millions; divide by 100 to get 亿港元 (100M HKD)
    points.set(rawDay, Number((num / 100).toFixed(2)));
  }

  return [...points.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([day, value]) => ({ day, value }));
}

function fredObservationStartDate(): string {
  const year = new Date().getUTCFullYear() - 6;
  return `${year}-01-01`;
}

function isRetryableFetchError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = (err as { name?: unknown }).name;
  return name === 'TimeoutError' || name === 'AbortError';
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const run = async (): Promise<void> => {
    while (nextIndex < items.length) {
      const idx = nextIndex++;
      results[idx] = await worker(items[idx]);
    }
  };
  const poolSize = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(Array.from({ length: poolSize }, () => run()));
  return results;
}

interface FredBatchState {
  successCount: number;
  timeoutCount: number;
  aborted: boolean;
}

async function fetchFredSeries(
  seriesId: FredSeriesId,
  batchState?: FredBatchState,
): Promise<FredPoint[] | null> {
  if (batchState?.aborted) return null;
  const url = `https://fred.stlouisfed.org/graph/fredgraph.csv?id=${seriesId}&cosd=${fredObservationStartDate()}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (batchState?.aborted) return null;
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(FRED_TIMEOUT_MS) });
      if (response.status === 429 && attempt === 0 && !batchState?.aborted) {
        await new Promise(resolve => setTimeout(resolve, 350));
        continue;
      }
      if (!response.ok) return null;
      const csv = await response.text();
      const parsed = parseFredCsv(csv, seriesId);
      if (parsed.length) {
        if (batchState) batchState.successCount += 1;
        return parsed;
      }
      return null;
    } catch (err) {
      const retryable = isRetryableFetchError(err);
      if (retryable && batchState) {
        batchState.timeoutCount += 1;
        if (batchState.successCount === 0 && batchState.timeoutCount >= FRED_FAIL_FAST_THRESHOLD) {
          batchState.aborted = true;
          return null;
        }
      }
      if (attempt === 0 && retryable && !batchState?.aborted) {
        await new Promise(resolve => setTimeout(resolve, 350));
        continue;
      }
      return null;
    }
  }
  return null;
}

async function fetchHkmaAggregateBalance(): Promise<FredPoint[] | null> {
  try {
    const response = await fetch(HKMA_AGGREGATE_BALANCE_URL, {
      signal: AbortSignal.timeout(FRED_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const json: unknown = await response.json();
    const parsed = parseHkmaAggregateBalance(json);
    return parsed.length ? parsed : null;
  } catch {
    return null;
  }
}

export function parseYahooFxChart(payload: unknown): FredPoint[] {
  if (!payload || typeof payload !== 'object') return [];
  const chart = (payload as { chart?: { result?: Array<{ timestamp?: unknown; indicators?: { quote?: Array<{ close?: unknown }> } }> } }).chart;
  const result = Array.isArray(chart?.result) ? chart.result[0] : undefined;
  const timestamps = Array.isArray(result?.timestamp) ? result.timestamp : [];
  const closes = Array.isArray(result?.indicators?.quote?.[0]?.close) ? result.indicators.quote[0].close : [];
  const byDay = new Map<string, number>();
  const len = Math.min(timestamps.length, closes.length);
  for (let i = 0; i < len; i++) {
    const ts = Number(timestamps[i]);
    const close = Number(closes[i]);
    if (!Number.isFinite(ts) || !Number.isFinite(close) || close <= 0) continue;
    const day = new Date(ts * 1000).toISOString().slice(0, 10);
    byDay.set(day, Number(close.toFixed(2)));
  }
  return [...byDay.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([day, value]) => ({ day, value }));
}

async function fetchUsdJpyFx(): Promise<FredPoint[] | null> {
  try {
    const response = await fetch(YAHOO_USD_JPY_URL, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(FRED_TIMEOUT_MS),
    });
    if (response.ok) {
      const json: unknown = await response.json();
      const parsed = parseYahooFxChart(json);
      if (parsed.length >= 2) return parsed;
    }
  } catch {
    // fall through to proxy-aware axios fetch
  }
  if (process.env.JEST_WORKER_ID) return null;
  try {
    const { data } = await axios.get(YAHOO_USD_JPY_URL, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      timeout: FRED_TIMEOUT_MS,
    });
    const parsed = parseYahooFxChart(data);
    return parsed.length >= 2 ? parsed : null;
  } catch {
    return null;
  }
}

export function parseEastmoneyCn10yYield(payload: unknown): { cn10y: FredPoint[]; us10y: FredPoint[] } {
  if (!payload || typeof payload !== 'object') return { cn10y: [], us10y: [] };
  const result = (payload as { result?: unknown }).result;
  if (!result || typeof result !== 'object') return { cn10y: [], us10y: [] };
  const data = (result as { data?: unknown }).data;
  if (!Array.isArray(data)) return { cn10y: [], us10y: [] };

  const cnPoints = new Map<string, number>();
  const usPoints = new Map<string, number>();
  for (const row of data) {
    if (!row || typeof row !== 'object') continue;
    const rec = row as { SOLAR_DATE?: unknown; EMM00166466?: unknown; EMG00001310?: unknown };
    const day = typeof rec.SOLAR_DATE === 'string' ? rec.SOLAR_DATE.slice(0, 10) : '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
    const cn = Number(rec.EMM00166466);
    if (rec.EMM00166466 !== null && rec.EMM00166466 !== undefined && Number.isFinite(cn) && cn > 0) {
      cnPoints.set(day, Number(cn.toFixed(4)));
    }
    const us = Number(rec.EMG00001310);
    if (rec.EMG00001310 !== null && rec.EMG00001310 !== undefined && Number.isFinite(us) && us > 0) {
      usPoints.set(day, Number(us.toFixed(4)));
    }
  }

  return {
    cn10y: [...cnPoints.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([day, value]) => ({ day, value })),
    us10y: [...usPoints.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([day, value]) => ({ day, value })),
  };
}

export function parseEastmoneyIsmPmi(payload: unknown): FredPoint[] {
  if (!payload || typeof payload !== 'object') return [];
  const result = (payload as { result?: unknown }).result;
  if (!result || typeof result !== 'object') return [];
  const data = (result as { data?: unknown }).data;
  if (!Array.isArray(data)) return [];

  const points = new Map<string, number>();
  for (const row of data) {
    if (!row || typeof row !== 'object') continue;
    const rec = row as { REPORT_DATE?: unknown; VALUE?: unknown };
    const day = typeof rec.REPORT_DATE === 'string' ? rec.REPORT_DATE.slice(0, 10) : '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
    if (rec.VALUE === null || rec.VALUE === undefined) continue;
    const val = Number(rec.VALUE);
    if (Number.isFinite(val) && val > 0) {
      points.set(day, Number(val.toFixed(2)));
    }
  }

  return [...points.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([day, value]) => ({ day, value }));
}

async function fetchEastmoneyCn10yYield(): Promise<{ cn10y: FredPoint[]; us10y: FredPoint[] } | null> {
  try {
    const response = await fetch(EASTMONEY_CN10Y_URL, {
      signal: AbortSignal.timeout(FRED_TIMEOUT_MS),
      headers: { 'User-Agent': 'Mozilla/5.0' },
    });
    if (!response.ok) return null;
    const json: unknown = await response.json();
    const parsed = parseEastmoneyCn10yYield(json);
    return parsed.cn10y.length ? parsed : null;
  } catch {
    return null;
  }
}

async function fetchEastmoneyIsmPmi(): Promise<FredPoint[] | null> {
  try {
    const response = await fetch(EASTMONEY_ISM_PMI_URL, {
      signal: AbortSignal.timeout(FRED_TIMEOUT_MS),
      headers: { 'User-Agent': 'Mozilla/5.0' },
    });
    if (!response.ok) return null;
    const json: unknown = await response.json();
    const parsed = parseEastmoneyIsmPmi(json);
    return parsed.length ? parsed : null;
  } catch {
    return null;
  }
}

export interface EastmoneyUsMacroBundle {
  nfpDiff: FredPoint[];
  unrate: FredPoint[];
  umcsent: FredPoint[];
  durableOrdersMom: FredPoint[];
  housingStarts: FredPoint[];
  fedFunds: FredPoint[];
}

export function parseEastmoneyUsMacro(payload: unknown): EastmoneyUsMacroBundle {
  const empty: EastmoneyUsMacroBundle = {
    nfpDiff: [],
    unrate: [],
    umcsent: [],
    durableOrdersMom: [],
    housingStarts: [],
    fedFunds: [],
  };
  if (!payload || typeof payload !== 'object') return empty;
  const result = (payload as { result?: unknown }).result;
  if (!result || typeof result !== 'object') return empty;
  const data = (result as { data?: unknown }).data;
  if (!Array.isArray(data)) return empty;

  const byId = new Map<string, Map<string, number>>();
  for (const row of data) {
    if (!row || typeof row !== 'object') continue;
    const rec = row as { INDICATOR_ID?: unknown; REPORT_DATE?: unknown; VALUE?: unknown };
    const id = typeof rec.INDICATOR_ID === 'string' ? rec.INDICATOR_ID : '';
    const day = typeof rec.REPORT_DATE === 'string' ? rec.REPORT_DATE.slice(0, 10) : '';
    if (!id || !/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
    if (rec.VALUE === null || rec.VALUE === undefined) continue;
    const val = Number(rec.VALUE);
    if (!Number.isFinite(val)) continue;
    let map = byId.get(id);
    if (!map) {
      map = new Map<string, number>();
      byId.set(id, map);
    }
    map.set(day, Number(val.toFixed(4)));
  }

  const toSorted = (id: string): FredPoint[] => {
    const map = byId.get(id);
    if (!map) return [];
    return [...map.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([day, value]) => ({ day, value }));
  };

  const upperMap = byId.get('EMG00342250');
  const lowerMap = byId.get('EMG00358536');
  const ffDays = new Set<string>([
    ...(upperMap ? upperMap.keys() : []),
    ...(lowerMap ? lowerMap.keys() : []),
  ]);
  const fedFunds: FredPoint[] = [...ffDays]
    .sort()
    .map(day => {
      const hi = upperMap?.get(day);
      const lo = lowerMap?.get(day);
      const val =
        hi !== undefined && lo !== undefined
          ? Number(((hi + lo) / 2).toFixed(3))
          : (hi ?? lo ?? 0);
      return { day, value: val };
    });

  return {
    nfpDiff: toSorted('EMG00152118'),
    unrate: toSorted('EMG00001039'),
    umcsent: toSorted('EMG00002846'),
    durableOrdersMom: toSorted('EMG00342254'),
    housingStarts: toSorted('EMG00003224'),
    fedFunds,
  };
}

export function parseBlsSeries(payload: unknown): FredPoint[] {
  if (!payload || typeof payload !== 'object') return [];
  const results = (payload as { Results?: unknown }).Results;
  if (!results || typeof results !== 'object') return [];
  const series = (results as { series?: unknown }).series;
  if (!Array.isArray(series) || !series.length) return [];
  const rows = (series[0] as { data?: unknown })?.data;
  if (!Array.isArray(rows)) return [];

  const points = new Map<string, number>();
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const rec = row as { year?: unknown; period?: unknown; value?: unknown };
    const year = typeof rec.year === 'string' ? rec.year : '';
    const period = typeof rec.period === 'string' ? rec.period : '';
    if (!/^\d{4}$/.test(year) || !/^M(0[1-9]|1[0-2])$/.test(period)) continue;
    const val = Number(rec.value);
    if (!Number.isFinite(val)) continue;
    const day = `${year}-${period.slice(1)}-01`;
    points.set(day, Number(val.toFixed(2)));
  }

  return [...points.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([day, value]) => ({ day, value }));
}

export function parseChicagoFedNfciCsv(csv: string): FredPoint[] {
  const lines = csv.trim().split(/\r?\n/);
  if (lines.length < 2) return [];
  const points = new Map<string, number>();
  for (let i = 1; i < lines.length; i++) {
    const parts = lines[i].split(',');
    if (parts.length < 2) continue;
    const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(parts[0].trim());
    if (!m) continue;
    const day = `${m[3]}-${m[1]}-${m[2]}`;
    const val = Number(parts[1].trim());
    if (!Number.isFinite(val)) continue;
    points.set(day, Number(val.toFixed(3)));
  }
  return [...points.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([day, value]) => ({ day, value }));
}

export function parseJapanMof10yCsv(csv: string): FredPoint[] {
  const lines = csv.trim().split(/\r?\n/);
  let col10y = -1;
  const points = new Map<string, number>();
  for (const line of lines) {
    const cols = line.split(',');
    if (col10y === -1) {
      const idx = cols.findIndex(c => c.trim() === '10Y');
      if (idx >= 1) col10y = idx;
      continue;
    }
    if (cols.length <= col10y) continue;
    const m = /^(\d{4})\/(\d{1,2})\/(\d{1,2})$/.exec(cols[0].trim());
    if (!m) continue;
    const day = `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
    const val = Number(cols[col10y].trim());
    if (!Number.isFinite(val)) continue;
    points.set(day, Number(val.toFixed(3)));
  }
  return [...points.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([day, value]) => ({ day, value }));
}

export function parseEcb10yCsv(csv: string): FredPoint[] {
  const lines = csv.trim().split(/\r?\n/);
  if (lines.length < 2) return [];
  const header = lines[0].split(',').map(h => h.trim());
  const dateIdx = header.indexOf('TIME_PERIOD');
  const valIdx = header.indexOf('OBS_VALUE');
  if (dateIdx < 0 || valIdx < 0) return [];
  const points = new Map<string, number>();
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(',');
    if (cols.length <= Math.max(dateIdx, valIdx)) continue;
    const day = cols[dateIdx].trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
    const val = Number(cols[valIdx].trim());
    if (!Number.isFinite(val)) continue;
    points.set(day, Number(val.toFixed(4)));
  }
  return [...points.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([day, value]) => ({ day, value }));
}

async function fetchTextWithProxyFallback(url: string): Promise<string | null> {
  try {
    const response = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(FALLBACK_SOURCE_TIMEOUT_MS),
    });
    if (response.ok) {
      const text = await response.text();
      if (text) return text;
    }
  } catch {
    // fall through to proxy-aware axios fetch
  }
  if (process.env.JEST_WORKER_ID) return null;
  try {
    const { data } = await axios.get<string>(url, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      timeout: FALLBACK_SOURCE_TIMEOUT_MS,
      responseType: 'text',
    });
    return typeof data === 'string' && data ? data : null;
  } catch {
    return null;
  }
}

async function fetchJsonWithProxyFallback(url: string): Promise<unknown | null> {
  try {
    const response = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(FALLBACK_SOURCE_TIMEOUT_MS),
    });
    if (response.ok) return await response.json();
  } catch {
    // fall through to proxy-aware axios fetch
  }
  if (process.env.JEST_WORKER_ID) return null;
  try {
    const { data } = await axios.get(url, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      timeout: FALLBACK_SOURCE_TIMEOUT_MS,
    });
    return data ?? null;
  } catch {
    return null;
  }
}

async function fetchEastmoneyUsMacro(): Promise<EastmoneyUsMacroBundle | null> {
  const json = await fetchJsonWithProxyFallback(EASTMONEY_US_MACRO_URL);
  if (!json) return null;
  const parsed = parseEastmoneyUsMacro(json);
  const hasAny =
    parsed.nfpDiff.length > 0 ||
    parsed.unrate.length > 0 ||
    parsed.umcsent.length > 0 ||
    parsed.durableOrdersMom.length > 0 ||
    parsed.housingStarts.length > 0 ||
    parsed.fedFunds.length > 0;
  return hasAny ? parsed : null;
}

async function fetchBlsWeeklyHours(): Promise<FredPoint[] | null> {
  const json = await fetchJsonWithProxyFallback(BLS_WEEKLY_HOURS_URL);
  if (!json) return null;
  const parsed = parseBlsSeries(json);
  return parsed.length >= 2 ? parsed : null;
}

async function fetchChicagoFedNfci(): Promise<FredPoint[] | null> {
  const csv = await fetchTextWithProxyFallback(CHICAGO_FED_NFCI_URL);
  if (!csv) return null;
  const parsed = parseChicagoFedNfciCsv(csv);
  return parsed.length >= 2 ? parsed : null;
}

async function fetchYahooSp500(): Promise<FredPoint[] | null> {
  const json = await fetchJsonWithProxyFallback(YAHOO_SP500_URL);
  if (!json) return null;
  const parsed = parseYahooFxChart(json);
  return parsed.length >= 2 ? parsed : null;
}

async function fetchJapanMof10y(): Promise<FredPoint[] | null> {
  const [histCsv, curCsv] = await Promise.all([
    fetchTextWithProxyFallback(JAPAN_MOF_JGB_HIST_URL),
    fetchTextWithProxyFallback(JAPAN_MOF_JGB_URL),
  ]);
  const merged = new Map<string, number>();
  for (const csv of [histCsv, curCsv]) {
    if (!csv) continue;
    for (const pt of parseJapanMof10yCsv(csv)) {
      merged.set(pt.day, pt.value);
    }
  }
  const out = [...merged.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([day, value]) => ({ day, value }));
  return out.length >= 2 ? out : null;
}

async function fetchEcb10y(): Promise<FredPoint[] | null> {
  const csv = await fetchTextWithProxyFallback(ECB_EU10Y_URL);
  if (!csv) return null;
  const parsed = parseEcb10yCsv(csv);
  return parsed.length >= 2 ? parsed : null;
}

function formatSigned(n: number, decimals = 1, suffix = ''): string {
  const sign = n > 0 ? '+' : '';
  return `${sign}${n.toFixed(decimals)}${suffix}`;
}

export function sampleRecentMonthly(points: FredPoint[], maxMonths = 12): FredPoint[] {
  if (points.length < 2) return [...points];
  const recent = points.slice(-260);
  const byMonth = new Map<string, FredPoint>();
  for (const pt of recent) {
    byMonth.set(monthKey(pt.day), pt);
  }
  const monthly = [...byMonth.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, pt]) => pt)
    .slice(-maxMonths);
  return monthly.length >= 2 ? monthly : recent.slice(-maxMonths);
}

function tail12(points: FredPoint[]): { series: number[]; dates: string[]; latest: FredPoint; prev: FredPoint } | null {
  if (points.length < 2) return null;
  const slice = points.slice(-12);
  return {
    series: slice.map(p => p.value),
    dates: slice.map(p => p.day),
    latest: slice[slice.length - 1],
    prev: slice[slice.length - 2],
  };
}

function buildOverviewFromSeries(
  seriesMap: Partial<Record<FredSeriesId, FredPoint[]>>,
  hkmaBalancePts?: FredPoint[] | null,
  eastmoneyYield?: { cn10y: FredPoint[]; us10y: FredPoint[] } | null,
  ismPmiPts?: FredPoint[] | null,
  timeline: MacroTimelineEvent[] = [],
  staleCount = 0,
  usdJpyPts?: FredPoint[] | null,
  eastmoneyUsMacro?: EastmoneyUsMacroBundle | null,
): MacroLeiOverview {
  const indicators = baselineIndicators();
  const byId = new Map(indicators.map(item => [item.id, item]));

  // 1. NFP (PAYEMS MoM change in thousands) + UNRATE
  const unratePts = seriesMap.UNRATE?.length ? seriesMap.UNRATE : eastmoneyUsMacro?.unrate;
  const latestUnrateVal = unratePts?.length ? unratePts[unratePts.length - 1].value : 4.1;
  const latestUnrate = `${latestUnrateVal.toFixed(1)}%`;

  const nfpSourcePts =
    seriesMap.PAYEMS && seriesMap.PAYEMS.length >= 3
      ? { pts: computeMonthlyDiff(seriesMap.PAYEMS), source: 'FRED' as const }
      : eastmoneyUsMacro?.nfpDiff && eastmoneyUsMacro.nfpDiff.length >= 2
        ? { pts: eastmoneyUsMacro.nfpDiff, source: 'Eastmoney' as const }
        : null;
  if (nfpSourcePts) {
    const t = tail12(nfpSourcePts.pts);
    if (t) {
      const ind = byId.get('nfp')!;
      const cur = Math.round(t.latest.value);
      const prv = Math.round(t.prev.value);
      ind.series = t.series.map(v => Math.round(v));
      ind.dates = t.dates;
      ind.latestDate = t.latest.day;
      ind.numericValue = cur;
      ind.numericPrev = prv;
      ind.value = `${cur >= 0 ? '+' : ''}${cur}K`;
      ind.prev = `前值 ${prv >= 0 ? '+' : ''}${prv}K`;
      ind.status = cur >= 150 ? 'pos' : cur >= 80 ? 'warn' : 'neg';
      ind.badge = cur >= 150 ? '就业稳健' : cur >= 80 ? '温和放缓' : '就业走弱';
      ind.note = `最新非农月增 ${ind.value}，失业率 ${latestUnrate}（${nfpSourcePts.source === 'FRED' ? 'FRED' : 'BLS/东财'} 实测数据）。`;
      ind.source = nfpSourcePts.source;
    }
  }

  // 2. Weekly Hours (AWHMAN)
  if (seriesMap.AWHMAN) {
    const t = tail12(seriesMap.AWHMAN);
    if (t) {
      const ind = byId.get('weekly_hours')!;
      ind.series = t.series;
      ind.dates = t.dates;
      ind.latestDate = t.latest.day;
      ind.numericValue = t.latest.value;
      ind.numericPrev = t.prev.value;
      ind.value = `${t.latest.value.toFixed(1)} 小时`;
      ind.prev = `前值 ${t.prev.value.toFixed(1)} 小时`;
      ind.status = t.latest.value >= 40.5 ? 'pos' : t.latest.value >= 40.0 ? 'warn' : 'neg';
      ind.badge = t.latest.value >= 40.5 ? '工时稳健' : t.latest.value >= 40.0 ? '小幅走弱' : '工时偏紧';
      ind.source = 'FRED';
    }
  }

  // 3. Initial Jobless Claims (ICSA, raw persons -> 万)
  if (seriesMap.ICSA) {
    const inWan = seriesMap.ICSA.map(p => ({ day: p.day, value: Number((p.value / 10000).toFixed(1)) }));
    const t = tail12(inWan);
    if (t) {
      const ind = byId.get('jobless_claims')!;
      ind.series = t.series;
      ind.dates = t.dates;
      ind.latestDate = t.latest.day;
      ind.numericValue = t.latest.value;
      ind.numericPrev = t.prev.value;
      ind.value = `${t.latest.value.toFixed(1)} 万`;
      ind.prev = `前值 ${t.prev.value.toFixed(1)} 万`;
      ind.status = t.latest.value <= 24 ? 'pos' : t.latest.value <= 28 ? 'warn' : 'neg';
      ind.badge = t.latest.value <= 24 ? '低位健康' : t.latest.value <= 28 ? '小幅抬升' : '裁员升温';
      ind.source = 'FRED';
    }
  }

  // 4. Manufacturing New Orders (AMTMNO MoM % or Eastmoney Durable Goods Orders MoM %)
  const mfgOrdersSource =
    seriesMap.AMTMNO && seriesMap.AMTMNO.length >= 3
      ? { pts: computeMonthlyPctChange(seriesMap.AMTMNO), source: 'FRED' as const }
      : eastmoneyUsMacro?.durableOrdersMom && eastmoneyUsMacro.durableOrdersMom.length >= 2
        ? { pts: eastmoneyUsMacro.durableOrdersMom, source: 'Eastmoney' as const }
        : null;
  if (mfgOrdersSource) {
    const t = tail12(mfgOrdersSource.pts);
    if (t) {
      const ind = byId.get('mfg_pmi')!;
      ind.series = t.series;
      ind.dates = t.dates;
      ind.latestDate = t.latest.day;
      ind.numericValue = t.latest.value;
      ind.numericPrev = t.prev.value;
      ind.value = formatSigned(t.latest.value, 2, '% MoM');
      ind.prev = `前值 ${formatSigned(t.prev.value, 2, '% MoM')}`;
      ind.status = t.latest.value >= 0.2 ? 'pos' : t.latest.value >= -0.3 ? 'warn' : 'neg';
      ind.badge = t.latest.value >= 0.2 ? '订单扩张' : t.latest.value >= -0.3 ? '温和震荡' : '订单收缩';
      ind.source = mfgOrdersSource.source;
    }
  }

  // 5. Consumer Sentiment / Expectations (UMCSENT)
  if (seriesMap.UMCSENT) {
    const t = tail12(seriesMap.UMCSENT);
    if (t) {
      const ind = byId.get('consumer_exp')!;
      ind.series = t.series;
      ind.dates = t.dates;
      ind.latestDate = t.latest.day;
      ind.numericValue = t.latest.value;
      ind.numericPrev = t.prev.value;
      ind.value = t.latest.value.toFixed(1);
      ind.prev = `前值 ${t.prev.value.toFixed(1)}`;
      ind.status = t.latest.value >= 78 ? 'pos' : t.latest.value >= 65 ? 'warn' : 'neg';
      ind.badge = t.latest.value >= 78 ? '信心较强' : t.latest.value >= 65 ? '中性偏谨慎' : '预期偏弱';
      ind.source = 'FRED';
    }
  }

  // 6. Core Capital Goods Orders ex-Aircraft (NEWORDER MoM % or Eastmoney Durable Orders MoM %)
  const capGoodsSource =
    seriesMap.NEWORDER && seriesMap.NEWORDER.length >= 3
      ? { pts: computeMonthlyPctChange(seriesMap.NEWORDER), source: 'FRED' as const }
      : eastmoneyUsMacro?.durableOrdersMom && eastmoneyUsMacro.durableOrdersMom.length >= 2
        ? { pts: eastmoneyUsMacro.durableOrdersMom, source: 'Eastmoney' as const }
        : null;
  if (capGoodsSource) {
    const t = tail12(capGoodsSource.pts);
    if (t) {
      const ind = byId.get('cap_goods')!;
      ind.series = t.series;
      ind.dates = t.dates;
      ind.latestDate = t.latest.day;
      ind.numericValue = t.latest.value;
      ind.numericPrev = t.prev.value;
      ind.value = formatSigned(t.latest.value, 2, '% MoM');
      ind.prev = `前值 ${formatSigned(t.prev.value, 2, '% MoM')}`;
      ind.status = t.latest.value >= 0.2 ? 'pos' : t.latest.value >= -0.2 ? 'warn' : 'neg';
      ind.badge = t.latest.value >= 0.2 ? 'CapEx 回暖' : t.latest.value >= -0.2 ? '持平观望' : '资本开支走弱';
      ind.source = capGoodsSource.source;
    }
  }

  // 8. Building Permits (PERMIT, thousands SAAR -> 万套)
  if (seriesMap.PERMIT) {
    const inWan = seriesMap.PERMIT.map(p => ({ day: p.day, value: Number((p.value / 10).toFixed(1)) }));
    const t = tail12(inWan);
    if (t) {
      const ind = byId.get('building_permits')!;
      ind.series = t.series;
      ind.dates = t.dates;
      ind.latestDate = t.latest.day;
      ind.numericValue = t.latest.value;
      ind.numericPrev = t.prev.value;
      ind.value = `${t.latest.value.toFixed(1)} 万套`;
      ind.prev = `前值 ${t.prev.value.toFixed(1)} 万套`;
      ind.status = t.latest.value >= 150 ? 'pos' : t.latest.value >= 142 ? 'warn' : 'neg';
      ind.badge = t.latest.value >= 150 ? '地产回暖' : t.latest.value >= 142 ? '筑底企稳' : '高利率压制';
      ind.source = 'FRED';
    }
  }

  // 9. Financial Conditions / Leading Credit Index (NFCI)
  if (seriesMap.NFCI) {
    const t = tail12(seriesMap.NFCI);
    if (t) {
      const ind = byId.get('credit_index')!;
      ind.series = t.series.map(v => Number(v.toFixed(2)));
      ind.dates = t.dates;
      ind.latestDate = t.latest.day;
      ind.numericValue = Number(t.latest.value.toFixed(2));
      ind.numericPrev = Number(t.prev.value.toFixed(2));
      ind.value = t.latest.value.toFixed(2);
      ind.prev = `前值 ${t.prev.value.toFixed(2)}`;
      ind.status = t.latest.value < -0.1 ? 'pos' : t.latest.value <= 0.1 ? 'warn' : 'neg';
      ind.badge = t.latest.value < -0.1 ? '信贷宽松' : t.latest.value <= 0.1 ? '金融中性' : '信贷收紧';
      ind.source = 'FRED';
    }
  }

  // 10. 10Y Treasury - Fed Funds Spread (DGS10 - FEDFUNDS)
  let spreadSeries = BASELINE_SPREAD_SERIES;
  let latest10Y = 4.37;
  let latestFedFunds = 3.75;
  if (seriesMap.DGS10?.length && seriesMap.FEDFUNDS?.length) {
    const computed = computeRateSpreadSeries(seriesMap.DGS10, seriesMap.FEDFUNDS);
    if (computed.monthly.length >= 2) {
      spreadSeries = computed.spreadSeries;
      const last12 = computed.monthly.slice(-12);
      const latest = last12[last12.length - 1];
      const prev = last12[last12.length - 2];
      latest10Y = latest.t10;
      latestFedFunds = latest.ff;
      const ind = byId.get('rate_spread')!;
      ind.series = last12.map(p => p.spread);
      ind.dates = last12.map(p => p.day);
      ind.latestDate = latest.day;
      ind.numericValue = latest.spread;
      ind.numericPrev = prev.spread;
      ind.value = formatSigned(latest.spread, 2, '%');
      ind.prev = `前值 ${formatSigned(prev.spread, 2, '%')}`;
      ind.status = latest.spread >= 0.25 ? 'pos' : latest.spread >= 0 ? 'warn' : 'neg';
      ind.badge = latest.spread >= 0.25 ? '曲线陡峭化' : latest.spread >= 0 ? '临界走平' : '利率倒挂';
      ind.note = `10Y (${latest.t10.toFixed(2)}%) - Fed Funds (${latest.ff.toFixed(2)}%)，反映市场对未来降息路径与通胀溢价的综合预期。`;
      ind.source = 'FRED';
    }
  }

  // 11. S&P 500 (SP500)
  if (seriesMap.SP500 && seriesMap.SP500.length >= 2) {
    // Sample last ~12 monthly endpoints from recent ~252 trading days so prev is ~1 month prior, not ~10 months stale.
    const sampled = sampleRecentMonthly(seriesMap.SP500, 12);
    if (sampled.length >= 2) {
      const latest = sampled[sampled.length - 1];
      const prev = sampled[sampled.length - 2];
      const ind = byId.get('stock_index')!;
      ind.series = sampled.map(p => Number(p.value.toFixed(2)));
      ind.dates = sampled.map(p => p.day);
      ind.latestDate = latest.day;
      ind.numericValue = Number(latest.value.toFixed(2));
      ind.numericPrev = Number(prev.value.toFixed(2));
      ind.value = latest.value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      ind.prev = `前值 ${prev.value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
      const chgPct = prev.value ? ((latest.value - prev.value) / prev.value) * 100 : 0;
      ind.status = chgPct >= 1 ? 'pos' : chgPct >= -2 ? 'warn' : 'neg';
      ind.badge = chgPct >= 1 ? '趋势上行' : chgPct >= -2 ? '高位震荡' : '回调承压';
      ind.source = 'FRED';
    }
  }

  // 12. US - JP 10Y Yield Spread (DGS10 - IRLTLT01JPM156N)
  if (seriesMap.DGS10?.length && seriesMap.IRLTLT01JPM156N?.length) {
    const rows = computeCrossBorderSpreadSeries(seriesMap.DGS10, seriesMap.IRLTLT01JPM156N);
    if (rows.length >= 2) {
      const last12 = rows.slice(-12);
      const latest = last12[last12.length - 1];
      const prev = last12[last12.length - 2];
      const delta = Number((latest.spread - prev.spread).toFixed(2));
      const ind = byId.get('us_jp_spread')!;
      ind.series = last12.map(p => p.spread);
      ind.dates = last12.map(p => p.day);
      ind.latestDate = latest.day;
      ind.numericValue = latest.spread;
      ind.numericPrev = prev.spread;
      ind.value = formatSigned(latest.spread, 2, '%');
      ind.prev = `前值 ${formatSigned(prev.spread, 2, '%')}`;
      ind.status = delta <= -0.3 || latest.spread < 2.2 ? 'neg' : latest.spread <= 3.2 ? 'warn' : 'pos';
      ind.badge = delta <= -0.3 ? '套息平仓警戒' : latest.spread < 2.2 ? '利差收窄' : latest.spread <= 3.2 ? '套息震荡' : '利差充裕';
      ind.note = `US 10Y (${latest.us10y.toFixed(2)}%) - JP 10Y (${latest.foreign10y.toFixed(2)}%)，决定美元兑日元动能与日元套息交易（Carry Trade）稳定性。`;
      ind.source = 'FRED';
    }
  }

  // 13. US - EU 10Y Yield Spread (DGS10 - IRLTLT01EZM156N)
  if (seriesMap.DGS10?.length && seriesMap.IRLTLT01EZM156N?.length) {
    const rows = computeCrossBorderSpreadSeries(seriesMap.DGS10, seriesMap.IRLTLT01EZM156N);
    if (rows.length >= 2) {
      const last12 = rows.slice(-12);
      const latest = last12[last12.length - 1];
      const prev = last12[last12.length - 2];
      const ind = byId.get('us_eu_spread')!;
      ind.series = last12.map(p => p.spread);
      ind.dates = last12.map(p => p.day);
      ind.latestDate = latest.day;
      ind.numericValue = latest.spread;
      ind.numericPrev = prev.spread;
      ind.value = formatSigned(latest.spread, 2, '%');
      ind.prev = `前值 ${formatSigned(prev.spread, 2, '%')}`;
      ind.status = latest.spread > 2.2 ? 'neg' : latest.spread >= 0.8 && latest.spread <= 1.9 ? 'pos' : 'warn';
      ind.badge = latest.spread > 2.2 ? '强美元压制' : latest.spread <= 1.9 ? '美元温和' : '利差偏宽';
      ind.note = `US 10Y (${latest.us10y.toFixed(2)}%) - 欧元区 10Y (${latest.foreign10y.toFixed(2)}%)，是美元指数（DXY）与 EUR/USD 趋势的核心定价锚。`;
      ind.source = 'FRED';
    }
  }

  // 14. US - CN 10Y Yield Spread (Eastmoney ChinaBond 10Y + US 10Y)
  const us10yForCn = seriesMap.DGS10?.length ? seriesMap.DGS10 : eastmoneyYield?.us10y;
  if (us10yForCn?.length && eastmoneyYield?.cn10y?.length) {
    const rows = computeCrossBorderSpreadSeries(us10yForCn, eastmoneyYield.cn10y);
    if (rows.length >= 2) {
      const last12 = rows.slice(-12);
      const latest = last12[last12.length - 1];
      const prev = last12[last12.length - 2];
      const ind = byId.get('us_cn_spread')!;
      ind.series = last12.map(p => p.spread);
      ind.dates = last12.map(p => p.day);
      ind.latestDate = latest.day;
      ind.numericValue = latest.spread;
      ind.numericPrev = prev.spread;
      ind.value = formatSigned(latest.spread, 2, '%');
      ind.prev = `前值 ${formatSigned(prev.spread, 2, '%')}`;
      ind.status = latest.spread <= 1.8 ? 'pos' : latest.spread <= 2.6 ? 'warn' : 'neg';
      ind.badge = latest.spread <= 1.8 ? '利差收窄' : latest.spread <= 2.6 ? '汇压中性' : '倒挂承压';
      ind.note = `US 10Y (${latest.us10y.toFixed(2)}%) - 中国 10Y (${latest.foreign10y.toFixed(2)}%)，直接影响人民币汇率（USD/CNY）压力与外资配置港股/A股节奏。`;
      ind.source = 'Eastmoney';
    }
  }

  // 14b. ISM Manufacturing PMI / New Orders Sentiment (Eastmoney live US Economic Calendar)
  if (ismPmiPts?.length) {
    const t = tail12(ismPmiPts);
    if (t) {
      const ind = byId.get('ism_new_orders')!;
      ind.name = 'ISM 制造业 PMI（景气与新订单）';
      ind.en = 'ISM Manufacturing PMI · LEI 景气度';
      ind.series = t.series;
      ind.dates = t.dates;
      ind.latestDate = t.latest.day;
      ind.numericValue = t.latest.value;
      ind.numericPrev = t.prev.value;
      ind.value = t.latest.value.toFixed(1);
      ind.prev = `前值 ${t.prev.value.toFixed(1)}`;
      ind.status = t.latest.value >= 51 ? 'pos' : t.latest.value >= 48.5 ? 'warn' : 'neg';
      ind.badge = t.latest.value >= 52 ? '加速扩张' : t.latest.value >= 50 ? '温和扩张' : t.latest.value >= 48.5 ? '荣枯临界' : '制造业收缩';
      ind.note = `ISM 制造业综合 PMI ${t.latest.value.toFixed(1)}（高于 50 为扩张），综合反映制造业新订单、产出与就业前瞻景气度。`;
      ind.source = 'Eastmoney';
    }
  }

  // 15. HKMA Aggregate Balance (HK$ millions -> 亿港元)
  if (hkmaBalancePts?.length) {
    const t = tail12(hkmaBalancePts);
    if (t) {
      const ind = byId.get('hk_aggregate_balance')!;
      ind.series = t.series;
      ind.dates = t.dates;
      ind.latestDate = t.latest.day;
      ind.numericValue = t.latest.value;
      ind.numericPrev = t.prev.value;
      ind.value = `${t.latest.value.toFixed(1)} 亿港元`;
      ind.prev = `前值 ${t.prev.value.toFixed(1)} 亿港元`;
      ind.status = t.latest.value >= 800 ? 'pos' : t.latest.value >= 500 ? 'warn' : 'neg';
      ind.badge = t.latest.value >= 800 ? '流动性充裕' : t.latest.value >= 500 ? '流动性中性' : '流动性偏紧';
      ind.note = `金管局银行体系总结余 ${ind.value}（HKMA 官方日度数据），低于 500 亿港元反映港元流动性偏紧、HIBOR 易承压。`;
      ind.source = 'HKMA';
    }
  }

  // 16. USD/JPY FX Spot & 60D Deviation (Yahoo Finance JPY=X)
  if (usdJpyPts && usdJpyPts.length >= 2) {
    const t = tail12(usdJpyPts);
    if (t) {
      const ind = byId.get('usd_jpy_fx')!;
      const maWindow = usdJpyPts.slice(-60);
      const ma60 = maWindow.reduce((sum, p) => sum + p.value, 0) / maWindow.length;
      const dev = Number((t.latest.value - ma60).toFixed(2));
      const devPct = ma60 > 0 ? Number(((dev / ma60) * 100).toFixed(2)) : 0;
      const dayDelta = Number((t.latest.value - t.prev.value).toFixed(2));
      ind.series = t.series;
      ind.dates = t.dates;
      ind.latestDate = t.latest.day;
      ind.numericValue = t.latest.value;
      ind.numericPrev = t.prev.value;
      ind.value = `${t.latest.value.toFixed(2)}`;
      ind.prev = `前值 ${t.prev.value.toFixed(2)} (${formatSigned(dayDelta, 2)}) · 较60日均 ${formatSigned(dev, 2)} (${formatSigned(devPct, 2, '%')})`;
      ind.status = t.latest.value >= 158 ? 'neg' : t.latest.value >= 152 || t.latest.value <= 140 ? 'warn' : 'pos';
      ind.badge = t.latest.value >= 158 ? '干预高危区' : t.latest.value >= 152 ? '日元偏弱' : t.latest.value <= 140 ? '套息平仓压' : '汇率温和';
      ind.note = `USD/JPY 现报 ${t.latest.value.toFixed(2)}（60日均线 ${ma60.toFixed(2)}，偏离差 ${formatSigned(dev, 2)} / ${formatSigned(devPct, 2, '%')}），与美日 10Y 利差联动，155–160+ 区间易触发日本央行/财务省干预与套息平仓波动。`;
      ind.source = 'Yahoo';
    }
  }

  const liveIndicators = indicators.filter(i => i.source !== 'baseline');
  const liveCount = liveIndicators.length;
  const totalSources = indicators.length;
  const source: MacroLeiOverview['source'] =
    liveCount === totalSources ? 'live' : liveCount > 0 ? 'partial' : 'fallback';
  const degraded = liveCount < MIN_RELIABLE_LIVE_COUNT;
  const isPartialDegraded = liveCount > 0 && degraded;

  const scoringPool = isPartialDegraded ? liveIndicators : indicators;
  const posCount = scoringPool.filter(i => i.status === 'pos').length;
  const warnCount = scoringPool.filter(i => i.status === 'warn').length;
  const negCount = scoringPool.filter(i => i.status === 'neg').length;
  const rawScore = Math.round(((posCount + 0.5 * warnCount) / scoringPool.length) * 100);
  const score = isPartialDegraded ? Math.min(rawScore, 58) : rawScore;
  const regimeStatus: MacroLeiStatus = isPartialDegraded
    ? (score < 45 ? 'neg' : 'warn')
    : (score >= 65 ? 'pos' : score >= 45 ? 'warn' : 'neg');
  const regimeLabel = isPartialDegraded
    ? '数据缺失 · 降级观察'
    : (score >= 65 ? '扩张占优 · 景气上行' : score >= 45 ? '温和放缓 · 筑底观察' : '收缩警戒 · 防御为主');

  const weakNames = scoringPool.filter(i => i.status === 'neg').map(i => i.name.replace(/（.*?）/g, ''));
  const summaryText = isPartialDegraded
    ? `仅 ${liveCount}/${totalSources} 项实时（FRED 拉取异常，暂停景气上行判定）`
    : `扩张 ${posCount} 项 · 中性 ${warnCount} 项 · 警戒 ${negCount} 项${
        weakNames.length ? `（${weakNames.slice(0, 2).join('、')}偏弱）` : ''
      }`;

  const nfpInd = byId.get('nfp')!;
  const claimsInd = byId.get('jobless_claims')!;
  const latestSpreadBp = Math.round((latest10Y - latestFedFunds) * 100);
  const cacheTtlSeconds =
    source === 'fallback'
      ? 0
      : Math.round((degraded ? DEGRADED_CACHE_TTL_MS : CACHE_TTL_MS) / 1000);

  return {
    fetchedAt: new Date().toISOString(),
    source,
    liveCount,
    totalFredSeries: totalSources,
    staleCount,
    degraded,
    cacheTtlSeconds,
    regimeSummary: {
      score,
      label: regimeLabel,
      status: regimeStatus,
      posCount,
      warnCount,
      negCount,
      summaryText,
      latestSpreadBp,
      latest10Y,
      latestFedFunds,
      latestNfp: nfpInd.value,
      latestUnrate,
      latestClaims: claimsInd.value,
      dot2027Median: BASELINE_DOT_PLOT.latest.medians[1],
    },
    dotPlot: {
      ...BASELINE_DOT_PLOT,
      currentFedFunds: latestFedFunds,
    },
    spreadSeries,
    indicators,
    timeline,
  };
}

type TimedSnapshot<T> = { value: T; fetchedAt: number };

let cachedOverview: { data: MacroLeiOverview; expiresAt: number } | null = null;
let inflight: Promise<MacroLeiOverview> | null = null;
let lastGoodFredSeries: Partial<Record<FredSeriesId, TimedSnapshot<FredPoint[]>>> = {};
let lastGoodHkmaBalance: TimedSnapshot<FredPoint[]> | null = null;
let lastGoodEastmoneyYield: TimedSnapshot<{ cn10y: FredPoint[]; us10y: FredPoint[] }> | null = null;
let lastGoodIsmPmi: TimedSnapshot<FredPoint[]> | null = null;
let lastGoodUsdJpy: TimedSnapshot<FredPoint[]> | null = null;

function readFreshSnapshot<T>(snap: TimedSnapshot<T> | null | undefined, now: number): T | null {
  if (!snap) return null;
  if (now - snap.fetchedAt > LAST_GOOD_TTL_MS) return null;
  return snap.value;
}

export function clearMacroLeiCache(): void {
  cachedOverview = null;
  inflight = null;
  lastGoodFredSeries = {};
  lastGoodHkmaBalance = null;
  lastGoodEastmoneyYield = null;
  lastGoodIsmPmi = null;
  lastGoodUsdJpy = null;
}

export async function getMacroLeiOverview(forceRefresh = false): Promise<MacroLeiOverview> {
  if (!forceRefresh && cachedOverview && Date.now() < cachedOverview.expiresAt) {
    return cachedOverview.data;
  }
  if (!forceRefresh && inflight) {
    return inflight;
  }

  const task = (async () => {
    const fredBatchState: FredBatchState = { successCount: 0, timeoutCount: 0, aborted: false };
    const [entries, hkmaBalancePts, eastmoneyYield, ismPmiPts, usdJpyPts, timeline] = await Promise.all([
      mapWithConcurrency(
        FRED_SERIES_IDS,
        FRED_CONCURRENCY,
        async id => [id, await fetchFredSeries(id, fredBatchState)] as const,
      ),
      fetchHkmaAggregateBalance(),
      fetchEastmoneyCn10yYield(),
      fetchEastmoneyIsmPmi(),
      fetchUsdJpyFx(),
      getForwardMacroTimeline(),
    ]);

    const now = Date.now();
    const seriesMap: Partial<Record<FredSeriesId, FredPoint[]>> = {};
    const failedFredIds: string[] = [];
    let staleCount = 0;

    for (const [id, pts] of entries) {
      if (pts) {
        seriesMap[id] = pts;
        lastGoodFredSeries[id] = { value: pts, fetchedAt: now };
      } else {
        failedFredIds.push(id);
        const fallbackPts = readFreshSnapshot(lastGoodFredSeries[id], now);
        if (fallbackPts) {
          seriesMap[id] = fallbackPts;
          staleCount += 1;
        }
      }
    }

    let resolvedHkma = hkmaBalancePts;
    if (resolvedHkma) {
      lastGoodHkmaBalance = { value: resolvedHkma, fetchedAt: now };
    } else {
      const snap = readFreshSnapshot(lastGoodHkmaBalance, now);
      if (snap) {
        resolvedHkma = snap;
        staleCount += 1;
      }
    }

    let resolvedEastmoneyYield = eastmoneyYield;
    if (resolvedEastmoneyYield) {
      lastGoodEastmoneyYield = { value: resolvedEastmoneyYield, fetchedAt: now };
    } else {
      const snap = readFreshSnapshot(lastGoodEastmoneyYield, now);
      if (snap) {
        resolvedEastmoneyYield = snap;
        staleCount += 1;
      }
    }

    let resolvedIsmPmi = ismPmiPts;
    if (resolvedIsmPmi) {
      lastGoodIsmPmi = { value: resolvedIsmPmi, fetchedAt: now };
    } else {
      const snap = readFreshSnapshot(lastGoodIsmPmi, now);
      if (snap) {
        resolvedIsmPmi = snap;
        staleCount += 1;
      }
    }

    let resolvedUsdJpy = usdJpyPts;
    if (resolvedUsdJpy) {
      lastGoodUsdJpy = { value: resolvedUsdJpy, fetchedAt: now };
    } else {
      const snap = readFreshSnapshot(lastGoodUsdJpy, now);
      if (snap) {
        resolvedUsdJpy = snap;
        staleCount += 1;
      }
    }

    // When FRED is unreachable or partial in production runtime, backfill missing series from
    // authoritative official direct sources (Eastmoney US Macro, BLS, Chicago Fed, Yahoo, Japan MOF, ECB)
    let resolvedEastmoneyUsMacro: EastmoneyUsMacroBundle | null = null;
    if (!process.env.JEST_WORKER_ID && failedFredIds.length > 0) {
      const needEmUsMacro =
        !seriesMap.PAYEMS ||
        !seriesMap.UNRATE ||
        !seriesMap.UMCSENT ||
        !seriesMap.AMTMNO ||
        !seriesMap.NEWORDER ||
        !seriesMap.PERMIT ||
        !seriesMap.FEDFUNDS;

      const [emUsMacro, blsHours, chicagoNfci, yahooSp500, japanMof10y, ecbEu10y] = await Promise.all([
        needEmUsMacro ? fetchEastmoneyUsMacro() : Promise.resolve(null),
        !seriesMap.AWHMAN ? fetchBlsWeeklyHours() : Promise.resolve(null),
        !seriesMap.NFCI ? fetchChicagoFedNfci() : Promise.resolve(null),
        !seriesMap.SP500 ? fetchYahooSp500() : Promise.resolve(null),
        !seriesMap.IRLTLT01JPM156N ? fetchJapanMof10y() : Promise.resolve(null),
        !seriesMap.IRLTLT01EZM156N ? fetchEcb10y() : Promise.resolve(null),
      ]);

      resolvedEastmoneyUsMacro = emUsMacro;

      const backfill = (id: FredSeriesId, pts: FredPoint[] | null | undefined) => {
        if (!seriesMap[id] && pts && pts.length >= 2) {
          seriesMap[id] = pts;
          lastGoodFredSeries[id] = { value: pts, fetchedAt: now };
        }
      };

      backfill('UNRATE', emUsMacro?.unrate);
      backfill('UMCSENT', emUsMacro?.umcsent);
      backfill('PERMIT', emUsMacro?.housingStarts);
      backfill('FEDFUNDS', emUsMacro?.fedFunds);
      backfill('DGS10', resolvedEastmoneyYield?.us10y);
      backfill('AWHMAN', blsHours);
      backfill('NFCI', chicagoNfci);
      backfill('SP500', yahooSp500);
      backfill('IRLTLT01JPM156N', japanMof10y);
      backfill('IRLTLT01EZM156N', ecbEu10y);
    }

    const overview = buildOverviewFromSeries(
      seriesMap,
      resolvedHkma,
      resolvedEastmoneyYield,
      resolvedIsmPmi,
      timeline,
      staleCount,
      resolvedUsdJpy,
      resolvedEastmoneyUsMacro,
    );

    if (failedFredIds.length > 0 && failedFredIds.length < FRED_SERIES_IDS.length) {
      logger.warn('Macro LEI FRED partial fetch failure', {
        failedFredIds,
        liveCount: overview.liveCount,
        staleCount,
        degraded: overview.degraded,
      });
    } else if (failedFredIds.length === FRED_SERIES_IDS.length && overview.source !== 'fallback') {
      logger.warn('Macro LEI all FRED series failed; serving degraded/cached snapshot', {
        liveCount: overview.liveCount,
        staleCount,
        degraded: overview.degraded,
      });
    }

    if (overview.source !== 'fallback') {
      const ttlMs = overview.degraded ? DEGRADED_CACHE_TTL_MS : CACHE_TTL_MS;
      cachedOverview = { data: overview, expiresAt: now + ttlMs };
    }
    return overview;
  })().finally(() => {
    inflight = null;
  });

  inflight = task;
  return task;
}
