import { config } from '../config/index.js';
import { logger } from '../utils/logger.js';
import { ActivityLog, PresenceLog, UserMonitoring } from '../database/models/index.js';
import { ActivityTracker } from './activityTracker.js';
import { IdleTimerManager } from './idleTimerManager.js';
import { getPresenceAlertService } from './presenceAlertService.js';
import { getReminderService } from './reminderService.js';
import { ReminderSessionTracker } from './reminderSessionTracker.js';
import { getActivityLoggingService } from './activityLoggingService.js';

const VALID_STATUSES = new Set(['online', 'idle', 'dnd', 'offline']);

function normalizeStatus(status) {
  if (!status) return null;
  return VALID_STATUSES.has(status) ? status : null;
}

export function summarizeActivities(activities) {
  if (!Array.isArray(activities)) return [];
  return activities.map((activity) => ({
    name: activity.name ?? 'unknown',
    type: typeof activity.type === 'number' ? activity.type : undefined,
    details: activity.details ?? null,
    state: activity.state ?? null,
  }));
}

export function snapshotClientStatus(clientStatus) {
  if (!clientStatus || typeof clientStatus !== 'object') return {};
  const result = {};
  for (const platform of ['desktop', 'mobile', 'web']) {
    const value = clientStatus[platform];
    if (VALID_STATUSES.has(value)) result[platform] = value;
  }
  return result;
}

export function activeClients(clientStatus) {
  const snap = snapshotClientStatus(clientStatus);
  return Object.keys(snap);
}

/**
 * DAM-11: extracts user/guild/bot info from a presence update WITHOUT
 * requiring a status change. `buildTransition` short-circuits when status is
 * unchanged, so we'd miss activity-only changes (e.g. user starts a game
 * without changing online → online). This helper is the entry point that's
 * called every time presenceUpdate fires.
 */
export function extractPresenceContext({ newPresence }) {
  const userId = newPresence?.userId ?? newPresence?.user?.id ?? null;
  const guildId = newPresence?.guild?.id ?? newPresence?.guildId ?? null;
  if (!userId || !guildId) return null;
  const user = newPresence?.user ?? newPresence?.member?.user ?? null;
  return {
    discordUserId: userId,
    guildId,
    username: user?.username ?? null,
    isBot: Boolean(user?.bot),
    timestamp: new Date(),
  };
}

export function buildTransition({ oldPresence, newPresence }) {
  const userId = newPresence?.userId ?? newPresence?.user?.id ?? null;
  const guildId = newPresence?.guild?.id ?? newPresence?.guildId ?? null;
  if (!userId || !guildId) return null;

  const currentStatus = normalizeStatus(newPresence.status);
  if (!currentStatus) return null;

  const previousStatus = normalizeStatus(oldPresence?.status) ?? null;
  if (previousStatus === currentStatus) return null;

  const user = newPresence.user ?? newPresence.member?.user ?? null;
  return {
    discordUserId: userId,
    guildId,
    username: user?.username ?? null,
    isBot: Boolean(user?.bot),
    previousStatus,
    currentStatus,
    previousActivities: summarizeActivities(oldPresence?.activities),
    currentActivities: summarizeActivities(newPresence.activities),
    clientStatus: snapshotClientStatus(newPresence.clientStatus),
    timestamp: new Date(),
  };
}

export function buildMonitoringUpdate(transition) {
  const setOps = {
    currentStatus: transition.currentStatus,
    previousStatus: transition.previousStatus,
    lastSeenAt: transition.timestamp,
    lastStatusChangeAt: transition.timestamp,
  };
  if (transition.currentStatus === 'online') setOps.lastOnlineAt = transition.timestamp;
  if (transition.currentStatus === 'offline') setOps.lastOfflineAt = transition.timestamp;
  if (transition.username) setOps.username = transition.username;

  return {
    $set: setOps,
    $inc: {
      [`statusCounts.${transition.currentStatus}`]: 1,
      totalTransitions: 1,
    },
  };
}

