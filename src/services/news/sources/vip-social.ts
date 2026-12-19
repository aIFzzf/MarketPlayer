import { proxyAwareFetch } from '../../../utils/http';
import { canonicalizeNewsUrl, parseRSSItems } from '../utils/rss';
import { logger } from '../../../utils/logger';
import { NewsItem } from '../../../models/signal';

export type VipPlatform = 'x' | 'truthsocial' | 'rss';

export interface VipAccount {
  handle: string;
  name: string;
  role: string;
  platforms: VipPlatform[];
  googleNewsQuery: string;
}

export interface VipMarketMatchResult {
  match: boolean;
  symbols: string[];
  matchedKeywords: string[];
}

interface RawVipPost {
  externalId: string;
  title: string;
  content?: string;
  url: string;
  publishedAt: Date;
  publisherName?: string;
  publisherDomain?: string;
  isGoogleNews?: boolean;
}

const FETCH_TIMEOUT_MS = 5_000;
const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const VIP_FEED_CACHE_TTL_MS = 2 * 60 * 1000;
const VIP_ERROR_BACKOFF_MS = 3 * 60 * 1000;
const VIP_RATE_LIMIT_BASE_BACKOFF_MS = 5 * 60 * 1000;
const VIP_RATE_LIMIT_MAX_BACKOFF_MS = 30 * 60 * 1000;
const GOOGLE_NEWS_SHARED_BACKOFF_BASE_MS = 3 * 60 * 1000;
const VIP_ACCOUNT_FETCH_CONCURRENCY = 2;

export const DEFAULT_VIP_ACCOUNTS: VipAccount[] = [
  {
    handle: 'realDonaldTrump',
    name: '特朗普',
    role: '美国总统 / Truth Social & X',
    platforms: ['x', 'truthsocial', 'rss'],
    googleNewsQuery: '("Donald Trump" OR "Truth Social") (tariff OR Fed OR China OR oil OR crypto OR stock OR treasury)',
  },
  {
    handle: 'elonmusk',
    name: '马斯克',
    role: 'Tesla / SpaceX / xAI CEO',
    platforms: ['x', 'rss'],
    googleNewsQuery: '("Elon Musk") (Tesla OR TSLA OR Bitcoin OR DOGE OR crypto OR AI OR chip OR China OR tariff)',
  },
  {
    handle: 'federalreserve',
    name: '美联储',
    role: 'Federal Reserve / FOMC',
    platforms: ['x', 'rss'],
    googleNewsQuery: '("Federal Reserve" OR "Jerome Powell" OR "FOMC") ("rate cut" OR "rate hike" OR inflation OR CPI OR treasury OR yield OR recession)',
  },
  {
    handle: 'SecScottBessent',
    name: '美国财长',
    role: 'U.S. Treasury Secretary',
    platforms: ['x', 'rss'],
    googleNewsQuery: '("Scott Bessent" OR "Treasury Secretary") (tariff OR treasury OR yield OR dollar OR China OR debt OR tax OR Fed)',
  },
];

let configuredVipAccounts: VipAccount[] = DEFAULT_VIP_ACCOUNTS.map(account => ({
  ...account,
  platforms: [...account.platforms],
}));

export function getVipAccounts(): VipAccount[] {
  return configuredVipAccounts.map(account => ({
    ...account,
    platforms: [...account.platforms],
  }));
}

export function setVipAccounts(accounts: VipAccount[]): VipAccount[] {
  configuredVipAccounts = accounts
    .filter(account => Boolean(account?.handle?.trim() && account?.name?.trim()))
    .map(account => ({
      ...account,
      handle: account.handle.trim(),
      name: account.name.trim(),
      platforms: account.platforms?.length ? [...account.platforms] : ['rss'],
    }));
  return getVipAccounts();
}

interface KeywordRule {
  label: string;
  pattern: RegExp;
  exclude?: RegExp;
  symbols: string[];
}

