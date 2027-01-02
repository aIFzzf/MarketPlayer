import { config } from '../../../config';
import { NewsItem } from '../../../models/signal';
import { proxyAwareFetch } from '../../../utils/http';
import { logger } from '../../../utils/logger';
import { extractBracketedLeadHeadline } from '../event';
import { parseRetryAfterMs, SourceCooldownStore } from '../utils/cooldown';
import {
  canonicalizeNewsUrl,
  parseRSSItems,
  sanitizeRssContent,
  stripHtmlToText,
} from '../utils/rss';
import { extractMentionedMonitoredSymbols } from '../utils/symbol-attribution';
import { NewsResult } from './base';

const YAHOO_HK_RSS_COOLDOWN_KEY = 'yahoo_hk_rss';
const WSCN_HK_FALLBACK_COOLDOWN_KEY = 'wscn_hk_fallback';

const DEFAULT_PRIMARY_CACHE_TTL_MS = 4 * 60 * 1000;
const DEFAULT_PRIMARY_TIMEOUT_MS = 10_000;
const DEFAULT_YAHOO_COOLDOWN_BASE_MS = 15 * 60 * 1000;
const DEFAULT_YAHOO_COOLDOWN_MAX_MS = 2 * 60 * 60 * 1000;
const DEFAULT_YAHOO_PROBE_TIMEOUT_MS = 6_000;
const DEFAULT_FALLBACK_CACHE_TTL_MS = 3 * 60 * 1000;
const DEFAULT_FALLBACK_TIMEOUT_MS = 10_000;
const DEFAULT_FALLBACK_ERROR_BASE_MS = 3 * 60 * 1000;
const DEFAULT_FALLBACK_ERROR_MAX_MS = 15 * 60 * 1000;
const DEFAULT_FALLBACK_RATE_LIMIT_BASE_MS = 5 * 60 * 1000;
const DEFAULT_FALLBACK_RATE_LIMIT_MAX_MS = 30 * 60 * 1000;
const MAX_ITEMS = 30;

export const WSCN_HK_LIVE_URL =
  'https://api-one-wscn.awtmt.com/apiv1/content/lives?channel=hk-stock-channel&limit=25';

const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const WIRE_PREFIX_RE = /^(?:【(?:快讯|突发|独家|重磅|财联社|华尔街见闻|金十)】\s*)+/u;

const HK_SYMBOL_ALIAS_PATTERNS: Record<string, RegExp[]> = {
  '0005': [/汇丰|匯豐/, /\bhsbc\b/i],
  '0388': [/港交所|香港交易所/, /\bhkex\b/i],
  '0700': [/腾讯|騰訊/, /\btencent\b/i],
  '0941': [/中国移动|中國移動|中移动|中移動/, /\bchina\s+mobile\b/i],
  '0992': [/联想集团|聯想集團/, /\blenovo\b/i],
  '1211': [/比亚迪|比亞迪/, /\bbyd\b/i],
  '1299': [/友邦保险|友邦保險|友邦人寿|友邦人壽/, /\baia\b/i],
  '1810': [/小米集团|小米集團|小米汽车|小米汽車|小米手机|小米手機|小米SU7|小米YU7/i, /\bxiaomi\b/i],
  '2015': [/理想汽车|理想汽車/, /\bli\s+auto\b/i],
  '2318': [/中国平安|中國平安|平安保险|平安保險/, /\bping\s+an\b/i],
  '3690': [/美团|美團/, /\bmeituan\b/i],
  '9618': [/京东|京東/, /\bjd\.com\b/i],
  '9866': [/蔚来|蔚來/, /\bnio\b/i],
  '9868': [/小鹏|小鵬/, /\bxpeng\b/i],
  '9888': [/百度/, /\bbaidu\b/i],
  // Exclude 阿里健康 (0241.HK) and 阿里影业 (1060.HK), which are separate HK-listed issuers.
  '9988': [/阿里巴巴|阿里集团|阿里集團|阿里云|阿里雲/, /\balibaba\b/i],
  '9999': [/网易|網易/, /\bnetease\b/i],
};

interface WallstreetCNLiveItem {
  id?: string | number | null;
  title?: string;
  content_text?: string;
  uri?: string;
  display_time?: number;
}

