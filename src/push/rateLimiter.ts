/**
 * Per-project rate limiter for the Expo push endpoint.
 *
 * The Expo push service imposes two documented limits:
 *   - 100 messages per HTTP request (enforced by the API itself).
 *   - ~600 notifications per second per project (above that, `TOO_MANY_REQUESTS`).
 *
 * We only enforce the per-request cap here; the per-second project cap is
 * enforced by Expo and surfaced as a 429, which our retry layer handles.
 *
 * This module exists so a caller can pre-check a message set before building
 * HTTP requests, but the real safety net is the 429 retry in retry.ts.
 */

export type RateLimitCheck = {
  ok: boolean;
  /** When not ok: which rule was violated. */
  reason?: string;
};

/**
 * Check whether a set of messages is within the per-request batch size limit.
 * Returns ok=false only when the caller is about to build an illegal request.
 */
export function checkBatchSize(messages: Array<{ length: number }>): RateLimitCheck {
  const total = messages.reduce((n, m) => n + m.length, 0);
  if (total === 0) return { ok: true };
  if (total > 100) {
    return { ok: false, reason: `batch exceeds 100 messages (got ${total})` };
  }
  return { ok: true };
}

/**
 * Split messages into chunks of at most `batchSize`.
 * Returns one chunk per HTTP request we will make to Expo.
 */
export function chunkMessages<T>(messages: T[], batchSize = 100): T[][] {
  if (messages.length === 0) return [];
  const chunks: T[][] = [];
  for (let i = 0; i < messages.length; i += batchSize) {
    chunks.push(messages.slice(i, i + batchSize));
  }
  return chunks;
}