const VIP_NOISE_PATTERN = /\b(teslarati|notateslaapp|tmz|page\s*six|dailymail|ladbible|unilad|boredpanda|buzzfeed|the\s+sun|held\s+hostage\s+by\s+a|laugh(?:s|ing|ed)?|jok(?:e|es|ing)|hilarious|funny|viral|meme|memes|kitten|puppy|cat\b|cats\b|dog\b|dogs\b|pet\b|pets\b|caught\s+on\s+camera|video\s+shows|spotted\s+at|trolls?|roasts?|girlfriend|dating|wedding|birthday|divorce|mansion|yacht)\b|被一只猫|猫咪|宠物|在笑|大笑|调侃|段子|趣闻|搞笑|热搜|网友|吐槽|八卦|围观|花边|偶遇|扣为人质/i;

const VIP_SPAM_OR_EDITORIAL_PATTERN =
  /^\s*(?:editorial|opinion|commentary|op-ed|letters?\s+to\s+the\s+editor|sponsored|advertorial)\s*:|\b(?:tradingview|tgsignals|facebook|reddit|tiktok|instagram|youtube|substack|medium\.com|quora|wetm|whdh|news4jax|the\s+herald\s+journal|the\s+press\s+democrat|boston\s+herald|scranton\s+times-tribune|how\s+i\s+trade|my\s+trading\s+strategy)\b|我如何围绕.*交易|交易教程|实盘教学/i;

const LOCAL_SYNDICATION_PUBLISHER_PATTERN =
  /\b(?:wetm|whdh|news4jax|the\s+herald\s+journal|the\s+press\s+democrat|boston\s+herald|scranton\s+times-tribune|facebook|tradingview|w[a-z]{3}(?:-tv|\s+tv|\s+news)?|k[a-z]{3}(?:-tv|\s+tv|\s+news)?|times-tribune|herald\s+journal|press\s+democrat|daily\s+herald|star-telegram|patch\.com|local\s+\d+)\b/i;

export const VIP_REPUTABLE_PUBLISHERS = new Set<string>([
  'reuters',
  'bloomberg',
  'bloomberg.com',
  'bloomberg news',
  'financial times',
  'ft',
  'the wall street journal',
  'wall street journal',
  'wsj',
  'cnbc',
  'associated press',
  'ap news',
  'ap',
  'bbc',
  'bbc news',
  'nikkei',
  'nikkei asia',
  'marketwatch',
  "barron's",
  'barrons',
  'the economist',
  'economist',
  'yahoo finance',
  'federal reserve',
  'board of governors of the federal reserve system',
  'the white house',
  'white house',
  'sec',
  'u.s. securities and exchange commission',
  'u.s. department of the treasury',
  'caixin',
  'caixin global',
  '财新',
  'south china morning post',
  'scmp',
  'wallstreetcn',
  '华尔街见闻',
  'seeking alpha',
  'politico',
  'axios',
  'the new york times',
  'new york times',
  'the washington post',
  'washington post',
  'cnn',
  'cnn business',
  'npr',
  'cbs news',
  'nbc news',
  'abc news',
  'fox business',
  'forbes',
  'fortune',
  'business insider',
  'the guardian',
  'al jazeera',
  'kyodo news',
  'nhk',
  'the straits times',
  'channel newsasia',
  'cna',
  'euronews',
  'dw',
  'deutsche welle',
  'france 24',
  'coindesk',
  'the block',
  'cointelegraph',
]);

export const VIP_REPUTABLE_DOMAINS = new Set<string>([
  'reuters.com',
  'bloomberg.com',
  'ft.com',
  'wsj.com',
  'cnbc.com',
  'apnews.com',
  'bbc.com',
  'bbc.co.uk',
  'nikkei.com',
  'asia.nikkei.com',
  'marketwatch.com',
  'barrons.com',
  'economist.com',
  'finance.yahoo.com',
  'federalreserve.gov',
  'whitehouse.gov',
  'sec.gov',
  'treasury.gov',
  'caixinglobal.com',
  'caixin.com',
  'scmp.com',
  'wallstreetcn.com',
  'seekingalpha.com',
  'politico.com',
  'axios.com',
  'nytimes.com',
  'washingtonpost.com',
  'cnn.com',
  'npr.org',
  'cbsnews.com',
  'nbcnews.com',
  'abcnews.go.com',
  'foxbusiness.com',
  'forbes.com',
  'fortune.com',
  'businessinsider.com',
  'theguardian.com',
  'aljazeera.com',
  'coindesk.com',
  'theblock.co',
  'cointelegraph.com',
]);

