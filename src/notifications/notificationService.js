import { config } from '../config/index.js';
import { logger as defaultLogger } from '../utils/logger.js';
import { ActivityLog } from '../database/models/index.js';
import { classifyError, isUnreachableUserError } from './errors.js';
import { DEFAULT_RETRY_OPTIONS, deliverWithRetry } from './retry.js';

/**
 * DAM-15: Notification framework orchestrator.
 *
 * Responsibilities:
 *   1. Registry of NOTIFICATION TYPES (idle_reminder, app_launch, …).
 *      A type defines how to render its content, which adapters it
 *      defaults to, and what audit row types it writes.
 *   2. Registry of DELIVERY ADAPTERS (dm, channel, …). An adapter
 *      knows how to send a payload to its surface and nothing else.
 *   3. The `dispatch(...)` entry point — wires a type's message to
 *      each enabled adapter, with retry, returning an aggregated
 *      per-surface result.
 *   4. Audit-log persistence — every attempted delivery (delivered or
 *      failed after retries) lands in `activity_logs` with the type's
 *      configured activityType + a uniform metadata shape.
 *
 * What this class DOES NOT do:
 *   - Decide WHETHER to send (preferences, dedup, opt-outs).
 *     Those live in the calling service (alertService, reminderService).
 *   - Resolve high-level targets (user lookups, channel lookups).
 *     The caller passes already-resolved `recipient` objects so we can
 *     test the framework with plain fakes — no Discord client needed.
 *   - Write 'skipped' audit rows. Skipping is a service-level decision;
 *     this layer only audits what it *attempted*.
 */

/**
 * Shape of a registered notification type:
 *
 *   {
 *     key:             'app_launch',
 *     defaultAdapters: ['channel', 'dm'],
 *     auditTypes:      { sent: 'app_alert_sent', failed: 'app_alert_failed' },
 *     buildMessage(payload, adapterName, ctx) → { embeds: [...] } |
 *                                                   { content, embeds }
 *     buildAuditMetadata(payload, adapterName, ctx) → object
 *   }
 *
 * Both build* fns are PURE — they take payload + adapter + ctx and
 * return data. No I/O.
 */

const REQUIRED_TYPE_FIELDS = ['key', 'defaultAdapters', 'auditTypes', 'buildMessage'];

export class NotificationService {
  constructor({
    activityLogModel = ActivityLog,
    retryOptions = config?.notifications?.retry ?? DEFAULT_RETRY_OPTIONS,
    log = defaultLogger,
  } = {}) {
    this.ActivityLog = activityLogModel;
    this.retryOptions = { ...DEFAULT_RETRY_OPTIONS, ...retryOptions };
    this.logger = log;

    /** @type {Map<string, object>} */
    this._types = new Map();
    /** @type {Map<string, object>} */
    this._adapters = new Map();
  }

  // ── Registry ──────────────────────────────────────────────────────────────

  registerAdapter(adapter) {
    if (!adapter?.name || typeof adapter.name !== 'string') {
      throw new TypeError('registerAdapter: adapter must have a string `name`');
    }
    if (typeof adapter.deliver !== 'function') {
      throw new TypeError(`registerAdapter[${adapter.name}]: must implement deliver()`);
    }
    if (typeof adapter.canDeliver !== 'function') {
      throw new TypeError(`registerAdapter[${adapter.name}]: must implement canDeliver()`);
    }
    this._adapters.set(adapter.name, adapter);
  }

  hasAdapter(name) {
    return this._adapters.has(name);
  }

  getAdapter(name) {
    return this._adapters.get(name) ?? null;
  }

  /**
   * Register a notification type. Returns the type definition for
   * fluent chaining. Re-registering the same key REPLACES the
   * previous definition — convenient for tests, harmless in prod
   * because each type lives in exactly one module that registers it
   * once on import.
   */
  registerType(typeDef) {
    if (!typeDef || typeof typeDef !== 'object') {
      throw new TypeError('registerType: typeDef must be an object');
    }
    for (const field of REQUIRED_TYPE_FIELDS) {
      if (!typeDef[field]) {
        throw new TypeError(`registerType[${typeDef.key ?? '?'}]: missing field "${field}"`);
      }
    }
    if (!Array.isArray(typeDef.defaultAdapters) || typeDef.defaultAdapters.length === 0) {
      throw new TypeError(
        `registerType[${typeDef.key}]: defaultAdapters must be a non-empty array`,
      );
    }
    if (typeof typeDef.buildMessage !== 'function') {
      throw new TypeError(`registerType[${typeDef.key}]: buildMessage must be a function`);
    }
    if (!typeDef.auditTypes?.sent || !typeDef.auditTypes?.failed) {
      throw new TypeError(`registerType[${typeDef.key}]: auditTypes must include { sent, failed }`);
    }
    this._types.set(typeDef.key, typeDef);
    return typeDef;
  }