interface WallstreetCNLiveResponse {
  code?: number;
  message?: string;
  data?: {
    items?: WallstreetCNLiveItem[];
  };
}

interface YahooProbeOutcome {
  ok: boolean;
  status?: number;
  retryAfterHeader?: string | null;
}

class UpstreamHttpError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly retryAfterHeader?: string | null,
  ) {
    super(message);
    this.name = 'UpstreamHttpError';
  }
}

export interface HKStockResilientOptions {
  fetchPrimary?: (monitoredSymbols: string[]) => Promise<Partial<NewsItem>[]>;
  probeYahoo?: (symbol: string) => Promise<boolean>;
  fetchFallbackRaw?: () => Promise<Partial<NewsItem>[]>;
  getMonitoredSymbols?: () => string[];
  nowFn?: () => number;
  primaryCacheTtlMs?: number;
  yahooCooldownBaseMs?: number;
  yahooCooldownMaxMs?: number;
  fallbackCacheTtlMs?: number;
}

function isUntitledCaptionStub(rawTitle: string, content: string): boolean {
  if (rawTitle) return false;
  return (
    !/[:：]/.test(content) &&
    !/\d/.test(content) &&
    !/[。；;!?！？]/.test(content) &&
    content.length < 24
  );
}

function normalizeEntryId(id: unknown): string | null {
  if (typeof id === 'number') {
    return Number.isFinite(id) ? String(id) : null;
  }
  if (typeof id === 'string') {
    const trimmed = id.trim();
    return trimmed ? trimmed : null;
  }
  return null;
}

function pickStrongestRetryAfter(
  current: string | null | undefined,
  candidate: string | null | undefined,
  now: number,
): string | null {
  if (!candidate) return current ?? null;
  if (!current) return candidate;
  const currentMs = parseRetryAfterMs(current, now) ?? 0;
  const candidateMs = parseRetryAfterMs(candidate, now) ?? 0;
  return candidateMs > currentMs ? candidate : current;
}

/**
 * Attribute monitored HK tickers mentioned explicitly (by code or company alias)
 * without tagging unrelated market articles with every configured symbol.
 */
export function extractMentionedHKSymbols(
  text: string,
  monitoredSymbols: string[],
): string[] {
  if (!text.trim() || monitoredSymbols.length === 0) return [];

  const matched: string[] = [];
  const seen = new Set<string>();

  for (const rawSymbol of monitoredSymbols) {
    const cleaned = rawSymbol.trim().replace(/\.HK$/i, '');
    if (!cleaned || !/^\d{1,5}$/.test(cleaned)) continue;
    const numeric = String(Number.parseInt(cleaned, 10));
    const padded4 = numeric.padStart(4, '0');
    const padded5 = numeric.padStart(5, '0');
    const outputCode = cleaned;
    if (seen.has(outputCode)) continue;

    // Explicit .HK suffix allows unpadded numeric codes (e.g. 700.HK, 388.HK, 5.HK);
    // non-dot HK / 港股 suffixes require 4-5 digit zero-padded codes and exclude HKD/HK$/HKEX.
    const suffixVariants = [...new Set([numeric, cleaned, padded4, padded5])];
    const paddedVariants = [...new Set([padded4, padded5])];
    const dotHkRegex = new RegExp(
      `(?:^|[^\\d.])(?:${suffixVariants.join('|')})\\.HK\\b`,
      'i',
    );
    const paddedSuffixRegex = new RegExp(
      `(?:^|[^\\d.])(?:${paddedVariants.join('|')})(?:\\s*HK\\b(?![$＄])|\\s*港股)`,
      'i',
    );
    const parenthesizedExplicitHkRegex = new RegExp(
      `[(（](?:${suffixVariants.join('|')})\\.HK[)）]`,
      'i',
    );
    // Bare parenthesized codes require 3+ digits so short numbers like (5) never false-match 0005.HK.
    const bareParenVariants = [...new Set([padded4, padded5, ...(cleaned.length >= 3 ? [cleaned] : []), ...(numeric.length >= 3 ? [numeric] : [])])];
    const parenthesizedBareRegex = new RegExp(
      `[(（](?:${bareParenVariants.join('|')})[)）]`,
      'i',
    );

    const aliasPatterns = HK_SYMBOL_ALIAS_PATTERNS[padded4] ?? [];
    const hit =
      dotHkRegex.test(text) ||
      paddedSuffixRegex.test(text) ||
      parenthesizedExplicitHkRegex.test(text) ||
      parenthesizedBareRegex.test(text) ||
      aliasPatterns.some(pattern => pattern.test(text));

    if (hit) {
      seen.add(outputCode);
      matched.push(outputCode);
    }
  }

  return matched;
}