function normalizeDomain(urlOrDomain?: string): string | undefined {
  if (!urlOrDomain) return undefined;
  try {
    const host = urlOrDomain.includes('://')
      ? new URL(urlOrDomain).hostname
      : urlOrDomain.trim();
    return host.toLowerCase().replace(/^www\./, '');
  } catch {
    return undefined;
  }
}

function isAllowedDomain(domain?: string): boolean {
  if (!domain) return false;
  if (VIP_REPUTABLE_DOMAINS.has(domain)) return true;
  for (const allowed of VIP_REPUTABLE_DOMAINS) {
    if (domain.endsWith(`.${allowed}`)) return true;
  }
  return false;
}

export function stripPublisherSuffix(rawTitle: string): { cleanTitle: string; publisher?: string } {
  const trimmed = stripHtml(rawTitle);
  const match = trimmed.match(/^(.*?)\s+[-–—|]\s+([^–—|]{2,60})$/);
  if (!match) return { cleanTitle: trimmed };
  const candidateTitle = match[1].trim();
  const candidatePublisher = match[2].trim();
  // Only strip if the left side looks like a real headline (>= 12 chars)
  if (candidateTitle.length < 12) return { cleanTitle: trimmed };
  return { cleanTitle: candidateTitle, publisher: candidatePublisher };
}

export function isReputableVipSource(post: {
  title: string;
  content?: string;
  url?: string;
  publisherName?: string;
  publisherDomain?: string;
  isGoogleNews?: boolean;
}): boolean {
  const combined = `${post.title} ${post.content || ''}`;
  if (VIP_SPAM_OR_EDITORIAL_PATTERN.test(combined)) return false;

  const { publisher: suffixPublisher } = stripPublisherSuffix(post.title);
  const publisherName = (post.publisherName || suffixPublisher || '').trim();
  const normalizedPublisher = publisherName.toLowerCase().replace(/\s+/g, ' ');

  if (normalizedPublisher && LOCAL_SYNDICATION_PUBLISHER_PATTERN.test(normalizedPublisher)) {
    return false;
  }

  const urlDomain = normalizeDomain(post.url);
  const sourceDomain = normalizeDomain(post.publisherDomain);

  // Explicit blocked social/retail-tutorial domains
  const blockedDomains = ['facebook.com', 'm.facebook.com', 'tradingview.com', 'reddit.com', 'tiktok.com', 'youtube.com', 'instagram.com'];
  if ((urlDomain && blockedDomains.some(d => urlDomain === d || urlDomain.endsWith(`.${d}`))) ||
      (sourceDomain && blockedDomains.some(d => sourceDomain === d || sourceDomain.endsWith(`.${d}`)))) {
    return false;
  }

  const isGoogleNewsLink = urlDomain === 'news.google.com';
  const hasPublisherSignal = Boolean(normalizedPublisher || sourceDomain || isGoogleNewsLink);

  // Enforce strict reputable publisher/domain allowlist for Google News results or whenever a publisher is present.
  if (post.isGoogleNews && hasPublisherSignal) {
    if (normalizedPublisher && VIP_REPUTABLE_PUBLISHERS.has(normalizedPublisher)) return true;
    if (isAllowedDomain(sourceDomain)) return true;
    if (!isGoogleNewsLink && isAllowedDomain(urlDomain)) return true;
    return false;
  }

  if (normalizedPublisher) {
    if (VIP_REPUTABLE_PUBLISHERS.has(normalizedPublisher)) return true;
    if (isAllowedDomain(sourceDomain) || isAllowedDomain(urlDomain)) return true;
    return false;
  }

  return true;
}

function normalizeVipDedupeTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/['"`“”‘’]/g, '')
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ')
    .trim();
}

