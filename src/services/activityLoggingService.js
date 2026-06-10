/**
 * DAM-22: Activity Logging Service.
 *
 * Centralises the four high-volume audit-row classes the bot writes
 * to `activity_logs`:
 *
 *   1. Status transitions (presence_update) — DAM-4/5
 *   2. Idle events (idle_timeout) — DAM-7
 *   3. Application launches (activity_started) — DAM-12
 *   4. Offline events — a sub-case of (1), kept here for AC parity
 *
 * Three storage optimizations layered on top of plain ActivityLog
 * writes:
 *
 *   a. **TTL retention** — the `timestamp_ttl` index (created by
 *      migration 14) auto-deletes rows older than
 *      `config.activityLogging.retentionDays`. The service exposes
 *      `applyRetentionPolicy()` for runtime re-tuning without a
 *      restart of Mongo (issues a `collMod` to update
 *      expireAfterSeconds in place).
 *
 *   b. **Write batching** — when `config.activityLogging.batchingEnabled`,
 *      the service buffers writes in memory and flushes them via
 *      `insertMany` either on a timer or when the buffer hits
 *      `maxBatchSize`. On shutdown the buffer is drained synchronously.
 *      When batching is OFF, every call is a direct `create()` —
 *      identical behavior to the pre-DAM-22 code paths.
 *
 *   c. **Sampling** — when `config.activityLogging.samplingEnabled`,
 *      the service drops a fraction (`samplingDropRatio`) of
 *      `presence_update` rows for users with monitoringLevel='low'.
 *      Other event types are never sampled (they're too low-volume
 *      and too important).
 *
 * Plus metadata pruning (drops null/undefined/empty-string keys
 * before write — meaningful in a high-cardinality collection).
 *
 * Backward compatibility: existing direct `ActivityLog.create()`
 * callsites continue to work unchanged. The recommended pattern for
 * new code is to go through this service.
 */

import { ActivityLog, pruneMetadata } from '../database/models/index.js';
import { config } from '../config/index.js';
import { logger as defaultLogger } from '../utils/logger.js';

const TTL_INDEX_NAME = 'timestamp_ttl';

/**
 * Type registry. Keeps the mapping between the AC's named event
 * classes and the underlying activity_logs `activityType` field in
 * one place — typed methods read these instead of inlining strings.
 */
export const ACTIVITY_LOG_TYPES = Object.freeze({
  PRESENCE_UPDATE: 'presence_update',
  IDLE_TIMEOUT: 'idle_timeout',
  ACTIVITY_STARTED: 'activity_started',
  ACTIVITY_ENDED: 'activity_ended',
});

export class ActivityLoggingService {
  constructor({
    activityLogModel = ActivityLog,
    options = config.activityLogging,
    log = defaultLogger,
    // `random` injectable so sampling tests aren't flaky.
    random = Math.random,
    // `now` injectable for deterministic batch tests.
    now = () => Date.now(),
  } = {}) {
    this.Model = activityLogModel;
    this.options = options;
    this.logger = log;
    this.random = random;
    this.now = now;
    // In-memory batch buffer. Always present, but only used when
    // batching is enabled — otherwise writes go straight through.
    this._buffer = [];
    this._flushTimer = null;
    // Tracks the latest in-flight flush so `flush()` callers (and
    // dispose) can await any background auto-flush that was kicked
    // off by hitting `maxBatchSize`. Without this, tests racing
    // immediately after an auto-flush trigger see an empty buffer
    // but unfinished writes. Always either null or a Promise.
    this._pendingFlush = null;
    // Stats — useful for ops endpoints + tests; cheap to maintain.
    this.stats = {
      written: 0,
      buffered: 0,
      flushes: 0,
      sampled: 0,
      errors: 0,
    };
  }

  // ── Typed write methods (AC tasks 1-4) ───────────────────────────────────