/**
 * Parse WallStreetCN `hk-stock-channel` live feed payload into normalized HK NewsItems.
 */
export function parseWallstreetCNHKItems(
  payload: unknown,
  monitoredSymbols: string[],
  now = Date.now(),
): Partial<NewsItem>[] {
  if (!payload || typeof payload !== 'object') {
    throw new Error('Unexpected WallStreetCN HK payload');
  }
  const data = payload as WallstreetCNLiveResponse;
  if (data.code !== undefined && data.code !== 20000) {
    throw new Error(`WallStreetCN HK API error code=${String(data.code)} (${data.message ?? 'unknown'})`);
  }
  const list = data.data?.items;
  if (!Array.isArray(list)) {
    throw new Error('Unexpected WallStreetCN HK response structure');
  }

  const results: Partial<NewsItem>[] = [];
  const seen = new Set<string>();

  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const rawTitle = typeof entry.title === 'string' ? stripHtmlToText(entry.title) : '';
    const rawContent = typeof entry.content_text === 'string' ? stripHtmlToText(entry.content_text) : '';
    const strippedTitle = rawTitle ? rawTitle.replace(WIRE_PREFIX_RE, '').trim() : '';
    const strippedContent = rawContent ? rawContent.replace(WIRE_PREFIX_RE, '').trim() : '';
    const bracketedFromTitle = rawTitle ? extractBracketedLeadHeadline(rawTitle) : null;
    const bracketedFromContent = !strippedTitle && rawContent ? extractBracketedLeadHeadline(rawContent) : null;

    if (isUntitledCaptionStub(strippedTitle, strippedContent)) continue;

    const title = (
      bracketedFromTitle ||
      strippedTitle ||
      bracketedFromContent ||
      strippedContent.slice(0, 140)
    ).trim();
    if (!title) continue;

    const normalizedId = normalizeEntryId(entry.id);
    const rawUrl =
      typeof entry.uri === 'string' && entry.uri.trim()
        ? entry.uri.trim()
        : normalizedId
          ? `https://wallstreetcn.com/live/global/${normalizedId}`
          : '';
    const url = rawUrl ? (canonicalizeNewsUrl(rawUrl) || rawUrl) : undefined;
    const externalId = normalizedId ? `wscn:${normalizedId}` : (url || title);

    const dedupKeys = [
      externalId ? `id:${externalId}` : '',
      url ? `url:${url}` : '',
      `title:${title.toLowerCase()}`,
    ].filter(Boolean);
    if (dedupKeys.some(key => seen.has(key))) continue;
    dedupKeys.forEach(key => seen.add(key));

    const publishedAt =
      typeof entry.display_time === 'number' && Number.isFinite(entry.display_time) && entry.display_time > 0
        ? new Date(entry.display_time * 1000)
        : new Date(now);
    const content = rawContent && rawContent !== title ? rawContent : undefined;
    const symbols = extractMentionedHKSymbols(`${title} ${rawContent}`, monitoredSymbols);

    results.push({
      source: 'wallstreetcn',
      externalId,
      title,
      content,
      url,
      market: 'hk',
      symbols,
      triggerType: 'news',
      aiProcessed: false,
      publishedAt,
    });
  }

  results.sort((a, b) => {
    const ta = a.publishedAt ? new Date(a.publishedAt).getTime() : 0;
    const tb = b.publishedAt ? new Date(b.publishedAt).getTime() : 0;
    return tb - ta;
  });

  return results.slice(0, MAX_ITEMS);
}

