import { logger as defaultLogger } from '../utils/logger.js';
import { classifyError } from './errors.js';

/**
 * DAM-15: Generic retry helper for delivery attempts.
 *
 * Wraps an async `deliver()` thunk in an exponential-backoff loop:
 *   - Retries only on `classification.retryable === true`.
 *   - Honors the classification's `retryAfterMs` (Discord rate-limit
 *     hints) over computed backoff when present.
 *   - Adds ±jitterPct jitter to avoid thundering-herd retries on
 *     transient global outages.
 *   - Always reports the FULL attempt history in the result, so the
 *     audit layer can record exactly how many round-trips a delivery
 *     took.
 *
 * The retry decision is purely a function of the classification —
 * `deliver()` doesn't have to know anything about Discord error codes.
 * Adapters throw, retry classifies + decides.
 */

export const DEFAULT_RETRY_OPTIONS = Object.freeze({
  maxAttempts: 3,
  baseDelayMs: 500,
  maxDelayMs: 10_000,
  jitterPct: 0.2,
});

/**
 * Pure: compute the delay before attempt N. `attempt` is 1-indexed
 * (so the delay BEFORE attempt 2 is computeBackoffMs({attempt: 1, ...})).
 *
 *   - With `classification.retryAfterMs` set (rate-limit hint), that
 *     wins. We still apply the jitter band on top so two clients hit by
 *     the same 429 don't retry at exactly the same instant.
 *   - Otherwise: `baseDelayMs * 2^(attempt-1)`, capped at `maxDelayMs`,
 *     with ±jitterPct uniform jitter.
 *   - A `jitterFn` override is accepted (defaults to Math.random) so
 *     tests can pin the value.
 */
export function computeBackoffMs({
  attempt,
  classification,
  options = DEFAULT_RETRY_OPTIONS,
  jitterFn = Math.random,
}) {
  const { baseDelayMs, maxDelayMs, jitterPct } = { ...DEFAULT_RETRY_OPTIONS, ...options };

  let base;
  if (classification?.retryAfterMs && classification.retryAfterMs > 0) {
    base = Math.min(maxDelayMs, classification.retryAfterMs);
  } else {
    const safeAttempt = Math.max(1, attempt);
    const raw = baseDelayMs * 2 ** (safeAttempt - 1);
    base = Math.min(maxDelayMs, raw);
  }

  // Symmetric jitter: jitterFn returns [0,1), so (2*x - 1) ∈ [-1, +1).
  const jitterMagnitude = base * jitterPct;
  const jitter = jitterMagnitude * (jitterFn() * 2 - 1);
  return Math.max(0, Math.round(base + jitter));
}

async function sleep(ms, sleepFn) {
  if (ms <= 0) return;
  if (typeof sleepFn === 'function') return sleepFn(ms);
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Execute `deliver()` with retry. Returns:
 *
 *   {
 *     delivered:      true | false,
 *     attempts:       number,                // total attempts made (1..maxAttempts)
 *     result:         <whatever deliver() returned on success> | null,
 *     error:          Error | null,          // the LAST error if !delivered
 *     classification: <classifyError(error)> | null,
 *     history:        Array<{ attempt, ok, classification?, delayBeforeMs }>,
 *   }
 *
 * Never throws — the surrounding service treats `!delivered` as a
 * delivery failure to audit, not an exception to bubble.
 *
 * `onAttempt({ attempt, error?, classification?, delayBeforeMs })` is
 * called once per attempt (after the attempt resolves, including the
 * final one). Useful for per-attempt logging without polluting `deliver`.
 */
export async function deliverWithRetry({
  deliver,
  options = DEFAULT_RETRY_OPTIONS,
  classify = classifyError,
  onAttempt = null,
  jitterFn = Math.random,
  sleepFn = null,
  log = defaultLogger,
} = {}) {
  if (typeof deliver !== 'function') {
    throw new TypeError('deliverWithRetry: `deliver` must be a function');
  }
  const opts = { ...DEFAULT_RETRY_OPTIONS, ...options };
  const maxAttempts = Math.max(1, Math.floor(opts.maxAttempts));

  const history = [];
  let lastError = null;
  let lastClassification = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const result = await deliver({ attempt });
      const event = { attempt, ok: true, delayBeforeMs: 0 };
      history.push(event);
      try {
        onAttempt?.(event);
      } catch (cbErr) {
        log.warn?.('deliverWithRetry: onAttempt callback threw', cbErr);
      }
      return {
        delivered: true,
        attempts: attempt,
        result,
        error: null,
        classification: null,
        history,
      };
    } catch (err) {
      lastError = err;
      const classification = classify(err);
      lastClassification = classification;

      const isFinalAttempt = attempt === maxAttempts;
      const willRetry = !isFinalAttempt && classification.retryable;
      const delayBeforeMs = willRetry
        ? computeBackoffMs({
            attempt,
            classification,
            options: opts,
            jitterFn,
          })
        : 0;

      const event = { attempt, ok: false, classification, delayBeforeMs };
      history.push(event);
      try {
        onAttempt?.(event);
      } catch (cbErr) {
        log.warn?.('deliverWithRetry: onAttempt callback threw', cbErr);
      }

      if (!willRetry) break;

      log.debug?.(
        `deliverWithRetry: retryable failure (${classification.reason}) ` +
          `attempt ${attempt}/${maxAttempts}, sleeping ${delayBeforeMs}ms before retry.`,
      );
      await sleep(delayBeforeMs, sleepFn);
    }
  }

  return {
    delivered: false,
    attempts: history.length,
    result: null,
    error: lastError,
    classification: lastClassification,
    history,
  };
}