export function buildActivityLogEntry(transition) {
  return {
    discordUserId: transition.discordUserId,
    guildId: transition.guildId,
    activityType: 'presence_update',
    channelId: null,
    channelName: null,
    content: `Status changed: ${transition.previousStatus ?? 'unknown'} -> ${transition.currentStatus}`,
    metadata: {
      previousStatus: transition.previousStatus,
      currentStatus: transition.currentStatus,
      previousActivities: transition.previousActivities,
      currentActivities: transition.currentActivities,
      clientStatus: transition.clientStatus,
      isBot: transition.isBot,
    },
    timestamp: transition.timestamp,
  };
}

/**
 * Default onTimeout handler. Each fire:
 *   1. (First fire only — `session.reminderCount === 0`) writes the `idle_timeout`
 *      audit row + bumps `users_monitoring.idleTimeoutCount`. Subsequent repeats
 *      do NOT re-write this audit row (one per idle session).
 *   2. Sends a DM via `reminderService.sendIdleReminder()` with the 1-based
 *      `reminderCount` (failures are logged + persisted inside the service).
 *   3. (DAM-9) If `reminderCount < maxPerSession` AND the user is still in
 *      `idle` (session still present), schedules the next fire via
 *      `scheduleNext()` at `repeatIntervalMs`. Otherwise marks `maxReached`.
 *
 * Dedup (DAM-9): if `session.inFlight === true`, the handler returns early.
 * In normal flow this never happens (`IdleTimerManager` only schedules one
 * timer per key, and the handler is async-serialized), but it's cheap insurance
 * against duplicate fires from stuck microtasks or test races.
 */
