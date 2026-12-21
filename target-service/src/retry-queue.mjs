/**
 * Deterministic webhook retry backoff calculator for NightWatch-SQ target service.
 */
export function computeBackoffMs(attempt, { baseMs = 250, maxMs = 30_000 } = {}) {
  if (!Number.isInteger(attempt) || attempt < 0) {
    throw new RangeError("attempt must be a non-negative integer");
  }
  const scaled = baseMs * 2 ** Math.min(attempt, 10);
  return Math.min(scaled, maxMs);
}

export function shouldRetryStatus(statusCode) {
  return statusCode === 408 || statusCode === 429 || (statusCode >= 500 && statusCode <= 599);
}
