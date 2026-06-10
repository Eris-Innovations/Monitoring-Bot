import { config } from '../config/index.js';
import { logger } from '../utils/logger.js';
import { AppActivityRecord, AppSession } from '../database/models/index.js';
import { getAlertService } from './alertService.js';

/**
 * DAM-12: per-launch session tracking + per-app aggregates.
 *
 * Drives two collections:
 *   - app_sessions          — one row per launch, completed at close
 *   - app_activity_records  — per-(user, guild, app) rollup (sessionCount,
 *                             totalDurationMs, longestSessionMs, currently
 *                             active flag)
 *
 * Lives downstream of `ActivityTracker`: receives `{ started, ended }`
 * activity summaries that have already passed the activity-level filters,
 * applies its own per-type filter (`config.appSessions.trackTypes`), and
 * commits all writes atomically per session.
 */

const DEFAULT_OPTIONS = {
  enabled: true,
  trackTypes: ['playing'],
  dedupOpen: true,
  autocloseStaleMs: 0,
};

/** Pure: returns true iff `appSessions.trackTypes` permits this activity. */
export function isSessionTypeEnabled(type, options) {
  if (!type) return false;
  const types = options?.trackTypes;
  if (!Array.isArray(types) || types.length === 0) return false;
  return types.includes(type);
}

/**
 * Pure: returns the canonical `startedAt` for a session. Discord's
 * `activity.timestamps.start` is the user's actual launch time and wins
 * when available; otherwise fall back to when WE first saw the activity
 * (which is conservative — we under-attribute, not over-attribute).
 */
export function resolveSessionStartedAt(summary, fallback) {
  if (summary?.startedAt instanceof Date && Number.isFinite(summary.startedAt.getTime())) {
    return summary.startedAt;
  }
  return fallback;
}

/**
 * Pure: build the upsert ops for `app_activity_records` on session OPEN.
 * Returns null when the summary is missing required fields (defensive).
 */
export function buildAggregateOpenOps({ summary, timestamp }) {
  if (!summary?.key || !summary?.type) return null;
  return {
    $set: {
      applicationId: summary.applicationId ?? null,
      applicationName: summary.name ?? '(unknown)',
      activityType: summary.type,
      lastSessionStartedAt: timestamp,
      isCurrentlyActive: true,
    },
    $setOnInsert: {
      firstSeenAt: timestamp,
      totalDurationMs: 0,
      longestSessionMs: 0,
    },
    $inc: { sessionCount: 1 },
  };
}

/**
 * Pure: build the update ops for `app_activity_records` on session CLOSE.
 * `$max` ensures longestSessionMs only grows. `isCurrentlyActive` flips
 * back to false; if the user happens to have another open session for the
 * same key (rare), the next `started` event flips it back.
 */
export function buildAggregateCloseOps({ durationMs, timestamp }) {
  const safeDuration = Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0;
  return {
    $set: {
      lastSessionEndedAt: timestamp,
      isCurrentlyActive: false,
    },
    $inc: { totalDurationMs: safeDuration },
    $max: { longestSessionMs: safeDuration },
  };
}

export class AppSessionTracker {
  constructor({
    appSessionModel = AppSession,
    appActivityRecordModel = AppActivityRecord,
    options = config.appSessions ?? DEFAULT_OPTIONS,
    alertService, // DAM-14: explicit null disables; undefined → lazy default
    log = logger,
  } = {}) {
    this.AppSession = appSessionModel;
    this.AppActivityRecord = appActivityRecordModel;
    this.options = { ...DEFAULT_OPTIONS, ...options };
    this.logger = log;

    // DAM-14: alert delivery for new-session launches. Null disables
    // entirely (used by tests that don't care about alerts). Undefined
    // resolves to the singleton at FIRE-TIME, not construction-time, so
    // the lazy client-attach in src/index.js works correctly even when
    // ActivityTracker / AppSessionTracker are eagerly instantiated by
    // PresenceTracker on event registration.
    this.alertService = alertService === null ? null : (alertService ?? null);
    this._alertServiceResolver =
      alertService === null ? () => null : () => alertService ?? getAlertService();
  }

