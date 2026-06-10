/**
 * DAM-17: Webhook delivery adapter for the DAM-15 notification framework.
 *
 * Lets any registered notification type fan out to an external HTTP
 * endpoint (Discord webhook, Slack incoming webhook, generic JSON
 * receiver, etc.) without the type having to know anything about HTTP,
 * retries, or audit logging. Same pattern as dmAdapter / channelAdapter —
 * the framework handles the orchestration; the adapter only knows HOW
 * to POST to its surface.
 *
 * Target shape (built by the calling service, passed via
 * `dispatch({ recipient: { webhook: <target> } })`):
 *
 *   {
 *     url:        string,             // required
 *     format?:    'discord' | 'slack' | 'generic',  // default: 'discord'
 *     headers?:   Record<string,string>,            // extra HTTP headers (auth tokens, etc.)
 *     timeoutMs?: number,                           // per-request timeout override
 *     username?:  string,             // Discord webhook display name override
 *     avatarUrl?: string,             // Discord webhook avatar override
 *   }
 *
 * The adapter:
 *   - Builds the JSON body for the chosen format from the message
 *     produced by `type.buildMessage()` (which is Discord-shaped
 *     `{ embeds: [EmbedBuilder] }` — we extract title/desc/footer/color
 *     into the formatter for non-Discord targets).
 *   - POSTs with a per-request timeout (AbortController-driven).
 *   - On non-2xx, throws an error shaped so DAM-15's `classifyError`
 *     routes 4xx → permanent, 5xx/429 → transient. 429 keeps the
 *     `Retry-After` header so DAM-15's retry layer honors it.
 *   - Reports a sanitized endpoint identifier on success — Discord /
 *     Slack webhook URLs contain a SECRET in the path, so we never
 *     persist the full URL into activity_logs.
 */

import {
  formatDiscordPayload,
  formatGenericPayload,
  formatSlackPayload,
} from '../payloadFormatters/index.js';

export const WEBHOOK_ADAPTER_NAME = 'webhook';

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_USER_AGENT = 'Monitoring-Bot/1.0 (+notifications)';
const DEFAULT_FORMAT = 'discord';

export const SUPPORTED_FORMATS = Object.freeze(['discord', 'slack', 'generic']);

/**
 * Pure: sanitize a webhook URL for audit-log persistence. Discord URLs
 * are `/api/webhooks/<id>/<token>` — we keep the ID (useful for
 * grouping/searching) and replace the token with `<token>`. Slack URLs
 * are `/services/T.../B.../<secret>` — we keep the team/bot path
 * structure and replace the trailing secret.
 *
 * Returns `<invalid-url>` on parse failure (so logs never crash on a
 * malformed URL).
 */
export function sanitizeWebhookUrl(url) {
  try {
    const u = new URL(url);
    const host = u.host;
    const segments = u.pathname.split('/').filter(Boolean);
    if (segments.length === 0) return `${host}/`;
    // Replace the LAST path segment with `<token>` since that's almost
    // always the secret bit (Discord webhook token, Slack T+B+token
    // triplet ends with the secret).
    const safeSegments = segments.slice(0, -1);
    safeSegments.push('<token>');
    return `${host}/${safeSegments.join('/')}`;
  } catch {
    return '<invalid-url>';
  }
}

/**
 * Pure: pick the formatter for a target. Falls back to discord on
 * unknown values rather than throwing — keeps misconfigured targets
 * working (worst case the receiver gets a Discord-shaped payload).
 */
function selectFormatter(format) {
  switch (format) {
    case 'slack':
      return formatSlackPayload;
    case 'generic':
      return formatGenericPayload;
    case 'discord':
    default:
      return formatDiscordPayload;
  }
}

/**
 * Pure: build the JSON body to POST. Shared between the adapter and
 * tests — exported so the test suite can assert payload shape without
 * touching the network.
 */
export function buildWebhookBody({ target, message, type, payload }) {
  const formatter = selectFormatter(target?.format);
  return formatter({ message, target, type, payload });
}

/**
 * Internal: fetch with an AbortController-driven timeout. Returns the
 * Response on completion (regardless of status — the caller decides
 * what's a failure). On timeout, throws a transient-classified error.
 *
 * Why not use `fetch`'s `signal` directly from the caller? We need to
 * own the timer because we also need to clear it on resolution to
 * avoid leaked timers across thousands of webhook calls.
 */
async function fetchWithTimeout(url, init, timeoutMs, fetchImpl) {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } catch (err) {
    // AbortError → reshape into a node-style ETIMEDOUT so
    // classifyError recognizes it as transient (network-codes set).
    if (err?.name === 'AbortError') {
      const timeoutErr = new Error(`Webhook request timed out after ${timeoutMs}ms`);
      timeoutErr.code = 'ETIMEDOUT';
      timeoutErr.cause = err;
      throw timeoutErr;
    }
    throw err;
  } finally {
    clearTimeout(id);
  }
}

