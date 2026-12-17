import { NewsItem } from '../../models/signal';
import { AnalysisResult } from '../ai/analyzer';
import { stripHeadlineDecorations } from './event';

export type ImpactDirection = 'bullish' | 'bearish' | 'two_way';

export interface NewsImpactAnalysis {
  sourceLabel: string;
  event: string;
  direction: ImpactDirection;
  directionLabel: string;
  analysis: string;
  symbols: string[];
}

interface EntityRule {
  pattern: RegExp;
  symbols: string[];
  theme: string;
}

const ENTITY_RULES: EntityRule[] = [
  { pattern: /\b(nvda|nvidia)\b|英伟达|辉达/i, symbols: ['NVDA.US', 'SOXX.US'], theme: 'AI 算力与半导体' },
  { pattern: /\b(tsla|tesla|robotaxi|musk|elon)\b|特斯拉|马斯克/i, symbols: ['TSLA.US'], theme: '电动车与自动驾驶' },
  { pattern: /\b(aapl|apple|iphone)\b|苹果/i, symbols: ['AAPL.US'], theme: '消费电子龙头' },
  { pattern: /\b(msft|microsoft|openai)\b|微软/i, symbols: ['MSFT.US'], theme: 'AI 与云计算' },
  { pattern: /\b(googl|goog|google|alphabet)\b|谷歌/i, symbols: ['GOOGL.US'], theme: '搜索与 AI 生态' },
  { pattern: /\b(meta|facebook)\b/i, symbols: ['META.US'], theme: '社交广告与 AI' },
  { pattern: /\b(amzn|amazon|aws)\b|亚马逊/i, symbols: ['AMZN.US'], theme: '电商与云服务' },
  { pattern: /\b(amd|tsm|tsmc|semiconductor|chip|chips|asml|arm)\b|半导体|芯片|晶圆|光刻/i, symbols: ['SOXX.US', 'TSM.US', 'NVDA.US'], theme: '半导体产业链' },
  { pattern: /\b(tencent)\b|腾讯/i, symbols: ['700.HK', '3033.HK'], theme: '港股互联网龙头' },
  { pattern: /\b(alibaba|baba)\b|阿里巴巴|阿里/i, symbols: ['9988.HK', 'BABA.US'], theme: '中概电商与云' },
  { pattern: /\b(meituan)\b|美团/i, symbols: ['3690.HK'], theme: '港股本地生活' },
  { pattern: /\b(xiaomi)\b|小米/i, symbols: ['1810.HK'], theme: '港股智能硬件与汽车' },
  { pattern: /\b(byd)\b|比亚迪/i, symbols: ['1211.HK', '002594.SZ'], theme: '新能源车龙头' },
  { pattern: /\b(moutai)\b|茅台/i, symbols: ['600519.SH'], theme: 'A股消费权重' },
  { pattern: /\b(china|beijing|xi jinping|tariff|trade war|sanction|export control|g20)\b|中美|美中|中国关系|关税|贸易战|制裁|出口管制|中概/i, symbols: ['KWEB.US', '9988.HK', '700.HK', 'SPY.US'], theme: '中美关系与关税博弈' },
  { pattern: /\b(fed|fomc|powell|warsh|rate cut|rate hike|interest rate|dot plot|treasury|inflation|cpi|pce|payroll|nfp|ecb|boj|boe)\b|美联储|议息|点阵图|加息|降息|利率|美债|通胀|非农|央行/i, symbols: ['TLT.US', 'SPY.US', 'QQQ.US', 'GC=F'], theme: '央行利率与流动性预期' },
  { pattern: /\b(iran|middle east|israel|ukraine|russia|hormuz|oil|opec|crude|brent|wti)\b|\b(?:military|nuclear|regional|proxy|ground|full-scale)\s+war\b|\bwar\s+(?:in|with|between|breaks?\s+out|escalation|zone)\b|\b(?:air\s*strike|missile\s+strike|drone\s+strike|military\s+strike|retaliatory\s+strike|preemptive\s+strike)s?\b|伊朗|中东|战争|冲突|原油|石油|霍尔木兹/i, symbols: ['CL=F', 'USO.US', 'XOM.US', 'GC=F'], theme: '地缘冲突与能源避险' },
  { pattern: /\b(gold|silver|bullion|precious metal)\b|黄金|白银|贵金属/i, symbols: ['GC=F', 'GLD.US'], theme: '贵金属与避险资产' },
  { pattern: /\b(bitcoin|btc|crypto|ethereum|eth|binance|coinbase)\b|\bSEC\b.{0,40}\b(?:crypto|bitcoin|btc|ethereum|eth|spot\s+etf|coinbase|binance|digital\s+asset)\b|比特币|以太坊|加密货币|虚拟货币|币安/i, symbols: ['BTC-USD', 'COIN.US', 'MSTR.US'], theme: '加密资产与相关概念股' },
  { pattern: /\b(hang seng|hkex|hong kong)\b|港股|恒生|港交所/i, symbols: ['3033.HK', '700.HK'], theme: '港股大盘与科技' },
];

