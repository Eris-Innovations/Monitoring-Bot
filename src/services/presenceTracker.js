import { config } from '../config/index.js';
import { logger } from '../utils/logger.js';
import { ActivityLog, PresenceLog, UserMonitoring } from '../database/models/index.js';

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
 * Pure function: returns a PresenceLog document payload when the status
 * transitioned, or `null` when there is no transition to log.
 */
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

/**
 * Pure function: returns the MongoDB update document for the users_monitoring
 * record corresponding to this transition. Exposed for unit testing.
 */
export function buildMonitoringUpdate(transition) {
  const setOps = {
    currentStatus: transition.currentStatus,
    previousStatus: transition.previousStatus,
    lastSeenAt: transition.timestamp,
    lastStatusChangeAt: transition.timestamp,
  };
  if (transition.currentStatus === 'online') {
    setOps.lastOnlineAt = transition.timestamp;
  }
  if (transition.currentStatus === 'offline') {
    setOps.lastOfflineAt = transition.timestamp;
  }
  if (transition.username) setOps.username = transition.username;

  return {
    $set: setOps,
    $inc: {
      [`statusCounts.${transition.currentStatus}`]: 1,
      totalTransitions: 1,
    },
  };
}

/**
 * Pure function: returns the ActivityLog payload for this transition.
 */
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

export class PresenceTracker {
  constructor({
    presenceLogModel = PresenceLog,
    userMonitoringModel = UserMonitoring,
    activityLogModel = ActivityLog,
    options = config.presence,
    log = logger,
  } = {}) {
    this.PresenceLog = presenceLogModel;
    this.UserMonitoring = userMonitoringModel;
    this.ActivityLog = activityLogModel;
    this.options = options;
    this.logger = log;
    this.monitoredCache = new Map();
  }

  async isMonitored(discordUserId, guildId) {
    if (this.options.trackAllUsers) return true;

    const key = `${guildId}:${discordUserId}`;
    const cached = this.monitoredCache.get(key);
    const now = Date.now();
    if (cached && cached.expiresAt > now) return cached.value;

    const doc = await this.UserMonitoring.findOne(
      { discordUserId, guildId, monitoringEnabled: true },
      { _id: 1 },
    ).lean();
    const value = Boolean(doc);
    this.monitoredCache.set(key, { value, expiresAt: now + this.options.monitoredCacheTtlMs });
    return value;
  }

  /**
   * Persists a transition to all three collections in parallel. A failure on
   * any individual collection is logged but does not block the others — this
   * is monitoring data, eventual consistency is acceptable.
   */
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

  async handle(oldPresence, newPresence) {
    if (!this.options.enabled) return null;

    const transition = buildTransition({ oldPresence, newPresence });
    if (!transition) return null;
    if (transition.isBot && !this.options.includeBots) return null;

    const monitored = await this.isMonitored(transition.discordUserId, transition.guildId);
    if (!monitored) return null;

    const result = await this.recordTransition(transition);

    const clients = activeClients(transition.clientStatus);
    const clientSuffix = clients.length ? ` [${clients.join(', ')}]` : '';
    this.logger.info(
      `Presence: user=${transition.discordUserId} guild=${transition.guildId} ` +
        `${transition.previousStatus ?? 'unknown'} -> ${transition.currentStatus}${clientSuffix}`,
    );

    return result;
  }
}