  /**
   * Log a presence transition (online/idle/dnd/offline). The
   * `currentStatus` is what the user transitioned TO; `previousStatus`
   * is what they were just before. Sampling, when enabled, drops a
   * fraction of these for low-priority users.
   *
   * `monitoringLevel` is the user's level at the time of the
   * transition (callers pass it from their UserMonitoring lookup);
   * null/undefined skips the sampling gate (we err on the side of
   * keeping the row).
   */
  async logStatusTransition({
    discordUserId,
    guildId,
    previousStatus,
    currentStatus,
    monitoringLevel = null,
    timestamp = new Date(),
    metadata = {},
    content = null,
  } = {}) {
    if (!discordUserId || !guildId || !currentStatus) {
      this.logger.warn('activityLoggingService.logStatusTransition: missing required fields');
      return null;
    }

    // Sampling — only applied to presence_update rows for low-level users.
    if (this._shouldSample(monitoringLevel)) {
      this.stats.sampled += 1;
      return null;
    }

    return this._write({
      activityType: ACTIVITY_LOG_TYPES.PRESENCE_UPDATE,
      discordUserId,
      guildId,
      content: content ?? `Status changed: ${previousStatus ?? 'unknown'} -> ${currentStatus}`,
      metadata: {
        previousStatus,
        currentStatus,
        ...metadata,
      },
      timestamp,
    });
  }

  /**
   * Log an idle timeout fire (DAM-7's "idle_timeout" event). One row
   * per idle session — repeats DON'T re-emit this (the reminder
   * service handles those via dm_reminder_sent rows). Never sampled.
   */
  async logIdleTimeout({
    discordUserId,
    guildId,
    timeoutMs,
    idleSince,
    idleForMs,
    timestamp = new Date(),
    metadata = {},
    content = null,
  } = {}) {
    if (!discordUserId || !guildId) {
      this.logger.warn('activityLoggingService.logIdleTimeout: missing required fields');
      return null;
    }
    return this._write({
      activityType: ACTIVITY_LOG_TYPES.IDLE_TIMEOUT,
      discordUserId,
      guildId,
      content: content ?? `Idle timeout fired (${Math.round((timeoutMs ?? 0) / 1000)}s threshold)`,
      metadata: {
        timeoutMs,
        idleSince,
        idleForMs,
        ...metadata,
      },
      timestamp,
    });
  }

  /**
   * Log an application launch (DAM-12's "activity_started" event).
   * Never sampled — these are the headline events the bot was built
   * to track. The launch summary object is stored verbatim in
   * metadata for downstream consumers (alertService, dashboards).
   */
  async logAppLaunch({
    discordUserId,
    guildId,
    applicationKey,
    applicationId,
    applicationName,
    applicationType,
    sessionId = null,
    startedAt = new Date(),
    timestamp = new Date(),
    metadata = {},
    content = null,
  } = {}) {
    if (!discordUserId || !guildId || !applicationKey) {
      this.logger.warn('activityLoggingService.logAppLaunch: missing required fields');
      return null;
    }
    return this._write({
      activityType: ACTIVITY_LOG_TYPES.ACTIVITY_STARTED,
      discordUserId,
      guildId,
      content: content ?? `Started ${applicationName ?? applicationKey}`,
      metadata: {
        applicationKey,
        applicationId,
        applicationName,
        applicationType,
        sessionId,
        startedAt,
        ...metadata,
      },
      timestamp,
    });
  }

  /**
   * Convenience wrapper for offline transitions — same row shape as
   * `logStatusTransition` but with an asserted `currentStatus='offline'`.
   * Kept as a separate method because the AC calls it out explicitly,
   * and because some callers want a typed entry point for "user went
   * offline" without having to reason about transition semantics.
   */
  async logOffline({ discordUserId, guildId, previousStatus = null, ...rest } = {}) {
    return this.logStatusTransition({
      discordUserId,
      guildId,
      previousStatus,
      currentStatus: 'offline',
      ...rest,
    });
  }

  // ── General-purpose escape hatch ────────────────────────────────────────

  /**
   * Write an arbitrary activity_logs row. The escape hatch for event
   * types not covered by the typed methods above (member_join,
   * dm_reminder_sent, app_alert_sent, ...). Same batching, sampling
   * (off — we only sample presence_update), and pruning rules apply.
   */
  async logEvent({
    activityType,
    discordUserId,
    guildId,
    channelId = null,
    channelName = null,
    content = '',
    metadata = {},
    timestamp = new Date(),
  } = {}) {
    if (!activityType || !discordUserId || !guildId) {
      this.logger.warn('activityLoggingService.logEvent: missing required fields');
      return null;
    }
    return this._write({
      activityType,
      discordUserId,
      guildId,
      channelId,
      channelName,
      content,
      metadata,
      timestamp,
    });
  }