export function makeDefaultIdleTimeoutHandler({
  activityLogModel = ActivityLog,
  userMonitoringModel = UserMonitoring,
  reminderService = null, // lazy-resolved via getReminderService() if null
  // DAM-22: when supplied, the typed `logIdleTimeout` path is used in
  // preference to a raw `activityLogModel.create`. Tests pass an
  // explicit service to assert the wiring; production wires the
  // singleton in src/index.js. `undefined` = use singleton at runtime.
  // `null` = legacy mode (direct ActivityLog.create as before DAM-22).
  activityLoggingService = undefined,
  sessionTracker = null,
  scheduleNext = null,
  reminderOptions = config.reminders,
  log = logger,
} = {}) {
  return async ({ discordUserId, guildId, timeoutMs, idleSince, firedAt }) => {
    const idleForMs = firedAt.getTime() - (idleSince?.getTime?.() ?? firedAt.getTime());

    const session = sessionTracker?.get({ discordUserId, guildId }) ?? null;

    // Defensive: timer fired but the session has already been cleared (user
    // came back between schedule and fire). Skip cleanly.
    if (sessionTracker && !session) {
      log.debug?.(
        `idle-timer: no reminder session for ${guildId}:${discordUserId}, ` +
          `skipping (user likely returned before fire).`,
      );
      return;
    }

    // Dedup: another handler invocation for this user is already running.
    if (session?.inFlight) {
      log.warn(
        `idle-timer: duplicate fire for ${guildId}:${discordUserId} ` +
          `(previous handler still in-flight) — skipping.`,
      );
      return;
    }
    if (session) session.inFlight = true;

    try {
      const isFirstFire = !session || session.reminderCount === 0;

      // DAM-19: per-user reminder cooldown override (`/monitor setcooldown`).
      // We do ONE Mongo read here per fire — added cost is dominated by
      // the audit-row writes below. null/undefined → fall back to
      // config.reminders.repeatIntervalMs (the global default).
      let effectiveRepeatIntervalMs = reminderOptions?.repeatIntervalMs ?? 0;
      try {
        const userDoc = await userMonitoringModel
          .findOne({ discordUserId, guildId })
          .select({ reminderCooldownMs: 1 })
          .lean();
        if (
          userDoc &&
          typeof userDoc.reminderCooldownMs === 'number' &&
          userDoc.reminderCooldownMs >= 0
        ) {
          effectiveRepeatIntervalMs = userDoc.reminderCooldownMs;
        }
      } catch (err) {
        log.warn(
          `idle-timer: reminderCooldownMs lookup failed for ${guildId}:${discordUserId}`,
          err,
        );
      }

      // First fire of an idle session → write the canonical `idle_timeout` audit row
      // and bump the lifetime counter on `users_monitoring`. Repeats skip this so
      // we don't double-count the same idle event.
      //
      // DAM-22: prefer the typed `activityLoggingService.logIdleTimeout`
      // path (with TTL retention, pruning, optional batching). Fall
      // back to a direct `activityLogModel.create` when the service
      // is explicitly disabled (test mode) or not supplied. The
      // behaviour seen by Mongo is identical either way; the service
      // is the recommended path for new code.
      if (isFirstFire) {
        const auditWritePromise =
          activityLoggingService === null
            ? activityLogModel.create({
                discordUserId,
                guildId,
                activityType: 'idle_timeout',
                channelId: null,
                channelName: null,
                content: `Idle timeout fired (${Math.round(timeoutMs / 1000)}s threshold)`,
                metadata: { timeoutMs, idleSince, idleForMs },
                timestamp: firedAt,
              })
            : (activityLoggingService ?? getActivityLoggingService()).logIdleTimeout({
                discordUserId,
                guildId,
                timeoutMs,
                idleSince,
                idleForMs,
                timestamp: firedAt,
              });

        const [activityResult, monitoringResult] = await Promise.allSettled([
          auditWritePromise,
          userMonitoringModel.updateOne(
            { discordUserId, guildId },
            {
              $set: { lastIdleTimeoutAt: firedAt },
              $inc: { idleTimeoutCount: 1 },
            },
          ),
        ]);

        if (activityResult.status === 'rejected') {
          log.error('idle-timer: failed to write activity_log row', activityResult.reason);
        }
        if (monitoringResult.status === 'rejected') {
          log.error('idle-timer: failed to update users_monitoring', monitoringResult.reason);
        }

        log.warn(
          `Idle timeout: user=${discordUserId} guild=${guildId} ` +
            `idle for ~${Math.round(idleForMs / 1000)}s ` +
            `(threshold=${Math.round(timeoutMs / 1000)}s)`,
        );
      }

      // Reminder count for THIS send attempt is 1-based.
      const reminderNumber = (session?.reminderCount ?? 0) + 1;
      const maxReminders = reminderOptions?.maxPerSession ?? 1;

      // DAM-8: send DM reminder as a side-effect. Failures are logged + persisted
      // to activity_logs inside the service, so they never crash the timer chain.
      let sendResult = null;
      try {
        const svc = reminderService ?? getReminderService();
        if (svc?.hasClient?.()) {
          sendResult = await svc.sendIdleReminder({
            discordUserId,
            guildId,
            timeoutMs,
            idleSince,
            firedAt,
            reminderCount: reminderNumber,
            maxReminders,
          });
        } else {
          log.debug?.(
            `Skipping DM reminder for user=${discordUserId} — reminder service has no client.`,
          );
        }
      } catch (error) {
        log.error('idle-timer: reminderService.sendIdleReminder threw', error);
      }

      // DAM-10: snooze gate. If the user is currently snoozed, the reminder
      // service returned `reason: 'snoozed'` and SKIPPED the DM. We treat this
      // as a NON-fire from the session's perspective:
      //   - reminderCount is NOT incremented (the user keeps their full quota
      //     for when snooze expires)
      //   - the next repeat is scheduled at `snoozedUntil` (clamped to >= the
      //     normal interval) so we don't waste cycles polling during snooze
      if (sendResult?.reason === 'snoozed') {
        const msUntilSnoozeEnds = Math.max(
          0,
          (sendResult.snoozedUntil?.getTime?.() ?? 0) - Date.now(),
        );
        const nextDelay = Math.max(effectiveRepeatIntervalMs, msUntilSnoozeEnds);

        if (
          sessionTracker &&
          scheduleNext &&
          effectiveRepeatIntervalMs > 0 &&
          nextDelay > 0 &&
          sessionTracker.has({ discordUserId, guildId }) &&
          (session?.reminderCount ?? 0) < maxReminders
        ) {
          scheduleNext({
            discordUserId,
            guildId,
            timeoutMs: nextDelay,
            idleSince,
            context: {
              isRepeat: true,
              reminderCount: session?.reminderCount ?? 0,
              snoozedUntil: sendResult.snoozedUntil,
            },
          });
          log.debug?.(
            `idle-timer: snoozed — next attempt in ${nextDelay}ms ` +
              `(snooze ends ${sendResult.snoozedUntil?.toISOString?.() ?? 'unknown'}).`,
          );
        }
        return;
      }

      if (session) {
        session.reminderCount = reminderNumber;
        session.lastSendAt = firedAt;
      }

      // DAM-9: schedule the next repeat — but only if (a) we have a tracker +
      // scheduler wired, (b) the user is STILL idle (session present), (c)
      // repeats aren't disabled (interval > 0), and (d) we haven't hit the cap.
      // The `has()` check on the tracker is the dedup against "user resumed
      // during the await above" — applyIdleTimer would've cleared the session.
      if (
        sessionTracker &&
        scheduleNext &&
        effectiveRepeatIntervalMs > 0 &&
        sessionTracker.has({ discordUserId, guildId })
      ) {
        if (reminderNumber < maxReminders) {
          scheduleNext({
            discordUserId,
            guildId,
            timeoutMs: effectiveRepeatIntervalMs,
            idleSince,
            context: { isRepeat: true, reminderCount: reminderNumber },
          });
          log.debug?.(
            `idle-timer: scheduled repeat ${reminderNumber + 1}/${maxReminders} ` +
              `for ${guildId}:${discordUserId} in ${effectiveRepeatIntervalMs}ms.`,
          );
        } else if (session && !session.maxReached) {
          session.maxReached = true;
          log.info(
            `Reminder cap reached for ${guildId}:${discordUserId} ` +
              `(${reminderNumber}/${maxReminders}). No further repeats this session.`,
          );
        }
      }
    } finally {
      if (session) session.inFlight = false;
    }
  };
}

