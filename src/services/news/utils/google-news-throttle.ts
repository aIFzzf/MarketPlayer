const GOOGLE_NEWS_HOSTNAME = 'news.google.com';
const MAX_CONCURRENT_GOOGLE_NEWS = 2;
const GOOGLE_NEWS_BASE_BACKOFF_MS = 3 * 60 * 1000;
const GOOGLE_NEWS_MAX_BACKOFF_MS = 30 * 60 * 1000;

export interface GoogleNewsRateLimitOptions {
  retryAfterMs?: number;
  now?: number;
  forceCooldown?: boolean;
}

export type GoogleNewsThrottledResult<T> =
  | { skipped: true }
  | { skipped: false; value: T };

let sharedBackoffUntil = 0;
let consecutiveRateLimits = 0;
let activeSlots = 0;
const slotWaiters: Array<() => void> = [];

export function isGoogleNewsUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === GOOGLE_NEWS_HOSTNAME || host.endsWith(`.${GOOGLE_NEWS_HOSTNAME}`);
  } catch {
    return /^https?:\/\/(?:[^/]+\.)?news\.google\.com(?:[/:?#]|$)/i.test(url);
  }
}

export function getGoogleNewsBackoffUntil(now = Date.now()): number {
  return sharedBackoffUntil > now ? sharedBackoffUntil : 0;
}

export function isGoogleNewsCoolingDown(now = Date.now()): boolean {
  return getGoogleNewsBackoffUntil(now) > now;
}

export function recordGoogleNewsSuccess(): void {
  consecutiveRateLimits = 0;
  sharedBackoffUntil = 0;
}

/**
 * Coordinates 429/403 rate-limit backoff across all Google News RSS callers.
 * Isolated single-query 429s without Retry-After wait for a second consecutive
 * failure before locking out all other Google News queries, whereas explicit
 * Retry-After headers, VIP feeds, or repeated 429s engage the shared cooldown.
 */
export function recordGoogleNewsRateLimit(options: GoogleNewsRateLimitOptions = {}): number {
  const now = options.now ?? Date.now();
  consecutiveRateLimits += 1;

  const shouldEngageShared =
    options.forceCooldown === true
    || options.retryAfterMs !== undefined
    || consecutiveRateLimits >= 3;

  if (!shouldEngageShared) {
    return getGoogleNewsBackoffUntil(now);
  }

  const expBackoff = Math.min(
    GOOGLE_NEWS_MAX_BACKOFF_MS,
    GOOGLE_NEWS_BASE_BACKOFF_MS * Math.pow(2, Math.max(0, consecutiveRateLimits - 1)),
  );
  const backoffMs = Math.max(options.retryAfterMs ?? 0, expBackoff);
  sharedBackoffUntil = Math.max(sharedBackoffUntil, now + backoffMs);
  return sharedBackoffUntil;
}

async function acquireGoogleNewsSlot(): Promise<void> {
  if (activeSlots < MAX_CONCURRENT_GOOGLE_NEWS) {
    activeSlots += 1;
    return;
  }
  await new Promise<void>(resolve => {
    slotWaiters.push(resolve);
  });
  activeSlots += 1;
}

function releaseGoogleNewsSlot(): void {
  activeSlots = Math.max(0, activeSlots - 1);
  const next = slotWaiters.shift();
  if (next) next();
}

/**
 * Caps concurrent requests to news.google.com across all news modules and aborts
 * queued callers cleanly if an active slot triggers the shared rate-limit backoff.
 */
export async function runWithGoogleNewsThrottle<T>(
  url: string,
  fn: () => Promise<T>,
  nowFn: () => number = () => Date.now(),
): Promise<GoogleNewsThrottledResult<T>> {
  if (!isGoogleNewsUrl(url)) {
    return { skipped: false, value: await fn() };
  }

  if (isGoogleNewsCoolingDown(nowFn())) {
    return { skipped: true };
  }

  await acquireGoogleNewsSlot();
  try {
    if (isGoogleNewsCoolingDown(nowFn())) {
      return { skipped: true };
    }
    return { skipped: false, value: await fn() };
  } finally {
    releaseGoogleNewsSlot();
  }
}

export function resetGoogleNewsThrottleForTests(): void {
  sharedBackoffUntil = 0;
  consecutiveRateLimits = 0;
  activeSlots = 0;
  while (slotWaiters.length > 0) {
    const resolve = slotWaiters.shift();
    resolve?.();
  }
}
