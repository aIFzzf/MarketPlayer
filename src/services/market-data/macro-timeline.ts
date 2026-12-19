import axios from 'axios';

export type MacroTimelineCategory = 'macro_data' | 'earnings' | 'politics';
export type MacroTimelineRegion = 'US' | 'CN' | 'US-CN' | 'GLOBAL';

export interface MacroTimelineEvent {
  id: string;
  date: string; // YYYY-MM-DD
  daysUntil: number;
  category: MacroTimelineCategory;
  categoryLabel: string;
  importance: 'high' | 'medium';
  title: string;
  detail: string;
  region: MacroTimelineRegion;
  symbols: string[];
  source: 'Eastmoney' | 'Schedule';
}

export const EASTMONEY_UPCOMING_USA_URL =
  'https://datacenter-web.eastmoney.com/api/data/v1/get';

const HIGH_IMPACT_MACRO_PATTERNS: Array<{
  pattern: RegExp;
  label?: string;
  importance: 'high' | 'medium';
  symbols: string[];
  hint: string;
}> = [
  {
    pattern: /新增非农就业人数|非农/i,
    importance: 'high',
    symbols: ['SPY.US', 'QQQ.US', 'TLT.US', 'GC=F'],
    hint: '美国月度核心就业报告，直接决定美联储利率路径与风险资产短期波动。',
  },
  {
    pattern: /失业率/i,
    importance: 'high',
    symbols: ['SPY.US', 'TLT.US', 'GC=F'],
    hint: '同步非农公布，关注是否逼近 4.5% 萨姆规则衰退警戒线。',
  },
  {
    pattern: /联邦基金利率|议息|FOMC/i,
    importance: 'high',
    symbols: ['TLT.US', 'SPY.US', 'QQQ.US', 'GC=F'],
    hint: '美联储利率决议及声明，全球资产定价总锚。',
  },
  {
    pattern: /核心CPI|消费者物价指数|CPI/i,
    importance: 'high',
    symbols: ['TLT.US', 'QQQ.US', 'GC=F', 'SPY.US'],
    hint: '美国核心通胀风向标，超预期将推升美债收益率并压制成长股。',
  },
  {
    pattern: /核心PCE|PCE/i,
    importance: 'high',
    symbols: ['TLT.US', 'SPY.US', 'GC=F'],
    hint: '美联储最青睐的通胀指标，直接影响降息节奏定价。',
  },
  {
    pattern: /核心PPI.*环比|PPI.*环比/i,
    importance: 'medium',
    symbols: ['SPY.US', 'TLT.US'],
    hint: '上游生产端通胀先行指标，向 CPI 传导。',
  },
  {
    pattern: /供应管理协会\(ISM\):PMI|ISM.*制造业/i,
    importance: 'high',
    symbols: ['SPY.US', 'SOXX.US', '3033.HK'],
    hint: '美国制造业景气度荣枯线（50），领先工业产出与顺周期盈利。',
  },
  {
    pattern: /供应管理协会\(ISM\):服务业PMI/i,
    importance: 'medium',
    symbols: ['SPY.US', 'QQQ.US'],
    hint: '美国服务业占 GDP 约 70%，反映内需韧性与服务通胀粘性。',
  },
  {
    pattern: /耐用品:新增订单/i,
    importance: 'medium',
    symbols: ['SPY.US', 'SOXX.US'],
    hint: '企业资本开支（CapEx）与制造业订单前瞻指标。',
  },
  {
    pattern: /已开工的新建私人住宅|营建许可/i,
    importance: 'medium',
    symbols: ['TLT.US', 'SPY.US'],
    hint: '高利率环境下房地产周期与信用扩张的领先温度计。',
  },
  {
    pattern: /零售销售/i,
    importance: 'high',
    symbols: ['SPY.US', 'AMZN.US'],
    hint: '美国居民消费“恐怖数据”，直接验证消费软着陆韧性。',
  },
  {
    pattern: /GDP/i,
    importance: 'high',
    symbols: ['SPY.US', 'TLT.US', 'GC=F'],
    hint: '美国季度经济增长总览，验证扩张或衰退周期位置。',
  },
];

function toIsoDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function diffDays(targetIso: string, todayIso: string): number {
  const t = Date.parse(`${targetIso}T00:00:00Z`);
  const base = Date.parse(`${todayIso}T00:00:00Z`);
  if (!Number.isFinite(t) || !Number.isFinite(base)) return 0;
  return Math.round((t - base) / 86400000);
}