const COMPANY_CATALYST_PATTERN = /\b(earnings?|revenues?|profits?|loss(?:es)?|eps|guidance|deliver(?:y|ies)|sales|recall(?:s|ed)?|sec\b|doj\b|nhtsa|lawsuit|sued|probe|investigation|antitrust|tariff|sanction|export|ban|price\s+(?:cut|hike)|production|factory|gigafactory|layoffs?|stock|shares?|market\s+cap|billion|million|surge[sd]?|plunge[sd]?|tumble[sd]?|rally|buyback|ipo|acquisition|merger|deal|contract|approv(?:al|ed)|margin|ceo\s+resign)\b|财报|营收|利润|盈利|亏损|指引|交付|销量|召回|监管|调查|起诉|反垄断|关税|制裁|出口|禁令|降价|涨价|停产|产能|工厂|裁员|股价|市值|大涨|大跌|暴涨|暴跌|回购|上市|收购|并购|订单|合同|获批|毛利率/i;

const MARKET_MOVING_RULES: KeywordRule[] = [
  {
    label: 'tariff',
    pattern: /\b(tariffs?|trade\s+war|import\s+dut(?:y|ies)|reciprocal\s+tariffs?|customs\s+dut(?:y|ies))\b|关税|贸易战|加征关税|对等关税/i,
    symbols: ['SPY.US', '3033.HK', 'GC=F'],
  },
  {
    label: 'fed',
    pattern: /\b(fomc|federal\s+reserve|the\s+fed|fed\s+(?:chair|rate|rates|cut|cuts|hike|hikes|policy|meeting|minutes|officials?|pivot|pause|decision)|rate\s+cuts?|rate\s+hikes?|interest\s+rates?|jerome\s+powell|powell|kevin\s+warsh|warsh|monetary\s+policy|quantitative\s+(?:tightening|easing)|basis\s+points)\b|美联储|降息|加息|利率|鲍威尔|沃什|货币政策|基点/i,
    symbols: ['SPY.US', 'GC=F'],
  },
  {
    label: 'china',
    pattern: /\b(china|chinese|beijing|us-china|sino-us|sanctions?|export\s+controls?|entity\s+list|hang\s+seng)\b|中国|中美|制裁|出口管制|实体清单|恒生|港股/i,
    symbols: ['3033.HK', 'SPY.US'],
  },
  {
    label: 'oil',
    pattern: /\b(crude\s+oil|oil\s+prices?|oil\s+supply|oil\s+sanctions?|oil|crude|brent|wti|opec\+?|hormuz|natural\s+gas)\b|原油|油价|欧佩克|石油|霍尔木兹/i,
    exclude: /\b(olive\s+oil|cooking\s+oil|essential\s+oil|motor\s+oil|baby\s+oil)\b/i,
    symbols: ['GC=F', 'SPY.US'],
  },
  {
    label: 'gold',
    pattern: /\b(gold|bullion|precious\s+metals?|safe[- ]haven)\b|黄金|金价|避险/i,
    exclude: /\b(gold\s+medal|golden\s+retriever|goldfish|gold\s+star)\b/i,
    symbols: ['GC=F'],
  },
  {
    label: 'chip_ai',
    pattern: /\b(chips?|semiconductors?|chipmakers?|nvidia|nvda|gpus?|tsmc|artificial\s+intelligence|\bai\s+(?:chips?|models?|datacenter|export|ban|stocks?))\b|芯片|半导体|英伟达|人工智能|算力/i,
    exclude: /\b(potato\s+chips?|chocolate\s+chips?|fish\s+and\s+chips|chip\s+shot)\b/i,
    symbols: ['NVDA.US', 'SPY.US'],
  },
  {
    label: 'tesla',
    pattern: /\b(tesla|tsla|robotaxi|cybertruck|fsd|autonomous\s+driving)\b|特斯拉|自动驾驶/i,
    symbols: ['TSLA.US'],
  },
  {
    label: 'apple',
    pattern: /\b(apple|aapl|iphone)\b|苹果公司/i,
    exclude: /\b(apple\s+pie|apple\s+cider|apple\s+tree)\b/i,
    symbols: ['AAPL.US'],
  },
  {
    label: 'crypto',
    pattern: /\b(crypto(?:currency|currencies)?|bitcoin|btc|ethereum|eth|dogecoin|doge|stablecoins?|strategic\s+(?:bitcoin|crypto)\s+reserve|digital\s+assets?)\b|加密货币|比特币|以太坊|狗狗币|稳定币|数字资产/i,
    symbols: ['BTC-USD'],
  },
  {
    label: 'macro_fiscal',
    pattern: /\b(inflation|cpi|ppi|pce|recession|treasur(?:y|ies)|bond\s+yields?|yields?|national\s+debt|debt\s+ceiling|tax\s+(?:cut|cuts|hike|hikes|bill|plan|policy|rate|rates)|fiscal|stimulus|gdp|payrolls?|unemployment|stock\s+market|wall\s+street|s&p\s*500|nasdaq|dow\s+jones|dollar\s+index)\b|通胀|衰退|美债|国债|收益率|债务|债务上限|减税|加税|财政|刺激|非农|失业率|股市|华尔街|标普|纳斯达克|美元/i,
    symbols: ['SPY.US', 'GC=F'],
  },
];

