import { config } from '../config/index.js';
import { logger } from '../utils/logger.js';
import { ActivityLog, PresenceLog, UserMonitoring } from '../database/models/index.js';

export function extractMemberInfo(member) {
  if (!member) return null;
  const user = member.user ?? null;
  const discordUserId = member.id ?? user?.id ?? null;
  const guildId = member.guild?.id ?? member.guildId ?? null;
  if (!discordUserId || !guildId) return null;

  let joinedAt;
  if (member.joinedAt instanceof Date) {
    joinedAt = member.joinedAt;
  } else if (typeof member.joinedTimestamp === 'number') {
    joinedAt = new Date(member.joinedTimestamp);
  } else {
    joinedAt = null;
  }

  return {
    discordUserId,
    guildId,
    username: user?.username ?? null,
    displayName: member.displayName ?? member.nickname ?? user?.globalName ?? null,
    isBot: Boolean(user?.bot),
    joinedAt,
    accountCreatedAt:
      user?.createdAt instanceof Date
        ? user.createdAt
        : typeof user?.createdTimestamp === 'number'
          ? new Date(user.createdTimestamp)
          : null,
  };
}

/**
 * Pure: returns the upsert document used when a member joins (or rejoins).
 * Caller passes `now` to keep tests deterministic.
 */
export function buildJoinUpsert(info, { now = new Date(), options = config.members } = {}) {
  const joinedAt = info.joinedAt ?? now;
  return {
    filter: { discordUserId: info.discordUserId, guildId: info.guildId },
    update: {
      $set: {
        isInGuild: true,
        joinedAt,
        leftAt: null,
        username: info.username ?? undefined,
        displayName: info.displayName ?? undefined,
        isBot: info.isBot,
      },
      $setOnInsert: {
        firstSeenAt: joinedAt,
        autoRegistered: true,
        monitoringEnabled: Boolean(options.enableMonitoringOnRegistration),
        monitoringLevel: 'medium',
        monitoringReason: 'Auto-registered on guild join.',
        addedBy: null,
        notes: '',
        tags: ['auto-registered'],
        statusCounts: { online: 0, idle: 0, dnd: 0, offline: 0 },
        totalTransitions: 0,
        currentStatus: null,
        previousStatus: null,
        leaveCount: 0,
      },
      $inc: { joinCount: 1 },
    },
    options: { upsert: true },
  };
}

/**
 * Pure: returns the update document for guildMemberRemove (soft remove).
 */
export function buildLeaveUpdate(info, { now = new Date() } = {}) {
  return {
    filter: { discordUserId: info.discordUserId, guildId: info.guildId },
    update: {
      $set: {
        isInGuild: false,
        leftAt: now,
        username: info.username ?? undefined,
        displayName: info.displayName ?? undefined,
        isBot: info.isBot,
        currentStatus: 'offline',
      },
      $inc: { leaveCount: 1 },
    },
    options: {},
  };
}

export function buildJoinActivityEntry(info, { now = new Date() } = {}) {
  return {
    discordUserId: info.discordUserId,
    guildId: info.guildId,
    activityType: 'member_join',
    channelId: null,
    channelName: null,
    content: `Joined guild as ${info.username ?? 'unknown'}`,
    metadata: {
      username: info.username,
      displayName: info.displayName,
      isBot: info.isBot,
      joinedAt: info.joinedAt,
      accountCreatedAt: info.accountCreatedAt,
      accountAgeMs:
        info.accountCreatedAt instanceof Date
          ? now.getTime() - info.accountCreatedAt.getTime()
          : null,
    },
    timestamp: info.joinedAt ?? now,
  };
}

export function buildLeaveActivityEntry(info, { now = new Date() } = {}) {
  return {
    discordUserId: info.discordUserId,
    guildId: info.guildId,
    activityType: 'member_leave',
    channelId: null,
    channelName: null,
    content: `Left guild (${info.username ?? 'unknown'})`,
    metadata: {
      username: info.username,
      displayName: info.displayName,
      isBot: info.isBot,
    },
    timestamp: now,
  };
}

export class MemberLifecycleTracker {
  constructor({
    userMonitoringModel = UserMonitoring,
    activityLogModel = ActivityLog,
    presenceLogModel = PresenceLog,
    options = config.members,
    log = logger,
  } = {}) {
    this.UserMonitoring = userMonitoringModel;
    this.ActivityLog = activityLogModel;
    this.PresenceLog = presenceLogModel;
    this.options = options;
    this.logger = log;
  }