/**
 * Adapter-owned Yahoo Finance HK RSS primary fetcher.
 * Decoupled from `hkFeedCache`'s indefinite stale-on-error cache so outages after a
 * prior success immediately trip the host-level circuit breaker and fall back to
 * WallStreetCN HK live instead of masking failures with stale items or spamming
 * 8x per-symbol warnings every 15 minutes.
 */
async function defaultFetchYahooHKPrimary(
  monitoredSymbols: string[],
  now: number,
): Promise<Partial<NewsItem>[]> {
  interface SymbolFetchOutcome {
    items: Partial<NewsItem>[];
    status?: number;
    retryAfterHeader?: string | null;
    errorMessage?: string;
  }

  const outcomes = await Promise.all(
    monitoredSymbols.map(async (symbol): Promise<SymbolFetchOutcome> => {
      const ticker = symbol.includes('.') ? symbol : `${symbol}.HK`;
      const url = `https://feeds.finance.yahoo.com/rss/2.0/headline?s=${encodeURIComponent(ticker)}&region=HK&lang=zh-Hant-HK`;
      try {
        const res = await proxyAwareFetch(url, {
          headers: { 'User-Agent': 'Mozilla/5.0' },
          signal: AbortSignal.timeout(DEFAULT_PRIMARY_TIMEOUT_MS),
        });
        if (!res.ok) {
          const retryAfterHeader =
            typeof res.headers?.get === 'function' ? res.headers.get('retry-after') : null;
          return {
            items: [],
            status: res.status,
            retryAfterHeader,
            errorMessage: `HTTP ${res.status}`,
          };
        }
        const xml = await res.text();
        const parsed = parseRSSItems(xml);
        const items = parsed.map(({ title, link, description, publishedAt }): Partial<NewsItem> => {
          const canonicalUrl = canonicalizeNewsUrl(link) || link;
          return {
            source: 'yahoo_finance_hk',
            externalId: canonicalUrl,
            title,
            content: sanitizeRssContent(description, title),
            url: canonicalUrl,
            market: 'hk',
            symbols: extractMentionedMonitoredSymbols(title, description, monitoredSymbols, 'hk'),
            triggerType: 'news',
            aiProcessed: false,
            publishedAt,
          };
        });
        return { items, status: res.status };
      } catch (error: unknown) {
        return {
          items: [],
          errorMessage: error instanceof Error ? error.message : String(error),
        };
      }
    }),
  );

  const all: Partial<NewsItem>[] = [];
  const seen = new Set<string>();
  let failureCount = 0;
  let firstError: string | undefined;
  let firstErrorStatus: number | undefined;
  let strongestRetryAfter: string | null = null;

  for (const outcome of outcomes) {
    if (outcome.errorMessage) {
      failureCount++;
      if (!firstError) {
        firstError = outcome.errorMessage;
        firstErrorStatus = outcome.status;
      }
      if (outcome.status === 429 || outcome.status === 403) {
        strongestRetryAfter = pickStrongestRetryAfter(
          strongestRetryAfter,
          outcome.retryAfterHeader,
          now,
        );
      }
    }
    for (const item of outcome.items) {
      const key = item.url ?? item.externalId ?? item.title ?? '';
      if (key && !seen.has(key)) {
        seen.add(key);
        all.push(item);
      }
    }
  }

  if (all.length === 0) {
    const reason =
      failureCount > 0
        ? `${firstError} (${failureCount}/${monitoredSymbols.length} symbols failed)`
        : 'returned 0 items';
    throw new UpstreamHttpError(reason, firstErrorStatus, strongestRetryAfter);
  }

  all.sort((a, b) => {
    const ta = a.publishedAt ? new Date(a.publishedAt).getTime() : 0;
    const tb = b.publishedAt ? new Date(b.publishedAt).getTime() : 0;
    return tb - ta;
  });

  return all.slice(0, MAX_ITEMS);
}