  /**
   * Bulk-write a list of pre-built event objects via insertMany.
   * Used by callers that already have a batch ready (e.g. a periodic
   * digest job). Bypasses the in-service buffer — there's no point
   * routing a pre-batched payload through batching again.
   */
  async logEventBatch(events) {
    if (!Array.isArray(events) || events.length === 0) return [];
    const docs = events.map((e) => this._shapeRow(e)).filter(Boolean);
    if (docs.length === 0) return [];
    try {
      const result = await this.Model.insertMany(docs, { ordered: false });
      this.stats.written += result.length;
      return result;
    } catch (err) {
      this.stats.errors += 1;
      this.logger.error('activityLoggingService.logEventBatch failed', err);
      return [];
    }
  }

  // ── Batch / flush API ───────────────────────────────────────────────────

  /**
   * Force-flush any buffered rows. Called by `dispose()` on shutdown
   * and exposed for tests + ops scripts that want to ensure all
   * writes have landed (e.g. before snapshotting the collection).
   * Returns the number of rows flushed in THIS call (excludes any
   * in-flight flush from a prior auto-trigger — that returned its
   * own count when it ran).
   *
   * If a background auto-flush is currently running, we await it
   * before starting our own flush — this is what tests rely on to
   * deterministically wait for "everything that has been buffered
   * up to now" to land in Mongo.
   */
  async flush() {
    // Drain any in-flight auto-flush first so its rows are visible
    // by the time we return.
    if (this._pendingFlush) {
      try {
        await this._pendingFlush;
      } catch {
        // Errors are already logged by the originating flush —
        // don't double-log here.
      }
    }
    if (this._buffer.length === 0) return 0;
    return this._doFlush();
  }

  /**
   * Internal: perform a single flush cycle (splice buffer → insertMany).
   * Sets `_pendingFlush` so concurrent calls await this one.
   */
  async _doFlush() {
    const batch = this._buffer.splice(0, this._buffer.length);
    const work = (async () => {
      try {
        const result = await this.Model.insertMany(batch, { ordered: false });
        this.stats.flushes += 1;
        this.stats.written += result.length;
        return result.length;
      } catch (err) {
        this.stats.errors += 1;
        this.logger.error('activityLoggingService.flush failed', err);
        // Put back the rows so callers can retry. Yes, this means a
        // misbehaving Mongo can balloon the buffer — bounded by the
        // max-batch-size check in `_write` which forces a flush before
        // accepting new rows.
        this._buffer.unshift(...batch);
        return 0;
      } finally {
        this._pendingFlush = null;
      }
    })();
    this._pendingFlush = work;
    return work;
  }

  /**
   * Apply / re-apply the TTL retention policy by issuing a `collMod`
   * to update the existing `timestamp_ttl` index's expireAfterSeconds.
   * Called at boot (via `init()`) and exposed as a public method so
   * an admin command (or operator script) can re-tune retention
   * without dropping + recreating the index.
   *
   * `retentionDays` defaults to the configured value. Pass an
   * explicit number to override (e.g. for a one-off `0=disable`
   * tweak from an ops shell).
   */
  async applyRetentionPolicy({ retentionDays = null } = {}) {
    const days = retentionDays ?? this.options.retentionDays;
    const expireAfterSeconds = Math.max(0, Math.floor((days ?? 0) * 86400));
    // collMod returns success even when the value is already what we
    // want, so this is safe to call on every boot.
    try {
      const db = this.Model.collection?.conn?.db ?? this.Model.db?.db;
      if (!db) {
        this.logger.warn(
          'activityLoggingService.applyRetentionPolicy: no db handle on model; skipping.',
        );
        return false;
      }
      await db.command({
        collMod: this.Model.collection.collectionName,
        index: {
          name: TTL_INDEX_NAME,
          expireAfterSeconds,
        },
      });
      this.logger.info(
        `activity_logs TTL retention set: ${days}d (expireAfterSeconds=${expireAfterSeconds}).`,
      );
      return true;
    } catch (err) {
      // The TTL index might not exist yet (e.g. test setup where
      // mongoose just created the placeholder index this very
      // session). That's fine — Mongoose's createIndexes will have
      // set the placeholder expireAfterSeconds=0; we'll converge
      // on the right value the next time this method runs after a
      // migration applies the right value.
      this.logger.warn('activityLoggingService.applyRetentionPolicy: collMod failed', err.message);
      return false;
    }
  }