export function isMarketMovingVipPost(text: string): VipMarketMatchResult {
  const normalized = (text || '').trim();
  if (!normalized || VIP_NOISE_PATTERN.test(normalized)) {
    return { match: false, symbols: [], matchedKeywords: [] };
  }

  const matchedKeywords: string[] = [];
  const symbols = new Set<string>();
  const deferredCompanyMatches: Array<{ keyword: string; symbols: string[] }> = [];
  const hasCompanyCatalyst = COMPANY_CATALYST_PATTERN.test(normalized);

  for (const rule of MARKET_MOVING_RULES) {
    if (rule.exclude && rule.exclude.test(normalized)) continue;
    const hit = normalized.match(rule.pattern);
    if (!hit) continue;
    if ((rule.label === 'tesla' || rule.label === 'apple') && !hasCompanyCatalyst) {
      deferredCompanyMatches.push({ keyword: hit[0], symbols: rule.symbols });
      continue;
    }
    matchedKeywords.push(hit[0]);
    for (const symbol of rule.symbols) {
      symbols.add(symbol);
    }
  }

  // If another market-moving rule matched (e.g. chip_ai, tariff), include mentioned company tickers too.
  if (matchedKeywords.length > 0 && deferredCompanyMatches.length > 0) {
    for (const deferred of deferredCompanyMatches) {
      matchedKeywords.push(deferred.keyword);
      for (const symbol of deferred.symbols) {
        symbols.add(symbol);
      }
    }
  }

  return {
    match: matchedKeywords.length > 0,
    symbols: [...symbols],
    matchedKeywords,
  };
}

function stripHtml(text: string): string {
  return text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

function formatVipTitle(accountName: string, rawTitle: string): string {
  const clean = stripHtml(rawTitle);
  const prefix = `[VIP·${accountName}] `;
  if (clean.startsWith(prefix)) return clean;
  if (/^\[VIP[·•][^\]]+\]\s*/.test(clean)) return clean;
  return `${prefix}${clean}`;
}

interface XRecentSearchResponse {
  data?: Array<{
    id: string;
    text: string;
    created_at?: string;
  }>;
}

interface VipFeedCacheEntry {
  items: RawVipPost[];
  fetchedAt: number;
  backoffUntil: number;
  consecutiveRateLimits: number;
}

class VipRateLimitError extends Error {
  constructor(
    readonly status: number,
    readonly retryAfterMs?: number,
  ) {
    super(`HTTP ${status}`);
  }
}

const vipFeedCache = new Map<string, VipFeedCacheEntry>();
const vipFeedInFlight = new Map<string, Promise<RawVipPost[]>>();
let googleNewsSharedBackoffUntil = 0;
let googleNewsConsecutiveRateLimits = 0;

export function resetVipSocialCacheForTests(): void {
  vipFeedCache.clear();
  vipFeedInFlight.clear();
  googleNewsSharedBackoffUntil = 0;
  googleNewsConsecutiveRateLimits = 0;
}

