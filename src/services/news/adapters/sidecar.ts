import { isLoopbackUrl } from '../../../utils/http';
import { logger } from '../../../utils/logger';

const SIDECAR_COOLDOWN_MS = 5 * 60 * 1000;
const TIMEOUT_ERROR_CODES = new Set([
  'ETIMEDOUT',
  'ESOCKETTIMEDOUT',
  'ECONNABORTED',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

export class SidecarUnavailableError extends Error {}

// Node fetch and axios nest transport errors under cause and AggregateError.errors.
function matchesErrorTree(
  error: unknown,
  predicate: (node: { code?: unknown; name?: unknown }) => boolean,
  seen = new Set<unknown>(),
): boolean {
  if (!error || typeof error !== 'object' || seen.has(error)) return false;
  seen.add(error);
  const value = error as { code?: unknown; name?: unknown; cause?: unknown; errors?: unknown[] };
  return predicate(value)
    || matchesErrorTree(value.cause, predicate, seen)
    || (Array.isArray(value.errors) && value.errors.some(child => matchesErrorTree(child, predicate, seen)));
}

function isConnectionRefused(error: unknown): boolean {
  return matchesErrorTree(error, node => node.code === 'ECONNREFUSED');
}

function isSidecarTimeout(error: unknown): boolean {
  return matchesErrorTree(
    error,
    node => (typeof node.code === 'string' && TIMEOUT_ERROR_CODES.has(node.code))
      || node.name === 'TimeoutError'
      || node.name === 'AbortError',
  );
}

/** Consecutive connection refusals or timeouts open a circuit only for this local adapter. */
export class SidecarCircuitBreaker {
  private refusals = 0;
  private timeouts = 0;
  private retryAt = 0;

  constructor(private endpoint: string) {}

  async run<T>(request: () => Promise<T>): Promise<T> {
    if (!isLoopbackUrl(this.endpoint)) return request();
    if (Date.now() < this.retryAt) throw new SidecarUnavailableError('Local news adapter is cooling down');
    try {
      const result = await request();
      this.refusals = 0;
      this.timeouts = 0;
      this.retryAt = 0;
      return result;
    } catch (error) {
      if (isConnectionRefused(error)) {
        this.timeouts = 0;
        // Other markets may already have a request in flight when the circuit opens.
        if (Date.now() >= this.retryAt) {
          this.refusals++;
          if (this.refusals >= 2) this.retryAt = Date.now() + SIDECAR_COOLDOWN_MS;
          logger.warn(`Local news adapter unavailable (${this.endpoint}): ECONNREFUSED${this.retryAt ? '; retrying in 5 minutes' : ''}`);
        }
        throw new SidecarUnavailableError('Local news adapter connection refused', { cause: error });
      }
      if (isSidecarTimeout(error)) {
        this.refusals = 0;
        if (Date.now() >= this.retryAt) {
          this.timeouts++;
          if (this.timeouts < 2) throw error;
          this.retryAt = Date.now() + SIDECAR_COOLDOWN_MS;
          logger.warn(`Local news adapter timed out (${this.endpoint}); retrying in 5 minutes`);
        }
        throw new SidecarUnavailableError('Local news adapter timed out', { cause: error });
      }
      this.refusals = 0;
      this.timeouts = 0;
      this.retryAt = 0;
      throw error;
    }
  }
}