async function defaultProbeYahooHK(symbol: string): Promise<YahooProbeOutcome> {
  const ticker = symbol.includes('.') ? symbol : `${symbol}.HK`;
  const url = `https://feeds.finance.yahoo.com/rss/2.0/headline?s=${encodeURIComponent(ticker)}&region=HK&lang=zh-Hant-HK`;
  try {
    const res = await proxyAwareFetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(DEFAULT_YAHOO_PROBE_TIMEOUT_MS),
    });
    if (!res.ok) {
      const retryAfterHeader =
        (res.status === 429 || res.status === 403) && typeof res.headers?.get === 'function'
          ? res.headers.get('retry-after')
          : null;
      return { ok: false, status: res.status, retryAfterHeader };
    }
    const xml = await res.text();
    return { ok: parseRSSItems(xml, 1).length > 0, status: res.status };
  } catch {
    return { ok: false };
  }
}

async function defaultFetchWallstreetCNHK(
  monitoredSymbols: string[],
  now: number,
): Promise<Partial<NewsItem>[]> {
  const res = await proxyAwareFetch(WSCN_HK_LIVE_URL, {
    headers: {
      'User-Agent': USER_AGENT,
      Accept: 'application/json, text/plain, */*',
      Referer: 'https://wallstreetcn.com/',
    },
    signal: AbortSignal.timeout(DEFAULT_FALLBACK_TIMEOUT_MS),
  });
  if (!res.ok) {
    const retryAfter =
      typeof res.headers?.get === 'function' ? res.headers.get('retry-after') : null;
    throw new UpstreamHttpError(`HTTP ${res.status}`, res.status, retryAfter);
  }
  const payload = await res.json();
  return parseWallstreetCNHKItems(payload, monitoredSymbols, now);
}

/**
 * Resilient wrapper for the built-in HK stock news adapter:
 * - Owns its primary Yahoo Finance HK RSS fetch + 4-minute fresh TTL cache so
 *   post-success outages are never masked by `hkFeedCache`'s stale-on-error cache.
 * - Protects Yahoo Finance HK RSS with a host-level circuit breaker + exponential cooldown
 *   (15m -> 30m -> 60m -> 120m, honoring HTTP 429/403 `Retry-After`) so unreachable Yahoo
 *   feeds emit one concise host-level warning instead of 8x `fetchSymbolRSS(*.HK)` storms.
 * - On half-open recovery, rotates a single-symbol lightweight probe across monitored tickers
 *   before re-enabling the full fan-out.
 * - Serves cached WallStreetCN `hk-stock-channel` live news during Yahoo degradation.
 */
export class HKStockResilientAdapter {
  private readonly cooldowns = new SourceCooldownStore();
  private readonly nowFn: () => number;
  private readonly primaryCacheTtlMs: number;
  private readonly yahooCooldownBaseMs: number;
  private readonly yahooCooldownMaxMs: number;
  private readonly fallbackCacheTtlMs: number;
  private readonly fetchPrimaryFn: (monitoredSymbols: string[]) => Promise<Partial<NewsItem>[]>;
  private readonly probeYahooFn: (symbol: string) => Promise<YahooProbeOutcome>;
  private readonly fetchFallbackRawFn?: () => Promise<Partial<NewsItem>[]>;
  private readonly getMonitoredSymbolsFn: () => string[];

  private yahooDegraded = false;
  private probeIndex = 0;
  private primaryCache: { items: Partial<NewsItem>[]; fetchedAt: number } | null = null;
  private inFlight: Promise<NewsResult> | null = null;
  private fallbackCache: { items: Partial<NewsItem>[]; fetchedAt: number } | null = null;
  private fallbackInFlight: Promise<Partial<NewsItem>[]> | null = null;

  constructor(options: HKStockResilientOptions = {}) {
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.primaryCacheTtlMs = options.primaryCacheTtlMs ?? DEFAULT_PRIMARY_CACHE_TTL_MS;
    this.yahooCooldownBaseMs = options.yahooCooldownBaseMs ?? DEFAULT_YAHOO_COOLDOWN_BASE_MS;
    this.yahooCooldownMaxMs = options.yahooCooldownMaxMs ?? DEFAULT_YAHOO_COOLDOWN_MAX_MS;
    this.fallbackCacheTtlMs = options.fallbackCacheTtlMs ?? DEFAULT_FALLBACK_CACHE_TTL_MS;
    this.fetchPrimaryFn =
      options.fetchPrimary ??
      ((monitoredSymbols: string[]) => defaultFetchYahooHKPrimary(monitoredSymbols, this.nowFn()));
    this.probeYahooFn = options.probeYahoo
      ? async (symbol: string) => ({ ok: await options.probeYahoo!(symbol) })
      : defaultProbeYahooHK;
    this.fetchFallbackRawFn = options.fetchFallbackRaw;
    this.getMonitoredSymbolsFn =
      options.getMonitoredSymbols ?? (() => config.NEWS_SYMBOLS_HK ?? []);
  }

