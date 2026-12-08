import { isLoopbackUrl } from '../../../utils/http';
import { logger } from '../../../utils/logger';

export class SidecarUnavailableError extends Error {}

// Node fetch nests ECONNREFUSED under cause (and sometimes AggregateError.errors).
function isConnectionRefused(error: unknown, seen = new Set<unknown>()): boolean {
  if (!error || typeof error !== 'object' || seen.has(error)) return false;
  seen.add(error);
  const value = error as { code?: string; cause?: unknown; errors?: unknown[] };
  return value.code === 'ECONNREFUSED' || isConnectionRefused(value.cause, seen)
    || (Array.isArray(value.errors) && value.errors.some(child => isConnectionRefused(child, seen)));
}

/** Consecutive connection refusals open a circuit only for this local adapter. */
export class SidecarCircuitBreaker {
  private refusals = 0;
  private retryAt = 0;

  constructor(private endpoint: string) {}

  async run<T>(request: () => Promise<T>): Promise<T> {
    if (!isLoopbackUrl(this.endpoint)) return request();
    if (Date.now() < this.retryAt) throw new SidecarUnavailableError('Local news adapter is cooling down');
    try {
      const result = await request();
      this.refusals = 0;
      this.retryAt = 0;
      return result;
    } catch (error) {
      if (!isConnectionRefused(error)) {
        this.refusals = 0;
        this.retryAt = 0;
        throw error;
      }
      // Other markets may already have a request in flight when the circuit opens.
      if (Date.now() >= this.retryAt) {
        this.refusals++;
        if (this.refusals >= 2) this.retryAt = Date.now() + 5 * 60 * 1000;
        logger.warn(`Local news adapter unavailable (${this.endpoint}): ECONNREFUSED${this.retryAt ? '; retrying in 5 minutes' : ''}`);
      }
      throw new SidecarUnavailableError('Local news adapter connection refused', { cause: error });
    }
  }
}