export function parseEastmoneyUpcomingMacro(
  payload: unknown,
  todayIso: string,
): MacroTimelineEvent[] {
  if (!payload || typeof payload !== 'object') return [];
  const result = (payload as { result?: unknown }).result;
  if (!result || typeof result !== 'object') return [];
  const data = (result as { data?: unknown }).data;
  if (!Array.isArray(data)) return [];

  const events: MacroTimelineEvent[] = [];
  const seenKey = new Set<string>();

  for (const row of data) {
    if (!row || typeof row !== 'object') continue;
    const rec = row as {
      PUBLISH_DATE?: unknown;
      INDICATOR_NAME?: unknown;
      PRE_VALUE?: unknown;
      REPORT_DATE?: unknown;
    };
    const date = typeof rec.PUBLISH_DATE === 'string' ? rec.PUBLISH_DATE.slice(0, 10) : '';
    const name = typeof rec.INDICATOR_NAME === 'string' ? rec.INDICATOR_NAME.trim() : '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !name) continue;
    const daysUntil = diffDays(date, todayIso);
    if (daysUntil < 0 || daysUntil > 120) continue;

    const matched = HIGH_IMPACT_MACRO_PATTERNS.find(rule => rule.pattern.test(name));
    if (!matched) continue;

    // Deduplicate same-day same-category sub-series (e.g., core PPI YoY vs MoM)
    const dedupeKey = `${date}:${matched.pattern.source}`;
    if (seenKey.has(dedupeKey)) continue;
    seenKey.add(dedupeKey);

    const prevStr =
      rec.PRE_VALUE !== null && rec.PRE_VALUE !== undefined && rec.PRE_VALUE !== ''
        ? `前值 ${rec.PRE_VALUE} · `
        : '';

    events.push({
      id: `em-macro-${date}-${events.length}`,
      date,
      daysUntil,
      category: 'macro_data',
      categoryLabel: '重要数据',
      importance: matched.importance,
      title: name.replace(/^美国:/, '美国 '),
      detail: `${prevStr}${matched.hint}`,
      region: 'US',
      symbols: matched.symbols,
      source: 'Eastmoney',
    });
  }

  return events;
}

async function fetchUpcomingEastmoneyMacro(todayIso: string): Promise<MacroTimelineEvent[]> {
  if (process.env.NODE_ENV === 'test') return [];
  try {
    const { data } = await axios.get(EASTMONEY_UPCOMING_USA_URL, {
      params: {
        reportName: 'RPT_ECONOMICVALUE_USA',
        columns: 'REPORT_DATE,PUBLISH_DATE,INDICATOR_NAME,INDICATOR_ID,PRE_VALUE,VALUE',
        filter: `(PUBLISH_DATE>='${todayIso}')`,
        pageSize: 60,
        sortColumns: 'PUBLISH_DATE',
        sortTypes: 1,
      },
      timeout: 5000,
      headers: { 'User-Agent': 'Mozilla/5.0' },
    });
    return parseEastmoneyUpcomingMacro(data, todayIso);
  } catch {
    return [];
  }
}

interface ScheduledTemplate {
  date: string;
  category: MacroTimelineCategory;
  importance: 'high' | 'medium';
  title: string;
  detail: string;
  region: MacroTimelineRegion;
  symbols: string[];
}