  shouldSkip(info) {
    if (!this.options.enabled) return 'disabled';
    if (!info) return 'invalid-member';
    if (info.isBot && !this.options.includeBots) return 'bot';
    return null;
  }

  async handleJoin(member) {
    const info = extractMemberInfo(member);
    const skip = this.shouldSkip(info);
    if (skip) {
      if (skip !== 'disabled') {
        this.logger.debug?.(`memberAdd skipped (${skip}) for ${info?.discordUserId ?? 'unknown'}`);
      }
      return null;
    }

    const now = new Date();
    let monitoringResult = null;
    let activityResult = null;

    if (this.options.autoRegisterOnJoin) {
      const upsert = buildJoinUpsert(info, { now, options: this.options });
      const activity = buildJoinActivityEntry(info, { now });

      const [m, a] = await Promise.allSettled([
        this.UserMonitoring.updateOne(upsert.filter, upsert.update, upsert.options),
        this.ActivityLog.create(activity),
      ]);

      if (m.status === 'rejected') {
        this.logger.error('memberAdd: failed to upsert users_monitoring', m.reason);
      } else {
        monitoringResult = m.value;
      }
      if (a.status === 'rejected') {
        this.logger.error('memberAdd: failed to write activity_log', a.reason);
      } else {
        activityResult = a.value;
      }
    } else {
      const activity = buildJoinActivityEntry(info, { now });
      try {
        activityResult = await this.ActivityLog.create(activity);
      } catch (error) {
        this.logger.error('memberAdd: failed to write activity_log', error);
      }
    }

    const tagSuffix = info.isBot ? ' (bot)' : '';
    this.logger.info(
      `Member join: user=${info.discordUserId} guild=${info.guildId} ` +
        `username="${info.username ?? 'unknown'}"${tagSuffix}` +
        (this.options.autoRegisterOnJoin ? ' [auto-registered]' : ''),
    );

    return {
      info,
      autoRegistered: Boolean(this.options.autoRegisterOnJoin),
      upserted: Boolean(monitoringResult?.upsertedCount),
      monitoringMatched: monitoringResult?.matchedCount ?? 0,
      activityLog: activityResult,
    };
  }

  async handleLeave(member) {
    const info = extractMemberInfo(member);
    const skip = this.shouldSkip(info);
    if (skip) return null;

    const now = new Date();
    const activity = buildLeaveActivityEntry(info, { now });

    if (this.options.hardDeleteOnLeave) {
      const [del, logs, presence, act] = await Promise.allSettled([
        this.UserMonitoring.deleteOne({
          discordUserId: info.discordUserId,
          guildId: info.guildId,
        }),
        this.ActivityLog.deleteMany({
          discordUserId: info.discordUserId,
          guildId: info.guildId,
        }),
        this.PresenceLog.deleteMany({
          discordUserId: info.discordUserId,
          guildId: info.guildId,
        }),
        this.ActivityLog.create(activity),
      ]);

      [del, logs, presence, act].forEach((r, idx) => {
        if (r.status === 'rejected') {
          this.logger.error(`memberRemove: hard-delete step ${idx} failed`, r.reason);
        }
      });

      this.logger.info(
        `Member leave (hard-delete): user=${info.discordUserId} guild=${info.guildId}`,
      );
      return {
        info,
        hardDeleted: true,
        deletedMonitoring: del.status === 'fulfilled' ? del.value.deletedCount : 0,
        deletedActivityLogs: logs.status === 'fulfilled' ? logs.value.deletedCount : 0,
        deletedPresenceLogs: presence.status === 'fulfilled' ? presence.value.deletedCount : 0,
      };
    }

    const { filter, update } = buildLeaveUpdate(info, { now });
    const [m, a] = await Promise.allSettled([
      this.UserMonitoring.updateOne(filter, update),
      this.ActivityLog.create(activity),
    ]);

    if (m.status === 'rejected') {
      this.logger.error('memberRemove: failed to update users_monitoring', m.reason);
    }
    if (a.status === 'rejected') {
      this.logger.error('memberRemove: failed to write activity_log', a.reason);
    }

    this.logger.info(
      `Member leave: user=${info.discordUserId} guild=${info.guildId} ` +
        `username="${info.username ?? 'unknown'}"`,
    );

    return {
      info,
      hardDeleted: false,
      monitoringMatched: m.status === 'fulfilled' ? m.value.matchedCount : 0,
      activityLog: a.status === 'fulfilled' ? a.value : null,
    };
  }
}