  /**
   * Set up the in-service flush timer (if batching is enabled) and
   * apply retention. Idempotent — safe to call twice.
   */
  async init() {
    if (this.options.batchingEnabled && !this._flushTimer) {
      this._flushTimer = setInterval(() => {
        this.flush().catch((err) =>
          this.logger.error('activityLoggingService periodic flush failed', err),
        );
      }, this.options.flushIntervalMs ?? 5_000);
      // `unref()` lets the process exit even with the timer pending —
      // important so the bot can shut down cleanly without us having
      // to remember to clearInterval.
      if (typeof this._flushTimer.unref === 'function') this._flushTimer.unref();
    }
    await this.applyRetentionPolicy();
  }

  /**
   * Drain the buffer and stop the timer. Called on graceful shutdown
   * from `src/index.js`. Returns the number of rows flushed.
   */
  async dispose() {
    if (this._flushTimer) {
      clearInterval(this._flushTimer);
      this._flushTimer = null;
    }
    return this.flush();
  }

  // ── Internals ───────────────────────────────────────────────────────────

  _shapeRow({
    activityType,
    discordUserId,
    guildId,
    channelId = null,
    channelName = null,
    content = '',
    metadata = {},
    timestamp = new Date(),
  } = {}) {
    if (!activityType || !discordUserId || !guildId) return null;
    return {
      activityType,
      discordUserId,
      guildId,
      channelId,
      channelName,
      content: content ?? '',
      // Metadata pruning — drops null/undefined/empty-string keys so
      // BSON storage is tight. Doesn't recurse; nested structured
      // data is passed through intact.
      metadata: pruneMetadata(metadata),
      timestamp,
    };
  }

  /**
   * Write a single row. When batching is OFF, this hits Mongo
   * immediately; when ON, it appends to the buffer and triggers a
   * flush if we've crossed the size threshold.
   */
  async _write(row) {
    const doc = this._shapeRow(row);
    if (!doc) return null;

    if (this.options.batchingEnabled) {
      this._buffer.push(doc);
      this.stats.buffered += 1;
      if (this._buffer.length >= (this.options.maxBatchSize ?? 100)) {
        // Async fire-and-forget at the caller's call site — but
        // `_pendingFlush` exposes the in-flight promise so `flush()`
        // and `dispose()` can deterministically await it. From the
        // CALLER's perspective the row is accepted immediately; the
        // actual write is deferred.
        this._doFlush().catch(() => {});
      }
      return doc; // Plain object — same shape callers get from .lean()
    }

    try {
      const created = await this.Model.create(doc);
      this.stats.written += 1;
      return created;
    } catch (err) {
      this.stats.errors += 1;
      this.logger.error(`activityLoggingService write (${doc.activityType}) failed`, err);
      return null;
    }
  }

  /**
   * Sampling gate. Returns true ONLY for `presence_update`-eligible
   * callers (decided by the caller — only `logStatusTransition`
   * invokes this) when:
   *   - sampling is enabled in config
   *   - the user's monitoringLevel is 'low'
   *   - a random draw falls below the drop ratio
   */
  _shouldSample(monitoringLevel) {
    if (!this.options.samplingEnabled) return false;
    if (monitoringLevel !== 'low') return false;
    const ratio = this.options.samplingDropRatio ?? 0.75;
    if (ratio <= 0) return false;
    if (ratio >= 1) return true;
    return this.random() < ratio;
  }
}

// ── Singleton wiring ────────────────────────────────────────────────────────

let singleton = null;

export function getActivityLoggingService() {
  if (!singleton) singleton = new ActivityLoggingService();
  return singleton;
}

export function resetActivityLoggingServiceSingleton() {
  singleton = null;
}