  hasType(key) {
    return this._types.has(key);
  }

  getType(key) {
    return this._types.get(key) ?? null;
  }

  listTypes() {
    return Array.from(this._types.keys());
  }

  // ── Dispatch ──────────────────────────────────────────────────────────────

  /**
   * Send a notification.
   *
   *   notificationService.dispatch({
   *     type:        'app_launch',
   *     payload:     { summary, vars, sessionId },
   *     recipient:   { channel: <Channel>, dm: <User> },  // per-adapter
   *     routing:     { adapters: ['channel', 'dm'] },     // override defaults
   *     correlation: { discordUserId, guildId, sessionId },
   *     timestamp:   new Date(),
   *     retryOptions: { maxAttempts: 1 },                 // optional per-dispatch
   *   })
   *
   * Returns:
   *   {
   *     dispatched: true,                  // we tried at least one adapter
   *     anySent:    true,                   // at least one surface delivered
   *     totalAttempts: 3,                   // sum of all attempts across surfaces
   *     surfaces: {
   *       channel: { attempted, delivered, attempts, classification?, messageId?, channelId?, retried },
   *       dm:      { ... },
   *     },
   *   }
   *
   * When `recipient[adapter]` is missing or `canDeliver()` returns
   * false, that surface is recorded as `attempted=false` (and skipped
   * — no audit row, no retries).
   */
  async dispatch({
    type,
    payload,
    recipient = {},
    routing = null,
    correlation = {},
    timestamp = new Date(),
    retryOptions = null,
    context = {},
  }) {
    if (!type || typeof type !== 'string') {
      throw new TypeError('dispatch: `type` is required');
    }
    const typeDef = this._types.get(type);
    if (!typeDef) {
      const known = this.listTypes();
      throw new Error(
        `dispatch: unknown notification type "${type}". Registered: [${known.join(', ')}]`,
      );
    }

    const adapterNames = routing?.adapters ?? typeDef.defaultAdapters;
    if (!Array.isArray(adapterNames) || adapterNames.length === 0) {
      throw new Error(`dispatch[${type}]: no adapters resolved for routing`);
    }

    const effectiveRetry = { ...this.retryOptions, ...(retryOptions ?? {}) };

    // Build all the per-surface work upfront, then run them in parallel.
    // Parallelism is important: a slow rate-limited channel surface
    // shouldn't block the DM surface, and vice versa.
    const tasks = adapterNames.map((adapterName) =>
      this._dispatchSingleSurface({
        typeDef,
        adapterName,
        payload,
        target: recipient?.[adapterName],
        correlation,
        timestamp,
        retryOptions: effectiveRetry,
        context,
      }),
    );

    const settled = await Promise.allSettled(tasks);

    const surfaces = {};
    let totalAttempts = 0;
    let anySent = false;
    for (let i = 0; i < adapterNames.length; i += 1) {
      const name = adapterNames[i];
      const outcome = settled[i];
      if (outcome.status === 'fulfilled') {
        surfaces[name] = outcome.value;
        totalAttempts += outcome.value.attempts ?? 0;
        if (outcome.value.delivered) anySent = true;
      } else {
        // _dispatchSingleSurface catches everything internally — getting
        // here is a programmer error (e.g. a bad audit-log write). Log,
        // don't propagate.
        this.logger.error(
          `notificationService.dispatch: surface "${name}" threw unexpectedly`,
          outcome.reason,
        );
        surfaces[name] = {
          attempted: true,
          delivered: false,
          attempts: 0,
          reason: 'internal-error',
          error: outcome.reason,
        };
      }
    }

    return {
      dispatched: true,
      type,
      anySent,
      totalAttempts,
      surfaces,
    };
  }

  // ── internals ─────────────────────────────────────────────────────────────