export class PresenceTracker {
  constructor({
    presenceLogModel = PresenceLog,
    userMonitoringModel = UserMonitoring,
    activityLogModel = ActivityLog,
    options = config.presence,
    idleTimerOptions = config.idleTimer,
    reminderOptions = config.reminders,
    activityOptions = config.activity,
    idleTimerManager,
    reminderSessionTracker,
    activityTracker,
    presenceAlertService,
    onIdleTimeout,
    log = logger,
  } = {}) {
    this.PresenceLog = presenceLogModel;
    this.UserMonitoring = userMonitoringModel;
    this.ActivityLog = activityLogModel;
    this.options = options;
    this.reminderOptions = reminderOptions;
    this.logger = log;
    this.monitoredCache = new Map();

    // DAM-16: presence status alert dispatcher. Same lazy-singleton
    // pattern AlertService uses: `null` opts out entirely (useful for
    // tests that want to verify recordTransition without alert
    // side-effects), `undefined` resolves the singleton at call time
    // so client attachment in `src/index.js` can happen after this
    // constructor runs.
    this.presenceAlertService =
      presenceAlertService === null ? null : (presenceAlertService ?? null);
    this._presenceAlertServiceResolver =
      presenceAlertService === null
        ? () => null
        : () => presenceAlertService ?? getPresenceAlertService();

    // DAM-11: rich-presence activity diff. The tracker has its own bot filter
    // + per-type enable flags so we delegate to it independently of the
    // status-transition path.
    this.activityTracker =
      activityTracker ??
      new ActivityTracker({
        userMonitoringModel,
        activityLogModel,
        options: activityOptions,
        log,
      });

    // DAM-9: per-user reminder session tracker. Owns reminderCount / maxReached
    // / inFlight state; lifecycle is driven by applyIdleTimer().
    this.sessions = reminderSessionTracker ?? new ReminderSessionTracker({ log });

    if (idleTimerManager) {
      this.idleTimers = idleTimerManager;
    } else if (idleTimerOptions?.enabled) {
      // Two-phase wiring: build the manager with a placeholder onTimeout, then
      // build the handler with a closure over `this.idleTimers.start` so it can
      // schedule repeats, then assign the handler back. `IdleTimerManager` reads
      // `this.onTimeout` at fire time so late-binding is safe.
      this.idleTimers = new IdleTimerManager({
        options: idleTimerOptions,
        onTimeout: () => {},
        log,
      });
      this.idleTimers.onTimeout =
        onIdleTimeout ??
        makeDefaultIdleTimeoutHandler({
          activityLogModel,
          userMonitoringModel,
          sessionTracker: this.sessions,
          reminderOptions: this.reminderOptions,
          scheduleNext: ({ discordUserId, guildId, timeoutMs, idleSince, context }) =>
            this.idleTimers.start({ discordUserId, guildId, timeoutMs, idleSince, context }),
          log,
        });
    } else {
      this.idleTimers = null;
    }
  }

