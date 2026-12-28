import { createHash } from 'crypto';
import type { NewsItem } from '../../models/signal';
import { redisClient } from '../../db/redis';

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

const LEADING_DECORATION_RE = /^(?:(?:🔴|⚡|🚨|🔥|📢)\s*)+/u;
const VIP_PREFIX_RE = /^\[VIP[·•・][^\]]{1,24}\]\s*/iu;
const BREAKING_PREFIX_RE = /^(?:breaking|exclusive|alert|update\s*\d*|flash|快讯|突发|独家|更新)\s*[:：\-—–]\s*/iu;
const BRACKET_TAG_RE = /^(?:【(?:快讯|突发|独家|重磅|财联社|华尔街见闻|金十)】\s*)+/u;

// Trailing outlet/publisher suffixes common in Google News, Yahoo, and syndicated RSS feeds.
const KNOWN_PUBLISHER_TAIL_RE = /\s+(?:[-–—|｜])\s+(?:reuters|bloomberg(?:\.com)?|cnbc|wsj|wall\s+street\s+journal|financial\s+times|ft|marketwatch|nikkei|scmp|ap|associated\s+press|barron'?s|yahoo\s+finance|seeking\s+alpha|motley\s+fool|tradingview|facebook|wetm|whdh|news4jax|boston\s+herald|press\s+democrat|the\s+herald\s+journal|scranton\s+times[- ]tribune|wral|fx\s*news\s*group|路透社?|路透中文网|彭博社?|华尔街日报|金融时报|市场观察|财联社|华尔街见闻|密苏里州|《?南华早报》?|《?联合早报》?|《?日经亚洲》?)\s*$/iu;
const PIPE_COMMENT_TAIL_RE = /\s*[|｜]\s*(?:通过\s+ANC\s*24\/7.*|links?\s+to\s+full\s+story.*|[^|｜]{2,60})$/iu;
const GENERIC_PUBLISHER_DASH_RE = /\s+[-–—]\s+(《?[A-Za-z0-9\u4e00-\u9fff.'&/ ]{2,42}》?)$/u;
const BY_AUTHOR_TAIL_RE = /\s+by\s+[A-Za-z0-9_.-]{2,32}\s*$/i;

export function stripHeadlineDecorations(rawTitle: string): string {
  let text = (rawTitle || '').normalize('NFKC').trim();
  if (!text) return '';

  // Strip leading tags/emojis/prefixes iteratively (e.g. "🔴 [VIP·特朗普] BREAKING: ...")
  for (let i = 0; i < 4; i++) {
    const next = text
      .replace(LEADING_DECORATION_RE, '')
      .replace(VIP_PREFIX_RE, '')
      .replace(BRACKET_TAG_RE, '')
      .replace(BREAKING_PREFIX_RE, '')
      .trim();
    if (next === text) break;
    text = next;
  }

  // Strip trailing publisher/source suffixes
  for (let i = 0; i < 3; i++) {
    let next = text.replace(KNOWN_PUBLISHER_TAIL_RE, '').trim();
    if (next === text && PIPE_COMMENT_TAIL_RE.test(next)) {
      const candidate = next.replace(PIPE_COMMENT_TAIL_RE, '').trim();
      if (candidate.length >= 8) next = candidate;
    }
    if (next === text) {
      const m = next.match(GENERIC_PUBLISHER_DASH_RE);
      if (m) {
        const tail = m[1].trim();
        const prefix = next.slice(0, m.index).trim();
        // Only strip trailing " - Outlet" when prefix is a full headline and tail doesn't look like financial data or a cited bill/report
        const tailLooksLikeData = /[%％$€£¥]|billion|million|trillion|bps|基点|亿|万|\d+\.\d+/i.test(tail);
        const hasBalancedGuillemets = (!tail.includes('《') && !tail.includes('》')) || /^《[^《》]+》$/u.test(tail);
        const looksLikeDocumentTitle = /^《.*(?:法案|报告|白皮书|条约|协议|条例|指南|纲要|20\d{2}).*》$/u.test(tail);
        if (prefix.length >= 10 && !tailLooksLikeData && hasBalancedGuillemets && !looksLikeDocumentTitle && tail.split(/\s+/).length <= 5) {
          next = prefix;
        }
      }
    }
    next = next.replace(BY_AUTHOR_TAIL_RE, '').trim();
    if (next === text) break;
    text = next;
  }

  return text
    .replace(/\s+/gu, ' ')
    .replace(/[。.!！]+$/u, '')
    .trim();
}

const BILINGUAL_CONCEPT_RULES: Array<[string, RegExp]> = [
  // Leaders / Officials
  ['trump', /\b(?:donald\s+)?trump\b|特朗普|川普/i],
  ['xi', /\bxi(?:\s+jinping)?\b|习近平/i],
  ['powell', /\b(?:jerome\s+)?powell\b|鲍威尔/i],
  ['warsh', /\b(?:kevin\s+)?warsh\b|沃什/i],
  ['musk', /\b(?:elon\s+)?musk\b|马斯克/i],
  ['bessent', /\b(?:scott\s+)?bessent\b|贝森特/i],
  ['lagarde', /\blagarde\b|拉加德/i],
  ['ueda', /\bueda\b|植田和男/i],

  // Countries / Regions
  ['china', /\b(?:china|chinese|beijing|prc)\b|中国|北京(?!时间)|中方|中概/i],
  ['us', /\b(?:united\s+states|u\.s\.a?\.?|us\b|america(?:n)?|washington|white\s+house)\b|美国|美方|华盛顿|白宫/i],
  ['eu', /\b(?:european\s+union|eurozone|eu\b)\b|欧盟|欧元区/i],
  ['japan', /\b(?:japan|japanese|tokyo)\b|日本|东京/i],
  ['iran', /\biran(?:ian)?\b|伊朗/i],
  ['israel', /\bisrael(?:i)?\b|以色列/i],
  ['russia', /\brussia(?:n)?\b|俄罗斯|俄方/i],
  ['ukraine', /\bukrain(?:e|ian)\b|乌克兰/i],
  ['taiwan', /\btaiwan(?:ese)?\b|台湾/i],
  ['singapore', /\bsingapore(?:an)?\b|新加坡/i],

  // Central banks / Institutions
  ['fed', /\b(?:federal\s+reserve|fomc|fed)\b|美联储|联储|议息/i],
  ['ecb', /\b(?:ecb|european\s+central\s+bank)\b|欧洲央行|欧央行/i],
  ['boj', /\b(?:boj|bank\s+of\s+japan)\b|日本央行|日央行/i],
  ['pboc', /\b(?:pboc|people'?s\s+bank\s+of\s+china)\b|中国央行|人民银行/i],
  ['boe', /\b(?:boe|bank\s+of\s+england)\b|英国央行/i],
  ['opec', /\bopec\+?\b|欧佩克/i],
  ['sec', /\bsec\b|美国证监会|证监会/i],
  ['fda', /\bfda\b/i],

  // Mega-cap / Key Assets
  ['nvda', /\b(?:nvidia|nvda)\b|英伟达|辉达/i],
  ['aapl', /\b(?:apple|aapl)\b|苹果/i],
  ['tsla', /\b(?:tesla|tsla|robotaxi)\b|特斯拉/i],
  ['msft', /\b(?:microsoft|msft)\b|微软/i],
  ['googl', /\b(?:google|alphabet|googl)\b|谷歌/i],
  ['meta', /\b(?:meta\s+platforms|meta)\b/i],
  ['amzn', /\b(?:amazon|amzn|aws)\b|亚马逊/i],
  ['tsmc', /\b(?:tsmc|tsm)\b|台积电/i],
  ['amd', /\bamd\b/i],
  ['asml', /\basml\b|阿斯麦/i],
  ['tencent', /\btencent\b|腾讯/i],
  ['baba', /\b(?:alibaba|baba)\b|阿里巴巴|阿里/i],
  ['btc', /\b(?:bitcoin|btc)\b|比特币/i],
  ['eth', /\b(?:ethereum|eth)\b|以太坊/i],
  ['gold', /\b(?:gold|bullion|xau(?:usd)?)\b|黄金/i],
  ['oil', /\b(?:crude|oil|brent|wti)\b|原油|石油/i],
  ['sp500', /\b(?:s&p\s*500|sp500|spy)\b|标普\s*500|标准普尔\s*500/i],
  ['hk_stocks', /\b(?:hong\s+kong\s+(?:stocks?|shares?|equities|market)|hang\s+seng|\bhsi\b)\b|香港股市|港股|恒生指数|恒指/i],

  // Core Catalysts / Actions
  ['chip', /\b(?:computing\s+chips?|ai\s+chips?|semiconductors?|chips?|gpus?)\b|计算芯片|芯片|半导体|算力/i],
  ['export', /\bexport(?:s|ed|ing)?\b|出口/i],
  ['tariff', /\btariffs?\b|\bduties\b|关税/i],
  ['sanction', /\bsanctions?\b|制裁/i],
  ['restriction', /\b(?:bans?|banned|restrict(?:s|ed|ions?)?|controls?)\b|禁令|管制|限制/i],
  ['rate_cut', /\b(?:rate\s+cuts?|cuts?\s+(?:[\w-]+\s+){0,2}(?:interest\s+)?rates?|slashes?\s+(?:[\w-]+\s+){0,2}(?:interest\s+)?rates?|lowers?\s+(?:[\w-]+\s+){0,2}(?:interest\s+)?rates?)\b|降息|下调(?:[\u4e00-\u9fff]{0,4})?利率|将利率下调/i],
  ['rate_hike', /\b(?:rate\s+hikes?|hikes?\s+(?:[\w-]+\s+){0,2}(?:interest\s+)?rates?|raises?\s+(?:[\w-]+\s+){0,2}(?:interest\s+)?rates?|increases?\s+(?:[\w-]+\s+){0,2}(?:interest\s+)?rates?)\b|加息|上调(?:[\u4e00-\u9fff]{0,4})?利率|将利率上调/i],
  ['rate_hold', /\b(?:holds?\s+(?:[\w-]+\s+){0,2}(?:interest\s+)?rates?|keeps?\s+(?:[\w-]+\s+){0,2}(?:interest\s+)?rates?\s+(?:steady|unchanged|on\s+hold)|leaves?\s+(?:[\w-]+\s+){0,2}(?:interest\s+)?rates?\s+unchanged)\b|维持(?:[\u4e00-\u9fff]{0,4})?利率(?:不变)?|按兵不动/i],
  ['rate', /\b(?:interest\s+rates?|rates?)\b|利率/i],
  ['cpi', /\bcpi\b|消费者物价|通胀/i],
  ['pce', /\bpce\b/i],
  ['nfp', /\b(?:nonfarm\s+payrolls?|non-farm\s+payrolls?|payrolls?|nfp|jobs\s+report)\b|非农/i],
  ['gdp', /\bgdp\b|国内生产总值/i],
  ['pmi', /\bpmi\b|采购经理/i],
  ['unemployment', /\b(?:unemployment|jobless\s+claims|initial\s+claims)\b|失业率|初请失业金|首次申请失业救济|申请失业救济/i],
  ['treasury', /\b(?:treasur(?:y|ies)|bond\s+yields?|yields?|auction)\b|美债|国债|收益率/i],
  ['earnings', /\b(?:earnings|revenues?|eps|profits?|quarterly\s+results?|sales)\b|财报|营收|利润|净利|业绩|销售额|盈利/i],
  ['guidance', /\b(?:guidance|outlook)\b|指引/i],
  ['beat', /\b(?:beats?|tops?|surpasses?|exceeds?)\b|超预期|超出预期/i],
  ['miss', /\b(?:miss(?:es)?|falls?\s+short)\b|不及预期|低于预期/i],
  ['merger', /\b(?:acquir(?:e[sd]?|ing)|acquisitions?|mergers?|buyouts?)\b|收购|并购|合并/i],
  ['buyback', /\b(?:buybacks?|share\s+repurchases?)\b|回购/i],
  ['dividend', /\bdividends?\b|分红|派息/i],
  ['antitrust', /\b(?:antitrust|doj|ftc)\b|反垄断|立案调查/i],
  ['criminal_charges', /\b(?:criminal\s+charges?|charg(?:e[sd]?|ing)|indict(?:s|ed|ing|ment)?|prosecut(?:e[sd]?|ing|ors?))\b|刑事指控|指控|起诉/i],
  ['financial_crime', /\b(?:financial\s+crimes?|criminal\s+proceeds?|money\s+laundering|illicit\s+proceeds?)\b|金融犯罪|犯罪所得|洗钱/i],
  ['etf', /\b(?:spot\s+)?etf\b|现货\s*etf/i],
  ['outflow', /\boutflows?\b|净流出|流出/i],
  ['inflow', /\binflows?\b|净流入|流入/i],
  ['hack', /\b(?:hack(?:ed|s)?|exploit(?:ed)?|stolen|breach)\b|黑客|被盗/i],
  ['output_cut', /\b(?:supply\s+cuts?|output\s+cuts?|production\s+cuts?)\b|减产/i],
  ['war', /\b(?:air\s*strikes?|missile\s+strikes?|invasion|ceasefire|truce|war\s+escalat)/i],
];

const STOP_WORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'on', 'at', 'for', 'from', 'with', 'by', 'as',
  'is', 'are', 'was', 'were', 'be', 'been', 'being', 'says', 'said', 'say', 'told', 'tell', 'could',
  'more', 'will', 'would', 'may', 'might', 'that', 'this', 'its', 'his', 'her', 'their', 'after',
  'over', 'into', 'about', 'amid', 'new', 'report', 'reports', 'news', 'update',
]);

const PREVIEW_OR_REMINDER_RE =
  /^(?:提醒|预告)\s*[:：]|\b(?:preview|outlook|ahead\s+of|reminder)\b|展望\s*\d{4}|前瞻|将于.{0,20}(?:公布|发布)/i;

export interface SemanticFingerprint {
  normalizedTitle: string;
  canonicalTokens: string[];
  lexicalTokens: string[];
  unmappedLatinTokens?: string[];
  numericSignatures: string[];
  isPreview?: boolean;
  fingerprintKey: string | null;
}

const MAPPED_SUBJECT_TOKENS = new Set([
  'trump', 'xi', 'powell', 'warsh', 'musk', 'bessent', 'lagarde', 'ueda',
  'fed', 'ecb', 'boj', 'pboc', 'boe', 'opec', 'sec', 'fda',
  'nvda', 'aapl', 'tsla', 'msft', 'googl', 'meta', 'amzn', 'tsmc', 'amd', 'asml', 'tencent', 'baba',
  'btc', 'eth', 'gold', 'oil', 'sp500', 'hk_stocks',
]);

function isEnforcementOnlyFingerprint(canonicalTokens: readonly string[]): boolean {
  return canonicalTokens.includes('criminal_charges') || canonicalTokens.includes('financial_crime');
}

function hasSharedMappedSubject(tokensA: readonly string[], tokensB: readonly string[]): boolean {
  const setB = new Set(tokensB);
  return tokensA.some(token => MAPPED_SUBJECT_TOKENS.has(token) && setB.has(token));
}

function hasUnmappedEntityConflict(entitiesA: readonly string[], entitiesB: readonly string[]): boolean {
  if (!entitiesA.length || !entitiesB.length) return false;
  const setB = new Set(entitiesB);
  return !entitiesA.some(entity => setB.has(entity));
}

function hasEnforcementEntityConflict(a: SemanticFingerprint, b: SemanticFingerprint): boolean {
  if (!isEnforcementOnlyFingerprint(a.canonicalTokens) || !isEnforcementOnlyFingerprint(b.canonicalTokens)) {
    return false;
  }
  if (hasSharedMappedSubject(a.canonicalTokens, b.canonicalTokens)) return false;
  return hasUnmappedEntityConflict(a.unmappedLatinTokens ?? [], b.unmappedLatinTokens ?? []);
}

export function extractNumericSignatures(text: string): string[] {
  const normalized = (text || '').normalize('NFKC').toLowerCase();
  const sigs = new Set<string>();

  for (const m of normalized.matchAll(/(\d+(?:\.\d+)?)\s*(%|％)/g)) {
    sigs.add(`${Number(m[1])}%`);
  }
  for (const m of normalized.matchAll(/(\d+(?:\.\d+)?)\s*(?:bps|basis\s+points?|个?基点)/g)) {
    sigs.add(`${Number(m[1])}bps`);
  }
  if (/(?:\bquarter[- ]?(?:percentage[- ]?)?point\b|四分之一个百分点)/i.test(normalized)) {
    sigs.add('25bps');
  }
  if (/(?:\bhalf[- ]?(?:a\s+)?(?:percentage[- ]?)?point\b|半个百分点)/i.test(normalized)) {
    sigs.add('50bps');
  }
  for (const m of normalized.matchAll(/(?:\$|usd\s*)(\d+(?:\.\d+)?)\s*(billion|bn|b|million|mn|m|trillion|tn|t)\b/g)) {
    const unit = m[2].startsWith('t') ? 't' : m[2].startsWith('b') ? 'b' : 'm';
    sigs.add(`$${Number(m[1])}${unit}`);
  }
  for (const m of normalized.matchAll(/(\d+(?:\.\d+)?)\s*亿美元/g)) {
    const num = Number(m[1]);
    if (num >= 10) sigs.add(`$${Number((num / 10).toFixed(2))}b`);
    else sigs.add(`$${Math.round(num * 100)}m`);
  }
  return [...sigs].sort();
}

export function buildSemanticFingerprint(item: Partial<NewsItem>): SemanticFingerprint {
  const cleaned = stripHeadlineDecorations(item.title || '');
  const normalizedTitle = cleaned.toLowerCase();
  const canonicalSet = new Set<string>();
  const isPreview = PREVIEW_OR_REMINDER_RE.test(cleaned);

  for (const [token, pattern] of BILINGUAL_CONCEPT_RULES) {
    if (pattern.test(cleaned)) {
      canonicalSet.add(token);
      if (token === 'rate_cut' || token === 'rate_hike' || token === 'rate_hold') {
        canonicalSet.add('rate');
      }
    }
  }

  // Extract lexical tokens (English words >= 3 chars + CJK 2-grams) for fallback similarity
  const lexicalSet = new Set<string>();
  const unmappedLatinSet = new Set<string>();
  const enWords = normalizedTitle.match(/[a-z][a-z0-9]{2,}/g) || [];
  for (const w of enWords) {
    if (!STOP_WORDS.has(w)) {
      lexicalSet.add(w);
      if (!BILINGUAL_CONCEPT_RULES.some(([, pattern]) => pattern.test(w))) {
        unmappedLatinSet.add(w);
      }
    }
  }
  const cjkChunks = cleaned.match(/[\u4e00-\u9fff]{2,}/g) || [];
  for (const chunk of cjkChunks) {
    for (let i = 0; i < chunk.length - 1; i++) {
      lexicalSet.add(chunk.slice(i, i + 2));
    }
  }

  const canonicalTokens = [...canonicalSet].sort();
  const lexicalTokens = [...lexicalSet].sort();
  const unmappedLatinTokens = [...unmappedLatinSet].sort();
  const numericSignatures = extractNumericSignatures(cleaned);

  let fingerprintKey: string | null = null;
  if (canonicalTokens.length >= 3) {
    fingerprintKey = isPreview
      ? digest(['sem:v1', canonicalTokens, numericSignatures, 'preview'])
      : digest(['sem:v1', canonicalTokens, numericSignatures]);
  } else if (cleaned.length >= 8) {
    fingerprintKey = isPreview
      ? digest(['lex:v1', normalizedTitle, numericSignatures, 'preview'])
      : digest(['lex:v1', normalizedTitle, numericSignatures]);
  }

  return {
    normalizedTitle,
    canonicalTokens,
    lexicalTokens,
    unmappedLatinTokens,
    numericSignatures,
    isPreview,
    fingerprintKey,
  };
}

export function semanticEventKey(item: Partial<NewsItem>): string | null {
  return buildSemanticFingerprint(item).fingerprintKey;
}

function jaccardSimilarity(a: string[], b: string[]): number {
  if (!a.length || !b.length) return 0;
  const setA = new Set(a);
  const setB = new Set(b);
  let intersection = 0;
  for (const v of setA) {
    if (setB.has(v)) intersection++;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function overlapCoefficient(a: string[], b: string[]): number {
  if (!a.length || !b.length) return 0;
  const setA = new Set(a);
  const setB = new Set(b);
  let intersection = 0;
  for (const v of setA) {
    if (setB.has(v)) intersection++;
  }
  return intersection / Math.min(setA.size, setB.size);
}

type FigureUnitFamily = '%' | 'bps' | '$';

function figureUnitFamily(sig: string): FigureUnitFamily {
  if (sig.endsWith('%')) return '%';
  if (sig.endsWith('bps')) return 'bps';
  return '$';
}

function isSubset(smaller: Set<string>, larger: Set<string>): boolean {
  for (const value of smaller) {
    if (!larger.has(value)) return false;
  }
  return true;
}

/**
 * Checks whether two figure sets genuinely conflict within a shared unit family.
 * Subset/superset figures (e.g. `['25bps']` vs `['2.75%', '25bps']`) and disjoint
 * unit families (rate-step `bps` vs rate-level `%`) are treated as compatible.
 */
export function areFigureSetsConflicting(sigsA: readonly string[], sigsB: readonly string[]): boolean {
  if (!sigsA.length || !sigsB.length) return false;
  const families: FigureUnitFamily[] = ['%', 'bps', '$'];
  for (const family of families) {
    const setA = new Set(sigsA.filter(sig => figureUnitFamily(sig) === family));
    const setB = new Set(sigsB.filter(sig => figureUnitFamily(sig) === family));
    if (!setA.size || !setB.size) continue;
    if (!isSubset(setA, setB) && !isSubset(setB, setA)) {
      return true;
    }
  }
  return false;
}

function hasConflictingFigures(a: SemanticFingerprint, b: SemanticFingerprint): boolean {
  return areFigureSetsConflicting(a.numericSignatures, b.numericSignatures);
}

export function computeSemanticSimilarity(a: SemanticFingerprint, b: SemanticFingerprint): number {
  if (Boolean(a.isPreview) !== Boolean(b.isPreview)) return 0;
  if (hasConflictingFigures(a, b)) return 0;
  if (hasEnforcementEntityConflict(a, b)) return 0;
  if (a.fingerprintKey && b.fingerprintKey && a.fingerprintKey === b.fingerprintKey) return 1;
  const canonicalJaccard = jaccardSimilarity(a.canonicalTokens, b.canonicalTokens);
  const lexicalJaccard = jaccardSimilarity(a.lexicalTokens, b.lexicalTokens);
  return Math.max(canonicalJaccard, lexicalJaccard);
}

export function areSemanticallyDuplicate(
  aInput: Partial<NewsItem> | SemanticFingerprint,
  bInput: Partial<NewsItem> | SemanticFingerprint,
): boolean {
  const a = 'canonicalTokens' in aInput ? aInput : buildSemanticFingerprint(aInput);
  const b = 'canonicalTokens' in bInput ? bInput : buildSemanticFingerprint(bInput);

  if (Boolean(a.isPreview) !== Boolean(b.isPreview)) return false;
  if (hasConflictingFigures(a, b)) return false;
  if (hasEnforcementEntityConflict(a, b)) return false;
  if (a.fingerprintKey && b.fingerprintKey && a.fingerprintKey === b.fingerprintKey) return true;

  if (a.canonicalTokens.length >= 3 && b.canonicalTokens.length >= 3) {
    const jaccard = jaccardSimilarity(a.canonicalTokens, b.canonicalTokens);
    if (jaccard >= 0.65) return true;
    const overlap = overlapCoefficient(a.canonicalTokens, b.canonicalTokens);
    const sharedCount = a.canonicalTokens.filter(t => b.canonicalTokens.includes(t)).length;
    if (sharedCount >= 3 && overlap >= 0.75) return true;
  }

  if (a.lexicalTokens.length >= 4 && b.lexicalTokens.length >= 4) {
    if (jaccardSimilarity(a.lexicalTokens, b.lexicalTokens) >= 0.72) return true;
  }

  return false;
}

export const SEMANTIC_DEDUP_WINDOW_SECONDS = 12 * 3600; // 12 hours

interface SemanticRecord {
  fingerprint: SemanticFingerprint;
  eventKey?: string | null;
  expiresAt: number;
}

const semanticWindowByScope = new Map<string, SemanticRecord[]>();
const MAX_RECORDS_PER_SCOPE = 500;

function pruneScope(scope: string, now: number): SemanticRecord[] {
  const existing = semanticWindowByScope.get(scope);
  if (!existing) return [];
  const active = existing.filter(r => r.expiresAt > now);
  if (active.length === 0) semanticWindowByScope.delete(scope);
  else semanticWindowByScope.set(scope, active);
  return active;
}

export function resetSemanticDedupCacheForTests(): void {
  semanticWindowByScope.clear();
}

/**
 * Claims a cross-source, cross-language semantic event within a 12-hour window.
 * Returns `true` if this is the first time the underlying event is seen in `scope`,
 * or `false` if a semantically equivalent event (or same DB eventKey) was already seen.
 */
export async function claimSemanticEvent(
  scope: string,
  item: Partial<NewsItem>,
  ttlSeconds = SEMANTIC_DEDUP_WINDOW_SECONDS,
): Promise<boolean> {
  const now = Date.now();
  const fp = buildSemanticFingerprint(item);
  const eventKey = item.eventKey?.trim() || null;

  // 1. Check in-memory 12h window (supports fuzzy Jaccard/entity-overlap matching across languages)
  const recent = pruneScope(scope, now);
  for (const record of recent) {
    if (eventKey && record.eventKey && record.eventKey === eventKey) {
      return false;
    }
    if (areSemanticallyDuplicate(fp, record.fingerprint)) {
      return false;
    }
  }

  // 2. Check Redis exact semantic fingerprint / canonical bucket / eventKey (12h TTL) when get + setEx are available
  const hasRedisGetSetEx = typeof redisClient?.get === 'function' && typeof redisClient?.setEx === 'function';
  if (hasRedisGetSetEx) {
    try {
      const skipExactFpInRedis =
        fp.canonicalTokens.length >= 3
        && isEnforcementOnlyFingerprint(fp.canonicalTokens)
        && !fp.canonicalTokens.some(token => MAPPED_SUBJECT_TOKENS.has(token));

      const redisKeys: string[] = [];
      if (fp.fingerprintKey && !skipExactFpInRedis) redisKeys.push(`news:sem:${scope}:${fp.fingerprintKey}`);
      if (eventKey) redisKeys.push(`news:evkey:${scope}:${eventKey}`);

      for (const key of redisKeys) {
        if (await redisClient.get(key)) {
          return false;
        }
      }

      let canonRedisKey: string | null = null;
      let seenCanonEntries: Array<{ sigs: string[]; entities: string[] }> = [];
      if (fp.canonicalTokens.length >= 3) {
        const canonHash = digest(['sem-canon:v1', fp.canonicalTokens, Boolean(fp.isPreview)]);
        canonRedisKey = `news:sem:${scope}:c:${canonHash}`;
        const rawCanon = await redisClient.get(canonRedisKey);
        if (rawCanon) {
          try {
            const parsed = JSON.parse(rawCanon) as unknown;
            if (Array.isArray(parsed)) {
              seenCanonEntries = parsed.flatMap(entry => {
                if (Array.isArray(entry) && entry.every(item => typeof item === 'string')) {
                  return [{ sigs: entry, entities: [] }];
                }
                if (
                  entry
                  && typeof entry === 'object'
                  && Array.isArray((entry as { sigs?: unknown }).sigs)
                  && (entry as { sigs: unknown[] }).sigs.every(item => typeof item === 'string')
                ) {
                  const entities = Array.isArray((entry as { entities?: unknown }).entities)
                    ? (entry as { entities: unknown[] }).entities.filter((item): item is string => typeof item === 'string')
                    : [];
                  return [{ sigs: (entry as { sigs: string[] }).sigs, entities }];
                }
                return [];
              });
              const entities = fp.unmappedLatinTokens ?? [];
              const enforceEntityMatch = isEnforcementOnlyFingerprint(fp.canonicalTokens)
                && !fp.canonicalTokens.some(token => MAPPED_SUBJECT_TOKENS.has(token));
              if (seenCanonEntries.some(prev =>
                !areFigureSetsConflicting(fp.numericSignatures, prev.sigs)
                && (!enforceEntityMatch || !hasUnmappedEntityConflict(entities, prev.entities)))) {
                return false;
              }
            }
          } catch {
            // Ignore malformed Redis entry and overwrite cleanly below.
          }
        }
      }

      for (const key of redisKeys) {
        await redisClient.setEx(key, ttlSeconds, '1');
      }
      if (canonRedisKey) {
        const nextCanonEntries = [
          ...seenCanonEntries,
          { sigs: fp.numericSignatures, entities: fp.unmappedLatinTokens ?? [] },
        ].slice(-10);
        await redisClient.setEx(canonRedisKey, ttlSeconds, JSON.stringify(nextCanonEntries));
      }
    } catch {
      // Fall back to in-memory window when Redis is unavailable
    }
  }

  // 3. Record in in-memory 12h window
  const updated = [...recent, { fingerprint: fp, eventKey, expiresAt: now + ttlSeconds * 1000 }];
  if (updated.length > MAX_RECORDS_PER_SCOPE) {
    updated.splice(0, updated.length - MAX_RECORDS_PER_SCOPE);
  }
  semanticWindowByScope.set(scope, updated);
  return true;
}

// Only collapse high-confidence headline equivalents. Retain sign, percentage,
// period, ticker and direction. A changed amount belongs to a new revision.
export function newsIdentity(item: Partial<NewsItem>) {
  const time = item.publishedAt && new Date(item.publishedAt);
  if (!time || !Number.isFinite(time.getTime()) || !item.market || !item.title) return null;
  const symbols = [...new Set((item.symbols ?? []).map(s => s.trim().toUpperCase()).filter(Boolean))].sort();
  const title = stripHeadlineDecorations(item.title).toLowerCase();
  if (title.length < 8) return null;
  const topic = title.replace(/\d+(?:\.\d+)?(?=\s*(?:%|亿元|亿美元|万美元|million\b|billion\b|bps\b))/gu, '#');
  const key = digest([item.market, symbols, time.toISOString().slice(0, 10), topic]);
  return { key, revision: digest([key, title]) };
}

// Fetch the earliest evidence even if it predates the current feed page.
export const recentEventsSql = `WITH recent AS (
  SELECT * FROM news_items ORDER BY published_at DESC NULLS LAST, created_at DESC LIMIT $1
), heads AS (
  SELECT DISTINCT ON (COALESCE(event_key, id::text)) * FROM recent
  ORDER BY COALESCE(event_key, id::text), published_at DESC, created_at DESC, id
)
SELECT h.*, (
  SELECT jsonb_agg(jsonb_build_object('id', n.id, 'source', n.source, 'title', n.title,
    'publishedAt', n.published_at, 'url', n.url) ORDER BY n.published_at, n.id)
  FROM news_items n WHERE n.event_key = h.event_key
) AS timeline
FROM heads h ORDER BY h.published_at DESC, h.created_at DESC`;