  async fetchNews(): Promise<NewsResult> {
    if (this.inFlight) {
      return this.inFlight;
    }

    const task = this.executeFetch().finally(() => {
      if (this.inFlight === task) {
        this.inFlight = null;
      }
    });
    this.inFlight = task;
    return task;
  }

  reset(): void {
    this.cooldowns.clear();
    this.yahooDegraded = false;
    this.probeIndex = 0;
    this.primaryCache = null;
    this.inFlight = null;
    this.fallbackCache = null;
    this.fallbackInFlight = null;
  }

  private async executeFetch(): Promise<NewsResult> {
    const now = this.nowFn();
    const monitoredSymbols = this.getMonitoredSymbolsFn();

    if (monitoredSymbols.length === 0) {
      return this.serveFallback(monitoredSymbols, now);
    }

    if (this.cooldowns.isCoolingDown(YAHOO_HK_RSS_COOLDOWN_KEY, now)) {
      return this.serveFallback(monitoredSymbols, now);
    }

    if (
      !this.yahooDegraded &&
      this.primaryCache &&
      now - this.primaryCache.fetchedAt < this.primaryCacheTtlMs
    ) {
      return {
        items: this.primaryCache.items,
        source: 'yahoo_finance_hk',
        fetchedAt: new Date(this.primaryCache.fetchedAt),
      };
    }

    if (this.yahooDegraded) {
      const probeSymbol = monitoredSymbols[this.probeIndex % monitoredSymbols.length];
      let probeOutcome: YahooProbeOutcome = { ok: false };
      try {
        probeOutcome = await this.probeYahooFn(probeSymbol);
      } catch {
        probeOutcome = { ok: false };
      }

      if (!probeOutcome.ok) {
        this.probeIndex = (this.probeIndex + 1) % monitoredSymbols.length;
        const { cooldownMs, newlyEntered } = this.cooldowns.markFailure(YAHOO_HK_RSS_COOLDOWN_KEY, {
          baseMs: this.yahooCooldownBaseMs,
          maxMs: this.yahooCooldownMaxMs,
          retryAfterHeader: probeOutcome.retryAfterHeader,
          now: this.nowFn(),
        });
        if (newlyEntered) {
          logger.warn(
            `HK Yahoo Finance RSS probe (${probeSymbol}) still unavailable; extending circuit breaker to ${Math.round(cooldownMs / 1000)}s and using WallStreetCN HK fallback`,
          );
        }
        return this.serveFallback(monitoredSymbols, this.nowFn());
      }
    }

    try {
      const items = await this.fetchPrimaryFn(monitoredSymbols);
      if (items.length > 0) {
        if (this.yahooDegraded) {
          logger.info('HK Yahoo Finance RSS recovered; closing circuit breaker');
        }
        const fetchedAt = this.nowFn();
        this.yahooDegraded = false;
        this.probeIndex = 0;
        this.primaryCache = { items, fetchedAt };
        this.cooldowns.markSuccess(YAHOO_HK_RSS_COOLDOWN_KEY);
        return {
          items,
          source: 'yahoo_finance_hk',
          fetchedAt: new Date(fetchedAt),
        };
      }
      return this.handleYahooDegradation('returned 0 items', monitoredSymbols);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      const retryAfterHeader =
        error instanceof UpstreamHttpError ? error.retryAfterHeader : undefined;
      return this.handleYahooDegradation(message, monitoredSymbols, retryAfterHeader);
    }
  }