const RATE_OR_TARIFF_TARGET = '(?:关键利率|基准利率|政策利率|指导利率|存款利率|贷款利率|准备金率|利率|关税|通胀预期|通胀预测)';
const RATE_ONLY_TARGET = '(?:关键利率|基准利率|政策利率|指导利率|存款利率|贷款利率|准备金率|利率)';

const BEARISH_PATTERNS: RegExp[] = [
  new RegExp(
    `\\b(?:hikes?|hiked|hiking|rate hike|hawkish|higher for longer|tighten|tightening)\\b|\\b(?:rais(?:e[sd]?|ing)|lift(?:s|ed|ing)?|increas(?:e[sd]?|ing))\\s+(?:the\\s+|its\\s+)?(?:key\\s+|benchmark\\s+|policy\\s+|official\\s+|overnight\\s+|interest\\s+)*rates?\\b|(?:上调|提高|调升)[^，。；\\n]{0,8}${RATE_OR_TARIFF_TARGET}|加息|鹰派|紧缩|收紧`,
    'i',
  ),
  /\b(tariff|sanction|ban|restrict|export control|crackdown|probe|lawsuit|antitrust|rocky|tension|escalat|conflict)\b|\b(?:trade|price|tariff|military|nuclear|regional|full-scale)\s+war\b|\bwar\s+(?:in|with|between|breaks?\s+out|escalation|risk)\b|\b(?:air\s*strike|missile\s+strike|drone\s+strike|military\s+strike|labor\s+strike|worker\s+strike|union\s+strike|port\s+strike|factory\s+strike)s?\b|关税|制裁|禁令|管制|调查|反垄断|崎岖|摩擦|升级|冲突|战争|打击/i,
  new RegExp(
    `\\b(miss|misses|plunge|slump|crash|drop|fell|fall|cut guidance|downgrade|layoff|recession|default|warning|termination|halt)\\b|不及预期|暴跌|大跌|下调(?![^，。；\\n]{0,8}${RATE_ONLY_TARGET})|裁员|衰退|违约|警告|终止|停产|承压|下跌`,
    'i',
  ),
];

const BULLISH_PATTERNS: RegExp[] = [
  new RegExp(
    `\\b(rate cut|cuts?\\s+(?:interest\\s+)?rates?|dovish|easing|stimulus|liquidity|qe|lower rate)\\b|(?:下调|调降)[^，。；\\n]{0,8}${RATE_ONLY_TARGET}|降息|鸽派|宽松|刺激|放水|降准`,
    'i',
  ),
  new RegExp(
    `\\b(beat|beats|surge|rally|soar|record high|upgrade|buyback|approval|approved|deal|agreement|truce|ceasefire|boost|breakthrough|launch)\\b|超预期|大涨|飙升|新高|上调(?![^，。；\\n]{0,8}${RATE_OR_TARIFF_TARGET})|回购|获批|达成协议|缓和|停火|突破|利好`,
    'i',
  ),
];

const AUTHORITY_SOURCE_LABELS: Array<[RegExp, string]> = [
  [/\breuters\b|路透/i, '路透社 (Reuters)'],
  [/\bbloomberg\b|彭博/i, '彭博社 (Bloomberg)'],
  [/\b(?:wsj|wall\s+street\s+journal)\b|华尔街日报/i, '华尔街日报 (WSJ)'],
  [/\b(?:ft|financial\s+times)\b|金融时报/i, '金融时报 (FT)'],
  [/\bcnbc\b/i, 'CNBC'],
  [/\bmarketwatch\b|市场观察/i, 'MarketWatch'],
  [/\bnikkei\b|日经/i, '日经亚洲 (Nikkei)'],
  [/\bfed_official\b|federalreserve\.gov/i, '美联储官方 (Fed)'],
  [/\becb_official\b|ecb\.europa\.eu/i, '欧洲央行官方 (ECB)'],
  [/\bboj_official\b|boj\.or\.jp/i, '日本央行官方 (BOJ)'],
  [/\bpboc_official\b/i, '中国央行官方 (PBOC)'],
  [/\bwallstreetcn\b|华尔街见闻/i, '华尔街见闻'],
  [/\bcls\b|财联社/i, '财联社'],
  [/\bscmp\b|南华早报/i, '南华早报 (SCMP)'],
  [/\bsec_edgar\b|sec\.gov/i, '美国证监会 (SEC)'],
  [/\bjin10\b|金十/i, '金十数据'],
  [/\bcaixin\b|财新/i, '财新'],
  [/\bvip_social\b/i, 'VIP 核心信源'],
  [/\bcoindesk\b/i, 'CoinDesk'],
  [/\btheblock\b/i, 'The Block'],
];

export function formatAuthoritySource(source?: string, url?: string): string {
  const probe = `${source || ''} ${url || ''}`.trim();
  for (const [pattern, label] of AUTHORITY_SOURCE_LABELS) {
    if (pattern.test(probe)) return label;
  }
  const cleanSource = (source || '').trim();
  return cleanSource || '财经快讯';
}

