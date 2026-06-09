const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Retries `fn` with exponential backoff and full jitter.
 *
 * @param {() => Promise<T>} fn          Operation to attempt.
 * @param {object} options
 * @param {number} options.maxAttempts   Total attempts (>= 1). Default 5.
 * @param {number} options.initialDelayMs  Base delay before the 2nd attempt. Default 1000.
 * @param {number} options.maxDelayMs    Upper bound on backoff. Default 30_000.
 * @param {(err: unknown, attempt: number) => boolean} options.shouldRetry  Predicate; default = always.
 * @param {(err: unknown, attempt: number, delayMs: number) => void} options.onRetry  Hook for logging.
 * @returns {Promise<T>}
 */
export async function retryWithBackoff(fn, options = {}) {
  const {
    maxAttempts = 5,
    initialDelayMs = 1000,
    maxDelayMs = 30_000,
    shouldRetry = () => true,
    onRetry = () => {},
  } = options;

  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (attempt === maxAttempts || !shouldRetry(error, attempt)) break;

      const exp = Math.min(maxDelayMs, initialDelayMs * 2 ** (attempt - 1));
      const delay = Math.round(Math.random() * exp);
      onRetry(error, attempt, delay);
      await sleep(delay);
    }
  }
  throw lastError;
}
