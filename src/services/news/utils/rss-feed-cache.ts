import { proxyAwareFetch } from '../../../utils/http';
import {
  isGoogleNewsCoolingDown,
  isGoogleNewsUrl,
  recordGoogleNewsRateLimit,
  recordGoogleNewsSuccess,
  runWithGoogleNewsThrottle,
} from './google-news-throttle';
import { parseRSSItems, type RSSItem } from './rss';

export interface RssFeedFailureInfo {
  key: string;
  url: string;
  status?: number;
  message: string;
  cooldownMs: number;
  consecutiveFailures: number;
  newlyEntered: boolean;
}

export interface RssFeedFetchOptions {
  limit?: number;
  headers?: Record<string, string>;
  timeoutMs?: number;
  cacheTtlMs?: number;
  rateLimitBackoffMs?: number;
  maxRateLimitBackoffMs?: number;
  notFoundBackoffMs?: number;
  maxNotFoundBackoffMs?: number;
  errorBackoffMs?: number;
  maxErrorBackoffMs?: number;
  onFailure?: (info: RssFeedFailureInfo) => void;
}

interface FeedCacheEntry {
  items: RSSItem[];
  fetchedAt: number;
  backoffUntil: number;
  consecutiveFailures: number;
}

const DEFAULT_CACHE_TTL_MS = 4 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 12_000;
const DEFAULT_RATE_LIMIT_BACKOFF_MS = 5 * 60 * 1000;
const DEFAULT_MAX_RATE_LIMIT_BACKOFF_MS = 30 * 60 * 1000;
const DEFAULT_NOT_FOUND_BACKOFF_MS = 15 * 60 * 1000;
const DEFAULT_MAX_NOT_FOUND_BACKOFF_MS = 60 * 60 * 1000;
const DEFAULT_ERROR_BACKOFF_MS = 3 * 60 * 1000;
const DEFAULT_MAX_ERROR_BACKOFF_MS = 15 * 60 * 1000;
const MAX_RETRY_AFTER_MS = 60 * 60 * 1000;

/**
 * Parse an HTTP Retry-After header (seconds or HTTP-date) into milliseconds.
 */
export function parseRetryAfterMs(header: string | null | undefined, now = Date.now()): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (!trimmed) return null;

  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) && seconds > 0
      ? Math.min(seconds * 1000, MAX_RETRY_AFTER_MS)
      : null;
  }

  const parsedMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedMs)) return null;
  const delta = parsedMs - now;
  return delta > 0 ? Math.min(delta, MAX_RETRY_AFTER_MS) : null;
}

/**
 * Per-feed TTL cache with single-flight deduplication and exponential backoff
 * cooldowns on HTTP 429/403, 404/410, 5xx, and transport errors.
 */
export class RssFeedCache {
  private readonly entries = new Map<string, FeedCacheEntry>();
  private readonly inFlight = new Map<string, Promise<RSSItem[]>>();

  constructor(private readonly nowFn: () => number = () => Date.now()) {}

  async getOrFetch(
    key: string,
    url: string,
    options: RssFeedFetchOptions = {},
  ): Promise<RSSItem[]> {
    const now = this.nowFn();
    const cached = this.entries.get(key);
    const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;

    if (isGoogleNewsUrl(url) && isGoogleNewsCoolingDown(now)) {
      return cached?.items ?? [];
    }

    if (cached) {
      if (cached.backoffUntil > now) {
        return cached.items;
      }
      if (cached.fetchedAt > 0 && now - cached.fetchedAt < cacheTtlMs) {
        return cached.items;
      }
    }

    const pending = this.inFlight.get(key);
    if (pending) {
      return pending;
    }

    const task = this.fetchAndCache(key, url, cached, options).finally(() => {
      this.inFlight.delete(key);
    });
    this.inFlight.set(key, task);
    return task;
  }

  clear(): void {
    this.entries.clear();
    this.inFlight.clear();
  }

