import { config } from '../config/index.js';
import { logger } from '../utils/logger.js';
import { ActivityLog, PresenceLog, UserMonitoring } from '../database/models/index.js';
import { IdleTimerManager } from './idleTimerManager.js';
import { getReminderService } from './reminderService.js';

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
 * Default onTimeout handler: persists an `idle_timeout` activity log and
 * bumps the user's monitoring record counters. Exposed so tests can stub it.
 */
export function makeDefaultIdleTimeoutHandler({
  activityLogModel = ActivityLog,
  userMonitoringModel = UserMonitoring,
  reminderService = null, // lazy-resolved via getReminderService() if null
  log = logger,
} = {}) {
  return async ({ discordUserId, guildId, timeoutMs, idleSince, firedAt }) => {
    const idleForMs = firedAt.getTime() - (idleSince?.getTime?.() ?? firedAt.getTime());

    const [activityResult, monitoringResult] = await Promise.allSettled([
      activityLogModel.create({
        discordUserId,
        guildId,
        activityType: 'idle_timeout',
        channelId: null,
        channelName: null,
        content: `Idle timeout fired (${Math.round(timeoutMs / 1000)}s threshold)`,
        metadata: { timeoutMs, idleSince, idleForMs },
        timestamp: firedAt,
      }),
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
        `idle for ~${Math.round(idleForMs / 1000)}s (threshold=${Math.round(timeoutMs / 1000)}s)`,
    );

    // DAM-8: send DM reminder as a side-effect. Failures are logged + persisted
    // to activity_logs inside the service, so they never crash the timer chain.
    try {
      const svc = reminderService ?? getReminderService();
      if (svc?.hasClient?.()) {
        await svc.sendIdleReminder({ discordUserId, guildId, timeoutMs, idleSince, firedAt });
      } else {
        log.debug?.(
          `Skipping DM reminder for user=${discordUserId} — reminder service has no client.`,
        );
      }
    } catch (error) {
      log.error('idle-timer: reminderService.sendIdleReminder threw', error);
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
    idleTimerManager,
    onIdleTimeout,
    log = logger,
  } = {}) {
    this.PresenceLog = presenceLogModel;
    this.UserMonitoring = userMonitoringModel;
    this.ActivityLog = activityLogModel;
    this.options = options;
    this.logger = log;
    this.monitoredCache = new Map();

    if (idleTimerManager) {
      this.idleTimers = idleTimerManager;
    } else if (idleTimerOptions?.enabled) {
      this.idleTimers = new IdleTimerManager({
        options: idleTimerOptions,
        onTimeout:
          onIdleTimeout ??
          makeDefaultIdleTimeoutHandler({
            activityLogModel,
            userMonitoringModel,
            log,
          }),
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

    return {
      presenceLog: presenceResult.status === 'fulfilled' ? presenceResult.value : null,
      monitoringUpdated:
        monitoringResult.status === 'fulfilled' && (monitoringResult.value.matchedCount ?? 0) > 0,
      activityLog: activityResult.status === 'fulfilled' ? activityResult.value : null,
    };
  }

  /**
   * Drive the idle timer based on the transition:
   *   - transitioning TO 'idle'     → start a timer (replaces any existing one)
   *   - transitioning OUT OF 'idle' → cancel any pending timer
   * Practical interpretation of the AC "cancel when user returns online" —
   * any non-idle status (online/dnd/offline) cancels.
   */
  applyIdleTimer(transition, monitoringRecord) {
    if (!this.idleTimers) return;

    if (transition.currentStatus === 'idle') {
      this.idleTimers.start({
        discordUserId: transition.discordUserId,
        guildId: transition.guildId,
        timeoutMs: monitoringRecord?.idleTimeoutMs ?? undefined,
        idleSince: transition.timestamp,
        context: { previousStatus: transition.previousStatus },
      });
    } else {
      this.idleTimers.cancel({
        discordUserId: transition.discordUserId,
        guildId: transition.guildId,
      });
    }
  }

  async handle(oldPresence, newPresence) {
    if (!this.options.enabled) return null;

    const transition = buildTransition({ oldPresence, newPresence });
    if (!transition) return null;
    if (transition.isBot && !this.options.includeBots) return null;

    const monitoringRecord = await this.getMonitoringRecord(
      transition.discordUserId,
      transition.guildId,
    );
    if (!monitoringRecord) return null;

    const result = await this.recordTransition(transition);
    this.applyIdleTimer(transition, monitoringRecord);

    const clients = activeClients(transition.clientStatus);
    const clientSuffix = clients.length ? ` [${clients.join(', ')}]` : '';
    this.logger.info(
      `Presence: user=${transition.discordUserId} guild=${transition.guildId} ` +
        `${transition.previousStatus ?? 'unknown'} -> ${transition.currentStatus}${clientSuffix}`,
    );

    return result;
  }

  /** Clears any pending idle timers. Call on shutdown. */
  dispose() {
    if (this.idleTimers) this.idleTimers.dispose();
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