function parseRetryAfterMs(headerValue: string | null | undefined): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) && seconds > 0
      ? Math.min(VIP_RATE_LIMIT_MAX_BACKOFF_MS, Math.max(10_000, seconds * 1000))
      : undefined;
  }
  const targetMs = Date.parse(trimmed);
  if (Number.isFinite(targetMs)) {
    const delta = targetMs - Date.now();
    if (delta > 0) {
      return Math.min(VIP_RATE_LIMIT_MAX_BACKOFF_MS, Math.max(10_000, delta));
    }
  }
  return undefined;
}

async function fetchCachedVipSource(
  cacheKey: string,
  logPrefix: string,
  isGoogleNews: boolean,
  fetcher: () => Promise<RawVipPost[]>,
): Promise<RawVipPost[]> {
  const now = Date.now();
  const cached = vipFeedCache.get(cacheKey);
  const sharedBackoffUntil = isGoogleNews ? googleNewsSharedBackoffUntil : 0;
  const effectiveBackoffUntil = Math.max(cached?.backoffUntil ?? 0, sharedBackoffUntil);

  if (effectiveBackoffUntil > now) {
    return cached?.items ?? [];
  }

  if (cached && cached.fetchedAt > 0 && now - cached.fetchedAt < VIP_FEED_CACHE_TTL_MS) {
    return cached.items;
  }

  const pending = vipFeedInFlight.get(cacheKey);
  if (pending) return pending;

  const task = (async () => {
    try {
      const items = await fetcher();
      vipFeedCache.set(cacheKey, {
        items,
        fetchedAt: Date.now(),
        backoffUntil: 0,
        consecutiveRateLimits: 0,
      });
      if (isGoogleNews) {
        googleNewsSharedBackoffUntil = 0;
        googleNewsConsecutiveRateLimits = 0;
      }
      return items;
    } catch (error: unknown) {
      const prev = vipFeedCache.get(cacheKey);
      if (error instanceof VipRateLimitError) {
        const nextStreak = (prev?.consecutiveRateLimits ?? 0) + 1;
        const expBackoff = Math.min(
          VIP_RATE_LIMIT_MAX_BACKOFF_MS,
          VIP_RATE_LIMIT_BASE_BACKOFF_MS * Math.pow(2, nextStreak - 1),
        );
        const backoffMs = Math.max(error.retryAfterMs ?? 0, expBackoff);
        const completedAt = Date.now();
        vipFeedCache.set(cacheKey, {
          items: prev?.items ?? [],
          fetchedAt: prev?.fetchedAt ?? 0,
          backoffUntil: completedAt + backoffMs,
          consecutiveRateLimits: nextStreak,
        });
        if (isGoogleNews) {
          googleNewsConsecutiveRateLimits += 1;
          const sharedExpBackoff = Math.min(
            VIP_RATE_LIMIT_MAX_BACKOFF_MS,
            GOOGLE_NEWS_SHARED_BACKOFF_BASE_MS * Math.pow(2, googleNewsConsecutiveRateLimits - 1),
          );
          const sharedMs = Math.max(error.retryAfterMs ?? 0, sharedExpBackoff);
          googleNewsSharedBackoffUntil = Math.max(googleNewsSharedBackoffUntil, completedAt + sharedMs);
        }
        logger.warn(`${logPrefix}: ${error.message}, cooling down ${Math.round(backoffMs / 1000)}s`);
      } else {
        const msg = error instanceof Error ? error.message : String(error);
        vipFeedCache.set(cacheKey, {
          items: prev?.items ?? [],
          fetchedAt: prev?.fetchedAt ?? 0,
          backoffUntil: Date.now() + VIP_ERROR_BACKOFF_MS,
          consecutiveRateLimits: prev?.consecutiveRateLimits ?? 0,
        });
        logger.warn(`${logPrefix}: ${msg}`);
      }
      return prev?.items ?? [];
    } finally {
      vipFeedInFlight.delete(cacheKey);
    }
  })();

  vipFeedInFlight.set(cacheKey, task);
  return task;
}