  private async fetchAndCache(
    key: string,
    url: string,
    prev: FeedCacheEntry | undefined,
    options: RssFeedFetchOptions,
  ): Promise<RSSItem[]> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const limit = options.limit ?? Infinity;

    try {
      const throttled = await runWithGoogleNewsThrottle(
        url,
        () => proxyAwareFetch(url, {
          headers: options.headers,
          signal: AbortSignal.timeout(timeoutMs),
        }),
        this.nowFn,
      );
      if (throttled.skipped) {
        return prev?.items ?? [];
      }
      const response = throttled.value;

      if (!response.ok) {
        const retryAfterHeader =
          typeof response.headers?.get === 'function' ? response.headers.get('retry-after') : null;
        return this.recordFailure(key, url, prev, {
          status: response.status,
          message: `HTTP ${response.status}`,
          retryAfterHeader,
        }, options);
      }

      const xml = await response.text();
      const items = parseRSSItems(xml, limit);
      if (isGoogleNewsUrl(url)) {
        recordGoogleNewsSuccess();
      }
      this.entries.set(key, {
        items,
        fetchedAt: this.nowFn(),
        backoffUntil: 0,
        consecutiveFailures: 0,
      });
      return items;
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      return this.recordFailure(key, url, prev, { message }, options);
    }
  }

  private recordFailure(
    key: string,
    url: string,
    prev: FeedCacheEntry | undefined,
    failure: { status?: number; message: string; retryAfterHeader?: string | null },
    options: RssFeedFetchOptions,
  ): RSSItem[] {
    const now = this.nowFn();
    const status = failure.status;
    const isRateLimit = status === 429 || status === 403;
    const isNotFound = status === 404 || status === 410;

    const baseMs = isRateLimit
      ? (options.rateLimitBackoffMs ?? DEFAULT_RATE_LIMIT_BACKOFF_MS)
      : isNotFound
        ? (options.notFoundBackoffMs ?? DEFAULT_NOT_FOUND_BACKOFF_MS)
        : (options.errorBackoffMs ?? DEFAULT_ERROR_BACKOFF_MS);
    const maxMs = isRateLimit
      ? (options.maxRateLimitBackoffMs ?? DEFAULT_MAX_RATE_LIMIT_BACKOFF_MS)
      : isNotFound
        ? (options.maxNotFoundBackoffMs ?? DEFAULT_MAX_NOT_FOUND_BACKOFF_MS)
        : (options.maxErrorBackoffMs ?? DEFAULT_MAX_ERROR_BACKOFF_MS);

    const priorFailures = prev?.consecutiveFailures ?? 0;
    const newlyEntered = !prev || prev.backoffUntil <= now;
    const expMs = Math.min(maxMs, baseMs * Math.pow(2, priorFailures));
    const retryAfterMs = parseRetryAfterMs(failure.retryAfterHeader, now);
    const cooldownMs = retryAfterMs !== null ? Math.min(Math.max(expMs, retryAfterMs), MAX_RETRY_AFTER_MS) : expMs;

    const nextFailures = priorFailures + 1;
    let backoffUntil = now + cooldownMs;
    if (isRateLimit && isGoogleNewsUrl(url)) {
      const sharedUntil = recordGoogleNewsRateLimit({
        retryAfterMs: retryAfterMs ?? undefined,
        now,
      });
      if (sharedUntil > backoffUntil) {
        backoffUntil = sharedUntil;
      }
    }
    const items = prev?.items ?? [];
    this.entries.set(key, {
      items,
      fetchedAt: prev?.fetchedAt ?? 0,
      backoffUntil,
      consecutiveFailures: nextFailures,
    });

    options.onFailure?.({
      key,
      url,
      status,
      message: failure.message,
      cooldownMs,
      consecutiveFailures: nextFailures,
      newlyEntered,
    });

    return items;
  }
}