  /**
   * Returns `{ idleTimeoutMs }` for a monitored user, or null if not monitored.
   * When trackAllUsers is enabled, returns a virtual record so non-registered
   * users still get default-timeout idle timers.
   */
  async getMonitoringRecord(discordUserId, guildId) {
    if (this.options.trackAllUsers) {
      return { idleTimeoutMs: null };
    }

    const key = `${guildId}:${discordUserId}`;
    const cached = this.monitoredCache.get(key);
    const now = Date.now();
    if (cached && cached.expiresAt > now) return cached.value;

    const doc = await this.UserMonitoring.findOne(
      { discordUserId, guildId, monitoringEnabled: true },
      { _id: 1, idleTimeoutMs: 1 },
    ).lean();
    this.monitoredCache.set(key, { value: doc, expiresAt: now + this.options.monitoredCacheTtlMs });
    return doc;
  }

  async recordTransition(transition) {
    const monitoringFilter = {
      discordUserId: transition.discordUserId,
      guildId: transition.guildId,
    };
    const monitoringUpdate = buildMonitoringUpdate(transition);
    const activityEntry = buildActivityLogEntry(transition);

    const [presenceResult, monitoringResult, activityResult] = await Promise.allSettled([
      this.PresenceLog.create(transition),
      this.UserMonitoring.updateOne(monitoringFilter, monitoringUpdate),
      this.ActivityLog.create(activityEntry),
    ]);

    if (presenceResult.status === 'rejected') {
      this.logger.error('Failed to write presence_log row', presenceResult.reason);
    }
    if (monitoringResult.status === 'rejected') {
      this.logger.error('Failed to update users_monitoring record', monitoringResult.reason);
    }
    if (activityResult.status === 'rejected') {
      this.logger.error('Failed to write activity_log row', activityResult.reason);
    }

    // DAM-16: fire-and-forget channel/DM alert for this transition.
    // Runs AFTER the persistence fanout so a slow Discord API call can
    // never delay the DB writes — and the alert service reads
    // lastOnlineAt / lastOfflineAt from the doc we *just* updated,
    // giving accurate {awayDuration} / {sessionDuration} placeholders.
    //
    // We catch any thrown error here (the service is supposed to be
    // never-throws, but defense in depth) so a bug in alerting can't
    // crash recordTransition's return path.
    try {
      const alertSvc = this._presenceAlertServiceResolver();
      if (alertSvc) {
        Promise.resolve(alertSvc.notifyStatusChange(transition)).catch((err) => {
          this.logger.error('presenceAlertService.notifyStatusChange threw', err);
        });
      }
    } catch (err) {
      this.logger.error('presenceAlertService resolver threw', err);
    }

    return {
      presenceLog: presenceResult.status === 'fulfilled' ? presenceResult.value : null,
      monitoringUpdated:
        monitoringResult.status === 'fulfilled' && (monitoringResult.value.matchedCount ?? 0) > 0,
      activityLog: activityResult.status === 'fulfilled' ? activityResult.value : null,
    };
  }

