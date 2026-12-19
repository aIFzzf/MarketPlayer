export interface CooldownRecord {
  until: number;
  consecutiveFailures: number;
}

export interface MarkFailureOptions {
  baseMs: number;
  maxMs: number;
  retryAfterHeader?: string | null;
  now?: number;
}

export interface MarkFailureResult {
  cooldownMs: number;
  until: number;
  newlyEntered: boolean;
}

const MAX_RETRY_AFTER_MS = 24 * 60 * 60 * 1000;

/**
 * Parse an HTTP Retry-After header (delta-seconds or HTTP-date) into milliseconds.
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
 * In-memory per-source exponential backoff cooldown tracker.
 */
export class SourceCooldownStore {
  private readonly records = new Map<string, CooldownRecord>();

  isCoolingDown(key: string, now = Date.now()): boolean {
    const rec = this.records.get(key);
    return rec !== undefined && now < rec.until;
  }

  remainingMs(key: string, now = Date.now()): number {
    const rec = this.records.get(key);
    return rec ? Math.max(0, rec.until - now) : 0;
  }

  markSuccess(key: string): void {
    this.records.delete(key);
  }

  markFailure(key: string, options: MarkFailureOptions): MarkFailureResult {
    const now = options.now ?? Date.now();
    const prev = this.records.get(key);
    const wasCoolingDown = prev !== undefined && now < prev.until;
    const failures = prev?.consecutiveFailures ?? 0;

    const backoffMs = Math.min(options.maxMs, options.baseMs * Math.pow(2, failures));
    const retryAfterMs = parseRetryAfterMs(options.retryAfterHeader, now);
    const cooldownMs = retryAfterMs !== null
      ? Math.min(Math.max(backoffMs, retryAfterMs), Math.max(options.maxMs, MAX_RETRY_AFTER_MS))
      : backoffMs;
    const until = now + cooldownMs;

    this.records.set(key, {
      until,
      consecutiveFailures: failures + 1,
    });

    return { cooldownMs, until, newlyEntered: !wasCoolingDown };
  }

  clear(): void {
    this.records.clear();
  }
}

/**
 * Short-TTL cache with single-flight promise deduplication for concurrent pollers.
 */
export class TtlSingleFlightCache<T> {
  private entry: { value: T; fetchedAt: number } | null = null;
  private inFlight: Promise<T> | null = null;

  constructor(
    private readonly ttlMs: number,
    private readonly shouldCache: (value: T) => boolean = () => true,
  ) {}

  async getOrLoad(loader: () => Promise<T>, now = Date.now()): Promise<T> {
    if (this.entry && now - this.entry.fetchedAt < this.ttlMs) {
      return this.entry.value;
    }

    if (!this.inFlight) {
      this.inFlight = loader()
        .then(value => {
          if (this.shouldCache(value)) {
            this.entry = { value, fetchedAt: Date.now() };
          }
          return value;
        })
        .finally(() => {
          this.inFlight = null;
        });
    }

    return this.inFlight;
  }

  clear(): void {
    this.entry = null;
    this.inFlight = null;
  }
}