  async _dispatchSingleSurface({
    typeDef,
    adapterName,
    payload,
    target,
    correlation,
    timestamp,
    retryOptions,
    context,
  }) {
    const adapter = this._adapters.get(adapterName);
    if (!adapter) {
      // Misconfiguration — log and skip. Don't write an audit row: this
      // isn't a delivery failure, it's a config bug.
      this.logger.error(
        `notificationService.dispatch[${typeDef.key}]: adapter "${adapterName}" not registered`,
      );
      return {
        attempted: false,
        delivered: false,
        attempts: 0,
        reason: 'adapter-not-registered',
        adapter: adapterName,
      };
    }

    if (!adapter.canDeliver(target)) {
      this.logger.debug?.(
        `notificationService.dispatch[${typeDef.key}]: adapter "${adapterName}" ` +
          `cannot deliver to target ${adapter.describe?.(target) ?? '<unknown>'} — skipping`,
      );
      return {
        attempted: false,
        delivered: false,
        attempts: 0,
        reason: 'no-target',
        adapter: adapterName,
      };
    }

    const ctx = { adapter, correlation, timestamp, ...context };
    let message;
    try {
      message = typeDef.buildMessage(payload, adapterName, ctx);
    } catch (buildErr) {
      this.logger.error(
        `notificationService.dispatch[${typeDef.key}]: buildMessage threw`,
        buildErr,
      );
      await this._writeAudit({
        typeDef,
        adapterName,
        outcome: 'failed',
        payload,
        target,
        correlation,
        timestamp,
        deliveryResult: null,
        classification: null,
        reason: 'build-message-failed',
        errorMessage: buildErr?.message ?? String(buildErr),
        context: ctx,
      });
      return {
        attempted: true,
        delivered: false,
        attempts: 0,
        reason: 'build-message-failed',
        adapter: adapterName,
        error: buildErr,
      };
    }

    const attemptLog = [];
    const retryResult = await deliverWithRetry({
      deliver: () => adapter.deliver(target, message),
      options: retryOptions,
      classify: classifyError,
      onAttempt: (event) => attemptLog.push(event),
      log: this.logger,
    });

    if (retryResult.delivered) {
      await this._writeAudit({
        typeDef,
        adapterName,
        outcome: 'sent',
        payload,
        target,
        correlation,
        timestamp,
        deliveryResult: retryResult.result,
        message,
        attempts: retryResult.attempts,
        retried: retryResult.attempts > 1,
        attemptLog,
        context: ctx,
      });
      this.logger.info(
        `Notification sent: type=${typeDef.key} surface=${adapterName} ` +
          `user=${correlation?.discordUserId ?? '?'} attempts=${retryResult.attempts}`,
      );
      return {
        attempted: true,
        delivered: true,
        attempts: retryResult.attempts,
        retried: retryResult.attempts > 1,
        messageId: retryResult.result?.messageId ?? null,
        channelId: retryResult.result?.channelId ?? null,
        adapter: adapterName,
      };
    }

    // Failure after retries.
    const classification = retryResult.classification ?? classifyError(retryResult.error);
    const unreachable = isUnreachableUserError(classification);

    await this._writeAudit({
      typeDef,
      adapterName,
      outcome: 'failed',
      payload,
      target,
      correlation,
      timestamp,
      deliveryResult: null,
      message,
      attempts: retryResult.attempts,
      retried: retryResult.attempts > 1,
      classification,
      unreachable,
      errorMessage: retryResult.error?.message ?? 'unknown error',
      attemptLog,
      context: ctx,
    });

    if (unreachable) {
      this.logger.warn(
        `Notification skipped (unreachable): type=${typeDef.key} ` +
          `surface=${adapterName} user=${correlation?.discordUserId ?? '?'} ` +
          `reason=${classification.reason} attempts=${retryResult.attempts}`,
      );
    } else {
      this.logger.error(
        `Notification failed: type=${typeDef.key} surface=${adapterName} ` +
          `user=${correlation?.discordUserId ?? '?'} ` +
          `reason=${classification.reason} attempts=${retryResult.attempts}`,
        retryResult.error,
      );
    }

    return {
      attempted: true,
      delivered: false,
      attempts: retryResult.attempts,
      retried: retryResult.attempts > 1,
      classification,
      unreachable,
      reason: classification.reason,
      adapter: adapterName,
      error: retryResult.error,
    };
  }