  /**
   * Drive the idle timer based on the transition:
   *   - transitioning TO 'idle'     → start a reminder session + timer
   *   - transitioning OUT OF 'idle' → cancel timer + clear reminder session
   *
   * DAM-9: clearing the session on resume is what "reset reminder count on
   * return" means — the next idle entry starts a fresh `reminderCount=0`.
   * Practical interpretation of the AC "cancel when user returns online" —
   * any non-idle status (online/dnd/offline) cancels.
   */
  applyIdleTimer(transition, monitoringRecord) {
    if (!this.idleTimers) return;

    const { discordUserId, guildId, currentStatus, previousStatus, timestamp } = transition;

    if (currentStatus === 'idle') {
      this.sessions.start({ discordUserId, guildId, idleSince: timestamp });
      this.idleTimers.start({
        discordUserId,
        guildId,
        timeoutMs: monitoringRecord?.idleTimeoutMs ?? undefined,
        idleSince: timestamp,
        context: { previousStatus, isRepeat: false },
      });
    } else {
      this.idleTimers.cancel({ discordUserId, guildId });
      this.sessions.clear({ discordUserId, guildId });
    }
  }

  async handle(oldPresence, newPresence) {
    if (!this.options.enabled) return null;

    // DAM-11: extract user/guild info even when status is unchanged — we
    // still want to run the activity diff for activity-only updates (e.g.
    // user starts a game without flipping online/idle).
    const ctx = extractPresenceContext({ oldPresence, newPresence });
    if (!ctx) return null;

    const monitoringRecord = await this.getMonitoringRecord(ctx.discordUserId, ctx.guildId);
    if (!monitoringRecord) return null;

    // ── Status transition branch (DAM-4/5/7/8/9) ───────────────────────
    const transition = buildTransition({ oldPresence, newPresence });
    let result = null;
    if (transition && (!transition.isBot || this.options.includeBots)) {
      result = await this.recordTransition(transition);
      this.applyIdleTimer(transition, monitoringRecord);

      const clients = activeClients(transition.clientStatus);
      const clientSuffix = clients.length ? ` [${clients.join(', ')}]` : '';
      this.logger.info(
        `Presence: user=${transition.discordUserId} guild=${transition.guildId} ` +
          `${transition.previousStatus ?? 'unknown'} -> ${transition.currentStatus}${clientSuffix}`,
      );
    }

    // ── Activity diff branch (DAM-11) ──────────────────────────────────
    // Runs every time presenceUpdate fires — activity changes are NOT gated
    // on a concurrent status change. The tracker enforces its own bot +
    // per-type filters.
    try {
      await this.activityTracker.handle({
        discordUserId: ctx.discordUserId,
        guildId: ctx.guildId,
        isBot: ctx.isBot,
        oldPresence,
        newPresence,
        timestamp: ctx.timestamp,
      });
    } catch (error) {
      this.logger.error('activity-tracker: handle() threw', error);
    }

    return result;
  }

  /** Clears any pending idle timers + reminder sessions. Call on shutdown. */
  dispose() {
    if (this.idleTimers) this.idleTimers.dispose();
    this.sessions.dispose();
    this.monitoredCache.clear();
  }
}

let defaultInstance = null;
export function getPresenceTracker() {
  if (!defaultInstance) defaultInstance = new PresenceTracker();
  return defaultInstance;
}
export function resetPresenceTrackerSingleton() {
  if (defaultInstance) defaultInstance.dispose();
  defaultInstance = null;
}