  /**
   * Entry point. Called by ActivityTracker after the activity diff +
   * per-type filter has produced the `started`/`ended` lists. Filters
   * further by `appSessions.trackTypes`, then opens/closes sessions and
   * updates aggregates. Each session's writes are issued in parallel via
   * `Promise.allSettled` — failures on one session never block others.
   */
  async handleDiff({ discordUserId, guildId, started = [], ended = [], timestamp = new Date() }) {
    if (!this.options.enabled) return null;
    if (!discordUserId || !guildId) return null;

    const startedFiltered = started.filter((s) => isSessionTypeEnabled(s?.type, this.options));
    const endedFiltered = ended.filter((s) => isSessionTypeEnabled(s?.type, this.options));

    if (startedFiltered.length === 0 && endedFiltered.length === 0) return null;

    // Opens and closes proceed in parallel — they touch different docs.
    const work = [];
    for (const summary of startedFiltered) {
      work.push(this.openSession({ discordUserId, guildId, summary, timestamp }));
    }
    for (const summary of endedFiltered) {
      work.push(this.closeSession({ discordUserId, guildId, summary, timestamp }));
    }

    const results = await Promise.allSettled(work);
    const failures = results.filter((r) => r.status === 'rejected');
    for (const f of failures) {
      this.logger.error('app-session: write failed', f.reason);
    }

    return {
      opened: startedFiltered.length,
      closed: endedFiltered.length,
      failures: failures.length,
    };
  }

  /**
   * Open a session. With `dedupOpen=true` (default), an existing open
   * session for the same `(user, app)` is refreshed (lastSeenAt += now)
   * rather than duplicated — critical for bot-restart resilience.
   */
  async openSession({ discordUserId, guildId, summary, timestamp }) {
    if (!summary?.key) return null;

    const startedAt = resolveSessionStartedAt(summary, timestamp);

    if (this.options.dedupOpen) {
      // Try to refresh an open session first. Returns null if none exists,
      // in which case we fall through to creating one. We DO NOT increment
      // sessionCount in the dedup branch — that's the whole point of dedup.
      const refreshed = await this.AppSession.findOneAndUpdate(
        {
          discordUserId,
          guildId,
          applicationKey: summary.key,
          endedAt: null,
        },
        {
          $set: {
            lastSeenAt: timestamp,
            applicationName: summary.name ?? '(unknown)',
            applicationId: summary.applicationId ?? null,
            details: summary.details ?? null,
            state: summary.state ?? null,
            url: summary.url ?? null,
          },
        },
        { sort: { startedAt: -1 }, returnDocument: 'after' },
      );
      if (refreshed) {
        this.logger.debug?.(
          `app-session: refreshed open session ${refreshed._id} (dedup) for ` +
            `${guildId}:${discordUserId}:${summary.key}`,
        );
        return { action: 'refreshed', sessionId: refreshed._id };
      }
    }

    // No open session — create one and bump aggregate.
    const [createResult, aggregateResult] = await Promise.allSettled([
      this.AppSession.create({
        discordUserId,
        guildId,
        applicationKey: summary.key,
        applicationId: summary.applicationId ?? null,
        applicationName: summary.name ?? '(unknown)',
        activityType: summary.type,
        startedAt,
        endedAt: null,
        durationMs: null,
        firstSeenAt: timestamp,
        lastSeenAt: timestamp,
        details: summary.details ?? null,
        state: summary.state ?? null,
        url: summary.url ?? null,
        startedBySource: 'presence_update',
      }),
      this.AppActivityRecord.updateOne(
        { discordUserId, guildId, applicationKey: summary.key },
        buildAggregateOpenOps({ summary, timestamp }),
        { upsert: true },
      ),
    ]);

    if (createResult.status === 'rejected') {
      this.logger.error('app-session: create failed', createResult.reason);
    }
    if (aggregateResult.status === 'rejected') {
      this.logger.error('app-session: aggregate upsert failed', aggregateResult.reason);
    }

    const session = createResult.status === 'fulfilled' ? createResult.value : null;

    // DAM-14: fire-and-forget alert on TRUE new opens only. The dedup
    // branch above returns early, so the alert is never sent on bot
    // restarts that re-receive presence for already-running apps. We
    // only alert when the session was actually created — a failed
    // create suppresses the alert (no point announcing what we don't
    // have a record of).
    if (session) {
      try {
        const alertSvc = this._alertServiceResolver();
        if (alertSvc) {
          // Intentionally not awaited: alerts run in the background so
          // session creation latency isn't tied to Discord API speed.
          // The service handles its own errors and writes to activity_logs.
          Promise.resolve(
            alertSvc.notifyAppLaunch({
              discordUserId,
              guildId,
              summary,
              sessionId: session._id ?? null,
              timestamp,
            }),
          ).catch((err) => this.logger.error('app-session: alert dispatch threw', err));
        }
      } catch (err) {
        // Resolver throws should never break session opening.
        this.logger.error('app-session: alertServiceResolver threw', err);
      }
    }

    return { action: 'opened', sessionId: session?._id ?? null };
  }