  private async handleYahooDegradation(
    reason: string,
    monitoredSymbols: string[],
    retryAfterHeader?: string | null,
  ): Promise<NewsResult> {
    const now = this.nowFn();
    if (this.yahooDegraded && monitoredSymbols.length > 0) {
      this.probeIndex = (this.probeIndex + 1) % monitoredSymbols.length;
    }
    this.yahooDegraded = true;
    this.primaryCache = null;
    const { cooldownMs, newlyEntered } = this.cooldowns.markFailure(YAHOO_HK_RSS_COOLDOWN_KEY, {
      baseMs: this.yahooCooldownBaseMs,
      maxMs: this.yahooCooldownMaxMs,
      retryAfterHeader,
      now,
    });
    if (newlyEntered) {
      logger.warn(
        `HK Yahoo Finance RSS degraded (${reason}); opening circuit breaker for ${Math.round(cooldownMs / 1000)}s and falling back to WallStreetCN HK live`,
      );
    }
    return this.serveFallback(monitoredSymbols, now);
  }

  private async serveFallback(
    monitoredSymbols: string[],
    now: number,
  ): Promise<NewsResult> {
    if (this.fallbackCache && now - this.fallbackCache.fetchedAt < this.fallbackCacheTtlMs) {
      return {
        items: this.fallbackCache.items,
        source: 'wallstreetcn_hk_fallback',
        fetchedAt: new Date(this.fallbackCache.fetchedAt),
      };
    }

    if (this.cooldowns.isCoolingDown(WSCN_HK_FALLBACK_COOLDOWN_KEY, now)) {
      return {
        items: this.fallbackCache?.items ?? [],
        source: 'wallstreetcn_hk_fallback',
        fetchedAt: new Date(this.fallbackCache?.fetchedAt ?? now),
      };
    }

    if (!this.fallbackInFlight) {
      const loader = this.fetchFallbackRawFn
        ? () => this.fetchFallbackRawFn!()
        : () => defaultFetchWallstreetCNHK(monitoredSymbols, this.nowFn());

      const fallbackTask = loader()
        .then(items => {
          this.cooldowns.markSuccess(WSCN_HK_FALLBACK_COOLDOWN_KEY);
          if (items.length > 0) {
            this.fallbackCache = { items, fetchedAt: this.nowFn() };
            return items;
          }
          return this.fallbackCache?.items ?? [];
        })
        .catch((error: unknown) => {
          const errNow = this.nowFn();
          const message = error instanceof Error ? error.message : String(error);
          const status = error instanceof UpstreamHttpError ? error.status : undefined;
          const retryAfterHeader =
            error instanceof UpstreamHttpError ? error.retryAfterHeader : undefined;
          const isRateLimit = status === 429 || status === 403;
          const { cooldownMs, newlyEntered } = this.cooldowns.markFailure(
            WSCN_HK_FALLBACK_COOLDOWN_KEY,
            {
              baseMs: isRateLimit
                ? DEFAULT_FALLBACK_RATE_LIMIT_BASE_MS
                : DEFAULT_FALLBACK_ERROR_BASE_MS,
              maxMs: isRateLimit
                ? DEFAULT_FALLBACK_RATE_LIMIT_MAX_MS
                : DEFAULT_FALLBACK_ERROR_MAX_MS,
              retryAfterHeader,
              now: errNow,
            },
          );
          if (newlyEntered) {
            logger.warn(
              `WallStreetCN HK fallback failed: ${message} (cooling down ${Math.round(cooldownMs / 1000)}s)`,
            );
          }
          return this.fallbackCache?.items ?? [];
        })
        .finally(() => {
          if (this.fallbackInFlight === fallbackTask) {
            this.fallbackInFlight = null;
          }
        });
      this.fallbackInFlight = fallbackTask;
    }

    const items = await this.fallbackInFlight;
    return {
      items,
      source: 'wallstreetcn_hk_fallback',
      fetchedAt: new Date(this.fallbackCache?.fetchedAt ?? this.nowFn()),
    };
  }
}

const defaultHKStockResilientAdapter = new HKStockResilientAdapter();

export async function fetchHKStockNewsResilient(): Promise<NewsResult> {
  return defaultHKStockResilientAdapter.fetchNews();
}

export function resetHKStockResilientStateForTests(): void {
  defaultHKStockResilientAdapter.reset();
}