function buildScheduledEvents(todayIso: string): MacroTimelineEvent[] {
  const year = Number(todayIso.slice(0, 4));
  const years = [year, year + 1, year + 2];

  const templates: ScheduledTemplate[] = [];

  for (const y of years) {
    // 1. US-China Politics, Elections & Major Policy Windows
    templates.push(
      {
        date: `${y}-01-03`,
        category: 'politics',
        importance: 'high',
        title: `美国新一届国会开议 / 财政预算与对华法案窗口`,
        detail: '美国国会立法议程启动，重点关注减税法案、联邦债务上限及对华科技/关税立法动向。',
        region: 'US',
        symbols: ['SPY.US', 'TLT.US', 'KWEB.US'],
      },
      {
        date: `${y}-01-28`,
        category: 'macro_data',
        importance: 'high',
        title: `美联储 1 月 FOMC 利率决议与政策声明`,
        detail: '全年首次议息会议，市场核对降息节奏与缩表表态，直接影响美债与纳指估值。',
        region: 'US',
        symbols: ['TLT.US', 'SPY.US', 'QQQ.US', 'GC=F'],
      },
      {
        date: `${y}-02-11`,
        category: 'politics',
        importance: 'high',
        title: `美联储主席国会半年度货币政策听证会`,
        detail: '美联储主席向参众两院作证，密集回应通胀、就业与关税对利率路径的影响。',
        region: 'US',
        symbols: ['TLT.US', 'SPY.US', 'GC=F'],
      },
      {
        date: `${y}-02-24`,
        category: 'politics',
        importance: 'high',
        title: `美国总统国情咨文（State of the Union）`,
        detail: '白宫阐述年度经济、关税、能源、AI 产业及中美经贸战略优先事项。',
        region: 'US-CN',
        symbols: ['SPY.US', 'NVDA.US', 'KWEB.US', 'GC=F'],
      },
      {
        date: `${y}-03-04`,
        category: 'politics',
        importance: 'high',
        title: `中国全国两会开幕（政府工作报告）`,
        detail: '公布年度 GDP 增长目标、财政赤字率、超长期特别国债与扩内需政策，港股/A股核心政策锚。',
        region: 'CN',
        symbols: ['3033.HK', '700.HK', '9988.HK', '600519.SH'],
      },
      {
        date: `${y}-03-18`,
        category: 'macro_data',
        importance: 'high',
        title: `美联储 3 月 FOMC 议息会议 & 最新点阵图（SEP）`,
        detail: '季度更新利率点阵图与经济预测，对美债收益率曲线与全球汇率定价影响最大。',
        region: 'US',
        symbols: ['TLT.US', 'SPY.US', 'QQQ.US', 'GC=F'],
      },
      {
        date: `${y}-04-28`,
        category: 'politics',
        importance: 'high',
        title: `中共中央政治局一季度经济工作会议`,
        detail: '评估一季度经济运行并定调二季度稳增长、地产与资本市场政策力度。',
        region: 'CN',
        symbols: ['3033.HK', '700.HK', '9988.HK'],
      },
      {
        date: `${y}-06-17`,
        category: 'macro_data',
        importance: 'high',
        title: `美联储 6 月 FOMC 议息会议 & 点阵图更新`,
        detail: '年中关键议息窗口，更新下半年利率路径与通胀预期。',
        region: 'US',
        symbols: ['TLT.US', 'SPY.US', 'GC=F'],
      },
      {
        date: `${y}-07-28`,
        category: 'politics',
        importance: 'high',
        title: `中共中央政治局年中经济工作会议`,
        detail: '定调下半年宏观逆周期调节、财政发力节奏与科技产业支持方向。',
        region: 'CN',
        symbols: ['3033.HK', '9988.HK', '700.HK'],
      },
      {
        date: `${y}-11-03`,
        category: 'politics',
        importance: 'high',
        title: y % 4 === 0 ? `${y} 美国总统大选投票日` : y % 2 === 0 ? `${y} 美国国会中期选举投票日` : `美国大选周期前哨战（州长与地方选举）`,
        detail: '直接影响美国财政支出、关税贸易政策、能源与科技监管预期，大选前后市场波动显著放大。',
        region: 'US-CN',
        symbols: ['SPY.US', 'QQQ.US', 'KWEB.US', 'GC=F'],
      },
      {
        date: `${y}-12-16`,
        category: 'politics',
        importance: 'high',
        title: `中国中央经济工作会议 & 美联储 12 月 FOMC 收官议息`,
        detail: '中美两大经济体跨年政策定调叠加：中国定调来年财政货币基调，美联储更新年末点阵图。',
        region: 'US-CN',
        symbols: ['SPY.US', 'TLT.US', '3033.HK', 'GC=F'],
      },
    );

    // 2. Key Mega-Cap Quarterly Earnings Windows (US Tech & HK Tech)
    const earningsCalendar: Array<{ mmdd: string; title: string; symbols: string[]; detail: string; region: MacroTimelineRegion }> = [
      { mmdd: '01-27', title: 'Tesla (TSLA) 季度财报（预计窗口）', symbols: ['TSLA.US'], detail: '关注汽车毛利率、FSD/Robotaxi 商业化进展与储能增速。', region: 'US' },
      { mmdd: '01-28', title: 'Microsoft (MSFT) & Meta 季度财报（预计窗口）', symbols: ['MSFT.US', 'META.US', 'QQQ.US'], detail: '验证 AI 资本开支（CapEx）与云/广告变现增速，牵动纳指与算力链。', region: 'US' },
      { mmdd: '01-29', title: 'Apple (AAPL) 季度财报（预计窗口）', symbols: ['AAPL.US', 'SPY.US'], detail: '关注 iPhone 换机周期、大中华区营收与服务业务毛利率。', region: 'US' },
      { mmdd: '02-04', title: 'Alphabet (GOOGL) & Amazon (AMZN) 财报（预计窗口）', symbols: ['GOOGL.US', 'AMZN.US', 'QQQ.US'], detail: '关注 AWS / Google Cloud 增速与 AI 基础设施资本支出指引。', region: 'US' },
      { mmdd: '02-20', title: '阿里巴巴 (9988.HK / BABA) 季度财报（预计窗口）', symbols: ['9988.HK', 'BABA.US', '3033.HK'], detail: '关注国内电商 GMV 份额、阿里云 AI 增速与股票回购节奏。', region: 'CN' },
      { mmdd: '02-25', title: 'NVIDIA (NVDA) 季度财报（预计窗口）', symbols: ['NVDA.US', 'SOXX.US', 'TSM.US'], detail: '全球 AI 算力总风向标：关注数据中心营收、下一代芯片产能与毛利率指引。', region: 'US' },
      { mmdd: '03-19', title: '腾讯控股 (700.HK) 年度/季度财报（预计窗口）', symbols: ['700.HK', '3033.HK'], detail: '港股权重压舱石：关注游戏流水、视频号广告增速与千亿级回购计划。', region: 'CN' },
      { mmdd: '04-29', title: '美股七巨头 Q1 财报超级周（MSFT / META / AAPL / AMZN）', symbols: ['MSFT.US', 'AAPL.US', 'AMZN.US', 'QQQ.US'], detail: '集中检验一季度 AI 变现与消费韧性。', region: 'US' },
      { mmdd: '05-27', title: 'NVIDIA (NVDA) Q1 财报（预计窗口）', symbols: ['NVDA.US', 'SOXX.US'], detail: '检验 AI 芯片订单持续性与出口政策影响。', region: 'US' },
      { mmdd: '07-29', title: '美股科技巨头 Q2 财报超级周', symbols: ['AAPL.US', 'MSFT.US', 'GOOGL.US', 'QQQ.US'], detail: '年中盈利与资本开支指引重估窗口。', region: 'US' },
      { mmdd: '08-26', title: 'NVIDIA (NVDA) Q2 财报（预计窗口）', symbols: ['NVDA.US', 'SOXX.US'], detail: '三季度算力需求与毛利率指引核心锚点。', region: 'US' },
      { mmdd: '10-28', title: '美股科技巨头 Q3 财报超级周', symbols: ['AAPL.US', 'MSFT.US', 'META.US', 'AMZN.US'], detail: '年末旺季指引与次年 CapEx 预算前瞻。', region: 'US' },
      { mmdd: '11-19', title: 'NVIDIA (NVDA) Q3 财报（预计窗口）', symbols: ['NVDA.US', 'SOXX.US'], detail: '年末 AI 算力链核心催化剂。', region: 'US' },
    ];

    for (const item of earningsCalendar) {
      templates.push({
        date: `${y}-${item.mmdd}`,
        category: 'earnings',
        importance: /NVIDIA|七巨头|腾讯|Apple|Microsoft/i.test(item.title) ? 'high' : 'medium',
        title: item.title,
        detail: item.detail,
        region: item.region,
        symbols: item.symbols,
      });
    }
  }

  return templates
    .map((item, idx) => {
      const daysUntil = diffDays(item.date, todayIso);
      const categoryLabel =
        item.category === 'macro_data'
          ? '重要数据'
          : item.category === 'earnings'
            ? '核心财报'
            : '中美政治/政策';
      return {
        id: `sched-${item.category}-${item.date}-${idx}`,
        date: item.date,
        daysUntil,
        category: item.category,
        categoryLabel,
        importance: item.importance,
        title: item.title,
        detail: item.detail,
        region: item.region,
        symbols: item.symbols,
        source: 'Schedule' as const,
      };
    })
    .filter(ev => ev.daysUntil >= 0 && ev.daysUntil <= 180);
}

export async function getForwardMacroTimeline(referenceDate = new Date()): Promise<MacroTimelineEvent[]> {
  const todayIso = toIsoDay(referenceDate);
  const [liveMacro, scheduled] = await Promise.all([
    fetchUpcomingEastmoneyMacro(todayIso),
    Promise.resolve(buildScheduledEvents(todayIso)),
  ]);

  const combined = [...liveMacro, ...scheduled];
  combined.sort((a, b) => {
    if (a.date !== b.date) return a.date.localeCompare(b.date);
    if (a.importance !== b.importance) return a.importance === 'high' ? -1 : 1;
    return a.title.localeCompare(b.title);
  });

  return combined.slice(0, 28);
}