  /**
   * Close a session. Finds the most recent OPEN session for the user+app
   * and stamps endedAt + durationMs. Duration is computed from the session
   * row's `startedAt` (Discord's truth) rather than the summary, so we
   * preserve user-correct durations even if we joined the session mid-way.
   * Aggregate update reflects the duration.
   */
  async closeSession({ discordUserId, guildId, summary, timestamp }) {
    if (!summary?.key) return null;

    // Find and tentatively close the most recent open session. We need the
    // pre-update doc to compute durationMs from its startedAt.
    const open = await this.AppSession.findOne({
      discordUserId,
      guildId,
      applicationKey: summary.key,
      endedAt: null,
    })
      .sort({ startedAt: -1 })
      .lean();

    if (!open) {
      // No matching open session — could happen if we missed the start
      // (bot was offline) OR if the activity was filtered out at start
      // time but is now enabled. Log and skip the close; we don't want a
      // dangling close row with no startedAt.
      this.logger.debug?.(
        `app-session: close without matching open for ${guildId}:${discordUserId}:${summary.key}`,
      );
      return { action: 'no-op', reason: 'no-open-session' };
    }

    const durationMs = Math.max(0, timestamp.getTime() - new Date(open.startedAt).getTime());

    const [closeResult, aggregateResult] = await Promise.allSettled([
      this.AppSession.updateOne(
        { _id: open._id, endedAt: null },
        {
          $set: {
            endedAt: timestamp,
            durationMs,
            lastSeenAt: timestamp,
            endedReason: 'closed',
            details: summary.details ?? open.details ?? null,
            state: summary.state ?? open.state ?? null,
          },
        },
      ),
      this.AppActivityRecord.updateOne(
        { discordUserId, guildId, applicationKey: summary.key },
        buildAggregateCloseOps({ durationMs, timestamp }),
      ),
    ]);

    if (closeResult.status === 'rejected') {
      this.logger.error('app-session: close failed', closeResult.reason);
    }
    if (aggregateResult.status === 'rejected') {
      this.logger.error('app-session: aggregate close failed', aggregateResult.reason);
    }

    return { action: 'closed', sessionId: open._id, durationMs };
  }
}

let defaultInstance = null;
export function getAppSessionTracker() {
  if (!defaultInstance) defaultInstance = new AppSessionTracker();
  return defaultInstance;
}
export function resetAppSessionTrackerSingleton() {
  defaultInstance = null;
}