  async _writeAudit({
    typeDef,
    adapterName,
    outcome, // 'sent' | 'failed'
    payload,
    target: _target, // signature-only — types use payload, not target
    correlation,
    timestamp,
    deliveryResult = null,
    message = null,
    attempts = 0,
    retried = false,
    classification = null,
    unreachable = null,
    errorMessage = null,
    reason = null,
    attemptLog = null,
    context = {},
  }) {
    const activityType = outcome === 'sent' ? typeDef.auditTypes.sent : typeDef.auditTypes.failed;
    const ctx = { adapter: this._adapters.get(adapterName), correlation, timestamp, ...context };

    // Type-specific metadata (e.g. applicationKey for app_launch).
    let typeMeta = {};
    if (typeof typeDef.buildAuditMetadata === 'function') {
      try {
        typeMeta = typeDef.buildAuditMetadata(payload, adapterName, ctx) ?? {};
      } catch (metaErr) {
        this.logger.warn(
          `notificationService: buildAuditMetadata threw for ${typeDef.key}/${adapterName}`,
          metaErr,
        );
      }
    }

    // Framework-uniform metadata. Last writer (typeMeta) wins on conflict —
    // intentional, so types can override e.g. `channelId` if they have a
    // canonical value distinct from the delivery channel.
    //
    // Correlation fields beyond discordUserId/guildId (which live in
    // top-level activity_log columns) are merged into metadata so
    // tracing IDs like sessionId/traceId propagate without each type
    // having to remember to include them in buildAuditMetadata.
    const embed = pickEmbed(message);
    const correlationExtras = {};
    if (correlation && typeof correlation === 'object') {
      for (const [k, v] of Object.entries(correlation)) {
        if (k === 'discordUserId' || k === 'guildId') continue;
        if (v !== undefined) correlationExtras[k] = v;
      }
    }
    // DAM-17: adapters may return a `metadata` sub-object on their
    // delivery result with surface-specific fields (e.g. the webhook
    // adapter records the sanitized endpoint host and the HTTP status).
    // We merge it BEFORE typeMeta so type-specific fields can still
    // override on conflict — same precedence rule as the rest of the
    // builder.
    const deliveryExtras =
      deliveryResult?.metadata && typeof deliveryResult.metadata === 'object'
        ? deliveryResult.metadata
        : {};
    const metadata = {
      surface: adapterName,
      attempts,
      retried,
      title: embed?.title ?? null,
      body: embed?.description ?? null,
      footer: embed?.footer?.text ?? null,
      messageId: deliveryResult?.messageId ?? null,
      channelId: deliveryResult?.channelId ?? null,
      ...deliveryExtras,
      ...correlationExtras,
      ...(classification
        ? {
            errorCode: classification.code,
            httpStatus: classification.status,
            networkCode: classification.networkCode,
            unreachable: Boolean(unreachable),
            reason: classification.reason,
          }
        : {}),
      ...(reason ? { reason } : {}),
      ...(errorMessage ? { errorMessage } : {}),
      ...(attemptLog
        ? {
            attemptHistory: attemptLog.map((e) => ({
              attempt: e.attempt,
              ok: e.ok,
              reason: e.classification?.reason ?? null,
              delayBeforeMs: e.delayBeforeMs ?? 0,
            })),
          }
        : {}),
      ...typeMeta,
    };

    try {
      await this.ActivityLog.create({
        discordUserId: correlation?.discordUserId ?? null,
        guildId: correlation?.guildId ?? null,
        activityType,
        channelId: metadata.channelId ?? null,
        channelName: null,
        content: (metadata.title ?? '').toString().slice(0, 4000),
        metadata,
        timestamp: timestamp ?? new Date(),
      });
    } catch (writeErr) {
      // Audit failure must not crash dispatch — it's already a non-fatal
      // path. Log loudly so an admin can investigate the audit-log
      // collection itself.
      this.logger.error(`notificationService: failed to write ${activityType} audit row`, writeErr);
    }
  }
}

function pickEmbed(message) {
  if (!message) return null;
  const embeds = message.embeds;
  if (!Array.isArray(embeds) || embeds.length === 0) return null;
  const first = embeds[0];
  // EmbedBuilder exposes `.data` with the raw fields; raw objects have
  // them at top level. Handle both.
  return first?.data ?? first;
}