/**
 * Internal: parse the `Headers` instance into a plain object the
 * audit-row writer can store. We only keep a handful of useful fields
 * (status text, `Retry-After`, request-id-like headers); the full
 * header bag is a security smell to persist.
 */
function captureUsefulHeaders(headers) {
  if (!headers || typeof headers.get !== 'function') return {};
  const out = {};
  const wanted = ['retry-after', 'x-request-id', 'x-discord-trace', 'x-rate-limit-reset'];
  for (const name of wanted) {
    const v = headers.get(name);
    if (v !== null && v !== undefined) out[name] = v;
  }
  return out;
}

/**
 * The webhook adapter. Conforms to the DAM-15 adapter contract:
 *   - name / category
 *   - canDeliver(target)
 *   - deliver(target, message, ctx?) → result or throws
 *   - describe(target) (logging hint)
 */
export function createWebhookAdapter({
  defaultTimeoutMs = DEFAULT_TIMEOUT_MS,
  defaultUserAgent = DEFAULT_USER_AGENT,
  defaultFormat = DEFAULT_FORMAT,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (typeof fetchImpl !== 'function') {
    throw new TypeError(
      'webhookAdapter requires a `fetch` implementation. Node >= 18 ships one globally.',
    );
  }

  return Object.freeze({
    name: WEBHOOK_ADAPTER_NAME,
    category: 'external',

    /**
     * True iff `target` looks like something we can POST to. Accepts
     * the bare URL or an envelope. Empty / non-string URL → false.
     */
    canDeliver(target) {
      if (typeof target === 'string') return /^https?:\/\//i.test(target);
      const url = target?.url;
      return typeof url === 'string' && /^https?:\/\//i.test(url);
    },

    async deliver(target, message, ctx = {}) {
      const normalized = typeof target === 'string' ? { url: target } : target;
      const url = normalized?.url;
      if (!url || typeof url !== 'string') {
        const err = new Error('webhookAdapter: target.url is required');
        err.code = 'INVALID_TARGET';
        throw err;
      }
      const format = normalized.format ?? defaultFormat;

      const body = buildWebhookBody({
        target: normalized,
        message,
        type: ctx.type ?? null,
        payload: ctx.payload ?? null,
      });

      const timeoutMs = Math.max(
        100,
        Number.isFinite(normalized.timeoutMs) ? normalized.timeoutMs : defaultTimeoutMs,
      );

      const headers = {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': defaultUserAgent,
        ...(normalized.headers ?? {}),
      };

      const init = {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      };

      // Network-layer failures (and our reshaped timeout) propagate
      // unchanged — DAM-15 classifyError already understands them.
      const res = await fetchWithTimeout(url, init, timeoutMs, fetchImpl);

      // Discord / Slack / most generic webhook receivers return 2xx on
      // accepted. Anything else is an error — shape it so DAM-15's
      // classifyError can decide retryable vs permanent.
      if (!res.ok) {
        const err = new Error(`Webhook returned HTTP ${res.status} ${res.statusText ?? ''}`.trim());
        err.status = res.status;
        err.headers = res.headers; // gives classifyError access to Retry-After
        // Read body text best-effort for the audit row — capped so a
        // chatty error page can't bloat metadata. Failure to read is
        // non-fatal; we still throw with the status info.
        try {
          const text = await res.text();
          err.responseBody = text ? text.slice(0, 500) : null;
        } catch {
          err.responseBody = null;
        }
        throw err;
      }

      // 2xx — best-effort metadata collection. Discord returns `{id}`
      // for the created message; Slack returns plain `ok` text. Either
      // way the audit row gets `messageId` when available.
      let responseMessageId = null;
      const contentType = res.headers?.get?.('content-type') ?? '';
      if (contentType.includes('application/json')) {
        try {
          const json = await res.json();
          responseMessageId = json?.id ?? null;
        } catch {
          // Not JSON or empty → leave responseMessageId null.
        }
      }

      const sanitized = sanitizeWebhookUrl(url);
      return {
        messageId: responseMessageId,
        channelId: sanitized, // reuse channelId field so existing audit shape stays consistent
        metadata: {
          endpoint: sanitized,
          format,
          httpStatus: res.status,
          responseHeaders: captureUsefulHeaders(res.headers),
        },
      };
    },

    describe(target) {
      const url = typeof target === 'string' ? target : target?.url;
      if (!url) return 'webhook:<unknown>';
      return `webhook:${sanitizeWebhookUrl(url)}`;
    },
  });
}

// Default instance — registered by `src/notifications/index.js` at boot.
// Tests construct their own via `createWebhookAdapter({ fetchImpl })`.
export const webhookAdapter = createWebhookAdapter();