async function fetchFromXApi(account: VipAccount, bearerToken: string): Promise<RawVipPost[]> {
  const query = `from:${account.handle} -is:retweet`;
  const url = `https://api.twitter.com/2/tweets/search/recent?query=${encodeURIComponent(query)}&max_results=10&tweet.fields=created_at`;
  return fetchCachedVipSource(`x:${account.handle}`, `VIP X API fetch failed for @${account.handle}`, false, async () => {
    const res = await proxyAwareFetch(url, {
      headers: {
        Authorization: `Bearer ${bearerToken}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) {
      if (res.status === 429 || res.status === 403) {
        throw new VipRateLimitError(res.status, parseRetryAfterMs(res.headers?.get?.('retry-after')));
      }
      throw new Error(`HTTP ${res.status}`);
    }
    const data = await res.json() as XRecentSearchResponse;
    const tweets = Array.isArray(data?.data) ? data.data : [];
    return tweets
      .filter(tweet => Boolean(tweet?.id && tweet?.text))
      .map(tweet => {
        const tweetUrl = `https://x.com/${account.handle}/status/${tweet.id}`;
        const publishedAt = tweet.created_at ? new Date(tweet.created_at) : new Date();
        return {
          externalId: `x:${tweet.id}`,
          title: tweet.text.replace(/\s+/g, ' ').trim().slice(0, 220),
          content: tweet.text.trim(),
          url: tweetUrl,
          publishedAt: Number.isNaN(publishedAt.getTime()) ? new Date() : publishedAt,
        };
      });
  });
}

function extractRssSourceMetadata(xml: string): Map<string, { publisherName?: string; publisherDomain?: string }> {
  const map = new Map<string, { publisherName?: string; publisherDomain?: string }>();
  const itemPattern = /<item\b[^>]*>([\s\S]*?)<\/item\s*>/gi;
  for (const match of xml.matchAll(itemPattern)) {
    const block = match[1];
    const linkMatch = block.match(/<link\b[^>]*>([\s\S]*?)<\/link\s*>/i);
    const link = linkMatch ? linkMatch[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').trim() : '';
    if (!link) continue;

    const sourceMatch = block.match(/<source\b([^>]*)>([\s\S]*?)<\/source\s*>/i);
    if (!sourceMatch) continue;
    const attrs = sourceMatch[1] || '';
    const urlAttr = attrs.match(/\burl\s*=\s*["']([^"']+)["']/i)?.[1];
    const publisherName = sourceMatch[2].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').trim();
    map.set(link, {
      publisherName: publisherName || undefined,
      publisherDomain: normalizeDomain(urlAttr),
    });
  }
  return map;
}

async function fetchRssFeed(url: string, label: string, limit = 10): Promise<RawVipPost[]> {
  const isGoogleNews = label.startsWith('google_news:');
  return fetchCachedVipSource(`rss:${label}:${url}`, `VIP RSS fetch failed (${label})`, isGoogleNews, async () => {
    const res = await proxyAwareFetch(url, {
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'application/rss+xml, application/xml, text/xml, */*',
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) {
      if (res.status === 429 || res.status === 403) {
        throw new VipRateLimitError(res.status, parseRetryAfterMs(res.headers?.get?.('retry-after')));
      }
      throw new Error(`HTTP ${res.status}`);
    }
    const xml = await res.text();
    const sourceMeta = extractRssSourceMetadata(xml);
    return parseRSSItems(xml, limit).map(item => {
      const meta = sourceMeta.get(item.link);
      const canonicalUrl = canonicalizeNewsUrl(item.link) || item.link;
      return {
        externalId: canonicalUrl,
        title: item.title,
        content: stripHtml(item.description || '') || undefined,
        url: canonicalUrl,
        publishedAt: item.publishedAt,
        publisherName: meta?.publisherName,
        publisherDomain: meta?.publisherDomain,
        isGoogleNews,
      };
    });
  });
}

async function fetchAccountPosts(account: VipAccount): Promise<Array<{ account: VipAccount; post: RawVipPost }>> {
  const tasks: Array<Promise<RawVipPost[]>> = [];

  const xBearerToken = process.env.X_BEARER_TOKEN?.trim();
  if (xBearerToken && account.platforms.includes('x')) {
    tasks.push(fetchFromXApi(account, xBearerToken));
  }

  const rsshubBase = process.env.RSSHUB_BASE_URL?.trim().replace(/\/+$/, '');
  if (rsshubBase) {
    if (account.platforms.includes('x')) {
      tasks.push(fetchRssFeed(`${rsshubBase}/twitter/user/${encodeURIComponent(account.handle)}`, `rsshub:x:${account.handle}`));
    }
    if (account.platforms.includes('truthsocial')) {
      tasks.push(fetchRssFeed(`${rsshubBase}/truthsocial/user/${encodeURIComponent(account.handle)}`, `rsshub:truthsocial:${account.handle}`));
    }
  }

  // Free public Google News targeted breaking RSS fallback (zero paid API keys required).
  const googleUrl = `https://news.google.com/rss/search?q=${encodeURIComponent(account.googleNewsQuery)}&hl=en-US&gl=US&ceid=US:en`;
  tasks.push(fetchRssFeed(googleUrl, `google_news:${account.handle}`, 10));

  const settled = await Promise.allSettled(tasks);
  const collected: Array<{ account: VipAccount; post: RawVipPost }> = [];
  for (const result of settled) {
    if (result.status !== 'fulfilled') continue;
    for (const post of result.value) {
      collected.push({ account, post });
    }
  }
  return collected;
}

export async function fetchVipSocialNews(accounts?: VipAccount[]): Promise<Partial<NewsItem>[]> {
  const targets = accounts ?? getVipAccounts();
  if (!targets.length) return [];

  // Stagger VIP account fetches with bounded concurrency so Google News RSS does not get burst-429'd.
  const batches: Array<Array<{ account: VipAccount; post: RawVipPost }>> = new Array(targets.length);
  let cursor = 0;
  const workerCount = Math.min(VIP_ACCOUNT_FETCH_CONCURRENCY, targets.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < targets.length) {
        const idx = cursor++;
        try {
          batches[idx] = await fetchAccountPosts(targets[idx]);
        } catch {
          batches[idx] = [];
        }
      }
    }),
  );

  const seen = new Set<string>();
  const items: Partial<NewsItem>[] = [];

  for (const batch of batches) {
    if (!batch?.length) continue;
    for (const { account, post } of batch) {
      if (!isReputableVipSource(post)) continue;

      const { cleanTitle } = stripPublisherSuffix(post.title);
      const checkText = [cleanTitle, post.content].filter(Boolean).join('\n');
      const verdict = isMarketMovingVipPost(checkText);
      if (!verdict.match) continue;

      const title = formatVipTitle(account.name, cleanTitle);
      const normalizedCleanTitle = normalizeVipDedupeTitle(cleanTitle);
      const dedupeKeys = [
        post.externalId?.trim(),
        post.url?.trim(),
        title.toLowerCase(),
        normalizedCleanTitle ? `clean:${account.handle}:${normalizedCleanTitle}` : '',
        normalizedCleanTitle ? `headline:${normalizedCleanTitle}` : '',
      ].filter((key): key is string => Boolean(key));

      if (dedupeKeys.some(key => seen.has(key))) continue;
      for (const key of dedupeKeys) seen.add(key);

      items.push({
        source: 'vip_social',
        externalId: post.externalId || post.url,
        title,
        content: post.content,
        url: post.url,
        market: 'macro',
        symbols: verdict.symbols,
        triggerType: 'news',
        aiProcessed: false,
        publishedAt: post.publishedAt,
      });
    }
  }

  items.sort((a, b) => {
    const tb = b.publishedAt ? new Date(b.publishedAt).getTime() : -Infinity;
    const ta = a.publishedAt ? new Date(a.publishedAt).getTime() : -Infinity;
    return tb - ta;
  });

  logger.info(`Fetched ${items.length} market-moving VIP social items across ${targets.length} accounts`);
  return items;
}
