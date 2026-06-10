/**
 * DAM-15: Central error classification for the notification framework.
 *
 * Both reminderService (DAM-8/9/10) and alertService (DAM-14) had their
 * own copies of "is this Discord error retryable" logic. This module is
 * the single source of truth — any adapter / retry helper / service that
 * needs to make a retry decision goes through `classifyError`.
 *
 * The taxonomy:
 *   - PERMANENT  : will never succeed (user blocked us, channel deleted,
 *                  bad permissions). Never retry. Surface as failed.
 *   - TRANSIENT  : might succeed on retry (rate limit, 5xx, network blip).
 *                  Retryable with backoff.
 *   - UNKNOWN    : unclassified. Default policy: treat as transient with
 *                  a small retry budget, but log loudly so we can add it.
 *
 * Each Discord JSON error code we recognize maps to a stable `reason`
 * string the activity_logs metadata uses — admins can grep by reason
 * across all notification types (e.g. "show me all 50007s this week").
 */

// ── Permanent codes (do-not-retry) ───────────────────────────────────────────
const PERMANENT_CODE_REASONS = Object.freeze({
  50007: 'dm-blocked', // Cannot send messages to this user (closed DMs / blocked bot)
  20026: 'cannot-dm-bot', // Cannot DM a bot account
  10003: 'unknown-channel', // Channel was deleted / never existed
  10013: 'unknown-user', // User no longer exists
  50001: 'missing-access', // Bot was removed from the guild or never had access
  50013: 'missing-permissions', // Bot lacks the permission to send here
  50035: 'invalid-form-body', // Payload was malformed; retrying won't help
  10008: 'unknown-message', // Message we tried to react to / edit is gone
  40005: 'request-entity-too-large',
});

// ── Transient codes (retryable) ──────────────────────────────────────────────
// Discord JSON error codes that are server-side / quota-side. Distinct
// from HTTP status mapping — both axes are checked in classifyError.
const TRANSIENT_CODE_REASONS = Object.freeze({
  130000: 'overloaded', // API resource overloaded
  20028: 'channel-rate-limit', // Channel-level rate limit
});

// HTTP statuses that are always retryable when nothing else classifies.
const TRANSIENT_HTTP_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);

// Node.js / undici / network errors. We accept either error.code or
// error.cause.code (undici nests the cause for AggregateErrors).
const TRANSIENT_NETWORK_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EAI_AGAIN', // DNS temporary failure
  'ENOTFOUND', // DNS — treat as transient because DNS is flaky
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

/**
 * Pure: classify an error from a Discord delivery attempt (or any other
 * network-y call). Returns a frozen result so callers can't accidentally
 * mutate the classification.
 *
 *   {
 *     code:           number | string | null,  // Discord JSON error code
 *     status:         number | null,            // HTTP status code
 *     networkCode:    string | null,            // Node error code (ECONNRESET, etc.)
 *     category:       'permanent' | 'transient' | 'unknown',
 *     reason:         string,                   // human-readable taxonomy slug
 *     retryable:      boolean,                  // shortcut for category === 'transient'
 *     retryAfterMs:   number | null,            // honored by retry layer when present
 *   }
 *
 * `retryAfterMs` is parsed from either a `Retry-After` HTTP header (in
 * seconds) or a Discord `retry_after` body field (in seconds, fractional).
 */