function cleanEventText(newsItem: Partial<NewsItem>): string {
  const stripped = stripHeadlineDecorations(newsItem.title || '');
  const title = stripped || (newsItem.title || '').trim();
  if (!title) return '最新市场快讯';
  return title;
}

function normalizeCandidateSymbol(raw: string): string | null {
  const cleaned = raw.trim().toUpperCase();
  if (!cleaned || cleaned.length > 24) return null;
  if (/^[A-Z0-9.=^-]+$/.test(cleaned)) return cleaned;
  return null;
}

function directionToLabel(direction: ImpactDirection): string {
  if (direction === 'bullish') return '偏多 📈';
  if (direction === 'bearish') return '偏空 📉';
  return '双向波动 ⚖️';
}

function sanitizeTextForImpact(text: string): string {
  return text
    .replace(/<[^>]*>/g, ' ')
    .replace(/https?:\/\/[^\s<>"')]+/gi, ' ')
    .replace(/&(?:nbsp|amp|lt|gt|quot|#39|#x27);/gi, ' ')
    .replace(/\bgoogle\s+news\b|谷歌新闻|原始标题:\s*/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function analyzeNewsImpact(
  newsItem: Partial<NewsItem>,
  aiAnalysis?: Partial<AnalysisResult> | null,
): NewsImpactAnalysis {
  const title = sanitizeTextForImpact(newsItem.title || '');
  const content = sanitizeTextForImpact(newsItem.content || '');
  const combined = `${title} ${content}`.trim();

  const matchedSymbols = new Set<string>();
  const matchedThemes: string[] = [];

  for (const sym of newsItem.symbols || []) {
    const normalized = normalizeCandidateSymbol(sym);
    if (normalized) matchedSymbols.add(normalized);
  }

  for (const rule of ENTITY_RULES) {
    if (rule.pattern.test(combined)) {
      matchedThemes.push(rule.theme);
      for (const s of rule.symbols) matchedSymbols.add(s);
    }
  }

  if (matchedSymbols.size === 0) {
    if (newsItem.market === 'hk') ['3033.HK', '700.HK'].forEach(s => matchedSymbols.add(s));
    else if (newsItem.market === 'a') ['600519.SH', '000001.SZ'].forEach(s => matchedSymbols.add(s));
    else if (newsItem.market === 'btc') ['BTC-USD', 'COIN.US'].forEach(s => matchedSymbols.add(s));
    else ['SPY.US', 'QQQ.US', 'GC=F'].forEach(s => matchedSymbols.add(s));
  }

  const symbols = [...matchedSymbols].slice(0, 6);

  let direction: ImpactDirection = 'two_way';
  const rawSentiment = String(aiAnalysis?.sentiment || '').toLowerCase();
  if (rawSentiment === 'positive' || rawSentiment === 'bullish') direction = 'bullish';
  else if (rawSentiment === 'negative' || rawSentiment === 'bearish') direction = 'bearish';
  else {
    const bullHits = BULLISH_PATTERNS.reduce((acc, re) => acc + (re.test(combined) ? 1 : 0), 0);
    const bearHits = BEARISH_PATTERNS.reduce((acc, re) => acc + (re.test(combined) ? 1 : 0), 0);
    if (bearHits > bullHits) direction = 'bearish';
    else if (bullHits > bearHits) direction = 'bullish';
    else direction = 'two_way';
  }

  let analysis = '';
  const aiText = [aiAnalysis?.impact, aiAnalysis?.summary].find(v => typeof v === 'string' && v.trim());
  if (aiText) {
    analysis = aiText.trim();
  } else {
    const themeStr = matchedThemes.length ? matchedThemes.slice(0, 2).join('、') : '大盘风险偏好';
    if (direction === 'bearish') {
      analysis = `涉及${themeStr}，事件偏向利空/风险扰动，短期可能压制相关权益与成长股估值，避险资产（黄金/美债）或相对抗跌。`;
    } else if (direction === 'bullish') {
      analysis = `涉及${themeStr}，事件偏向利多/预期改善，短期有望提振相关板块风险偏好与资金流入，关注量价配合。`;
    } else {
      analysis = `涉及${themeStr}，多空因素交织或属政策前瞻表态，短期易引发高波动与风格切换，建议等待市场方向确认。`;
    }
  }

  return {
    sourceLabel: formatAuthoritySource(newsItem.source, newsItem.url),
    event: cleanEventText(newsItem),
    direction,
    directionLabel: directionToLabel(direction),
    analysis,
    symbols,
  };
}

export function formatNewsPushBody(
  newsItem: Partial<NewsItem>,
  aiAnalysis?: Partial<AnalysisResult> | null,
): string {
  const impact = analyzeNewsImpact(newsItem, aiAnalysis);
  const lines = [
    `【权威来源】${impact.sourceLabel}`,
    `【核心事件】${impact.event}`,
    `【方向与影响】${impact.directionLabel}｜${impact.analysis}`,
    `【涉及标的】${impact.symbols.join(', ')}`,
  ];
  return lines.join('\n');
}