export function classifyError(error) {
  if (!error || typeof error !== 'object') {
    return freezeClassification({
      code: null,
      status: null,
      networkCode: null,
      category: 'unknown',
      reason: 'no-error-object',
      retryable: false,
      retryAfterMs: null,
    });
  }

  const code = extractDiscordCode(error);
  const status = extractHttpStatus(error);
  const networkCode = extractNetworkCode(error);
  const retryAfterMs = extractRetryAfterMs(error);

  // Discord JSON code wins over HTTP — a 403 with code 50013 is "missing
  // permissions" (permanent), not just "Forbidden".
  if (code !== null && PERMANENT_CODE_REASONS[code]) {
    return freezeClassification({
      code,
      status,
      networkCode,
      category: 'permanent',
      reason: PERMANENT_CODE_REASONS[code],
      retryable: false,
      retryAfterMs: null, // permanent errors don't have a useful retry-after
    });
  }
  if (code !== null && TRANSIENT_CODE_REASONS[code]) {
    return freezeClassification({
      code,
      status,
      networkCode,
      category: 'transient',
      reason: TRANSIENT_CODE_REASONS[code],
      retryable: true,
      retryAfterMs,
    });
  }

  // Network-layer codes before HTTP status — a network error has no useful
  // status to interpret.
  if (networkCode && TRANSIENT_NETWORK_CODES.has(networkCode)) {
    return freezeClassification({
      code,
      status,
      networkCode,
      category: 'transient',
      reason: `network:${networkCode.toLowerCase()}`,
      retryable: true,
      retryAfterMs: null,
    });
  }

  if (status !== null) {
    if (status === 429) {
      return freezeClassification({
        code,
        status,
        networkCode,
        category: 'transient',
        reason: 'rate-limit',
        retryable: true,
        retryAfterMs,
      });
    }
    if (TRANSIENT_HTTP_STATUSES.has(status)) {
      return freezeClassification({
        code,
        status,
        networkCode,
        category: 'transient',
        reason: `http-${status}`,
        retryable: true,
        retryAfterMs,
      });
    }
    // 4xx (other than 408/425/429) are permanent client errors.
    if (status >= 400 && status < 500) {
      return freezeClassification({
        code,
        status,
        networkCode,
        category: 'permanent',
        reason: `http-${status}`,
        retryable: false,
        retryAfterMs: null,
      });
    }
  }

  // Nothing matched — default to UNKNOWN with retryable=false. The retry
  // layer will surface this as a single-attempt failure and log it as
  // an unrecognized error, prompting us to extend the taxonomy.
  return freezeClassification({
    code,
    status,
    networkCode,
    category: 'unknown',
    reason: 'unclassified',
    retryable: false,
    retryAfterMs,
  });
}

/**
 * Back-compat alias for the existing "is the user simply unreachable"
 * check that reminderService and alertService both used. Returns true
 * iff the classification is `permanent` AND the reason looks user-side
 * (we couldn't deliver but it isn't OUR fault).
 */
export function isUnreachableUserError(classification) {
  if (!classification || classification.category !== 'permanent') return false;
  return (
    classification.reason === 'dm-blocked' ||
    classification.reason === 'cannot-dm-bot' ||
    classification.reason === 'unknown-user' ||
    classification.reason === 'unknown-channel'
  );
}

// ── helpers ──────────────────────────────────────────────────────────────────

function extractDiscordCode(error) {
  // discord.js wraps everything in DiscordAPIError; .code is the JSON code.
  if (typeof error.code === 'number') return error.code;
  if (typeof error.rawError?.code === 'number') return error.rawError.code;
  if (typeof error.code === 'string' && /^\d+$/.test(error.code)) {
    return Number.parseInt(error.code, 10);
  }
  return null;
}

function extractHttpStatus(error) {
  if (typeof error.status === 'number') return error.status;
  if (typeof error.httpStatus === 'number') return error.httpStatus;
  if (typeof error.statusCode === 'number') return error.statusCode;
  if (typeof error.response?.status === 'number') return error.response.status;
  return null;
}

function extractNetworkCode(error) {
  if (typeof error.code === 'string' && !/^\d+$/.test(error.code)) {
    return error.code;
  }
  if (typeof error.cause?.code === 'string') return error.cause.code;
  if (typeof error.errno === 'string') return error.errno;
  return null;
}

function extractRetryAfterMs(error) {
  // 1) HTTP `Retry-After` header (seconds, sometimes a date — we only
  //    handle the integer-seconds form Discord actually sends).
  const headerSec = readHeader(error, 'retry-after');
  if (headerSec !== null) {
    const n = Number(headerSec);
    if (Number.isFinite(n) && n >= 0) return Math.round(n * 1000);
  }
  // 2) Discord rate-limit body: `{ retry_after: 1.234 }` in seconds.
  const bodyRetryAfter =
    error.rawError?.retry_after ?? error.retry_after ?? error.body?.retry_after ?? null;
  if (bodyRetryAfter !== null && bodyRetryAfter !== undefined) {
    const n = Number(bodyRetryAfter);
    if (Number.isFinite(n) && n >= 0) return Math.round(n * 1000);
  }
  return null;
}

function readHeader(error, key) {
  const headers = error.headers ?? error.response?.headers ?? error.requestBody?.headers ?? null;
  if (!headers) return null;
  // Headers can be a plain object, a Map, or a Headers instance.
  if (typeof headers.get === 'function') return headers.get(key) ?? null;
  if (typeof headers === 'object') {
    const lower = key.toLowerCase();
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === lower) return v;
    }
  }
  return null;
}

function freezeClassification(obj) {
  return Object.freeze(obj);
}

export const CATEGORY_PERMANENT = 'permanent';
export const CATEGORY_TRANSIENT = 'transient';
export const CATEGORY_UNKNOWN = 'unknown';
