import { config } from '../config/index.js';
import { logger } from '../utils/logger.js';
import { ActivityLog, UserMonitoring } from '../database/models/index.js';
import { formatDuration } from './reminderTemplates.js';

export function clampSnoozeDuration(requestedMs, { min, max, fallback }) {
  const candidate = Number.isFinite(requestedMs) ? requestedMs : fallback;
  if (candidate < min) return min;
  if (candidate > max) return max;
  return candidate;
}

export function isSnoozedAt(snoozedUntil, now = Date.now()) {
  if (!snoozedUntil) return false;
  const ms =
    snoozedUntil instanceof Date ? snoozedUntil.getTime() : new Date(snoozedUntil).getTime();
  return Number.isFinite(ms) && ms > now;
}

/**
 * Manages reminder snooze state. Snooze is stored on `users_monitoring` per
 * `(discordUserId, guildId)` — i.e. snooze is scoped to a single monitoring
 * relationship, not to the user globally. When a user reacts to a reminder
 * DM, the originating guild is recovered by looking up the
 * `dm_reminder_sent` activity_log row that produced that message.
 */
export class SnoozeService {
  constructor({
    userMonitoringModel = UserMonitoring,
    activityLogModel = ActivityLog,
    options = config.snooze,
    log = logger,
  } = {}) {
    this.UserMonitoring = userMonitoringModel;
    this.ActivityLog = activityLogModel;
    this.options = options;
    this.logger = log;
  }

  /**
   * Apply a snooze to `(discordUserId, guildId)`. Always resolves; logs and
   * returns `null` if the monitoring record doesn't exist.
   *
   * Returns `{ snoozedUntil, durationMs, reason }` on success.
   */
  async applySnooze({
    discordUserId,
    guildId,
    durationMs,
    reason = 'manual',
    sourceMessageId = null,
  }) {
    if (!discordUserId || !guildId) {
      this.logger.warn('snoozeService.applySnooze: missing discordUserId/guildId');
      return null;
    }

    const clamped = clampSnoozeDuration(durationMs, {
      min: this.options.minDurationMs,
      max: this.options.maxDurationMs,
      fallback: this.options.defaultDurationMs,
    });
    const now = new Date();
    const until = new Date(now.getTime() + clamped);

    const result = await this.UserMonitoring.updateOne(
      { discordUserId, guildId },
      {
        $set: {
          snoozedUntil: until,
          snoozedAt: now,
          snoozeReason: reason,
          lastSnoozeDurationMs: clamped,
        },
        $inc: { snoozeCount: 1 },
      },
    );

    if ((result.matchedCount ?? 0) === 0) {
      this.logger.warn(
        `snoozeService.applySnooze: no users_monitoring record for ` +
          `${guildId}:${discordUserId} — skipping audit row.`,
      );
      return null;
    }

    try {
      await this.ActivityLog.create({
        discordUserId,
        guildId,
        activityType: 'reminder_snoozed',
        channelId: null,
        channelName: null,
        content: `Snooze activated for ${formatDuration(clamped)} (reason=${reason})`,
        metadata: {
          durationMs: clamped,
          requestedDurationMs: Number.isFinite(durationMs) ? durationMs : null,
          snoozedUntil: until,
          reason,
          sourceMessageId,
        },
        timestamp: now,
      });
    } catch (error) {
      this.logger.error('snoozeService: failed to write reminder_snoozed log', error);
    }

    this.logger.info(
      `Snooze applied: ${guildId}:${discordUserId} until ${until.toISOString()} ` +
        `(duration=${formatDuration(clamped)}, reason=${reason}).`,
    );

    return { snoozedUntil: until, durationMs: clamped, reason };
  }

  /**
   * Read snooze state for `(discordUserId, guildId)`. Returns
   * `{ isSnoozed, snoozedUntil }`. Always resolves — never throws.
   */
  async getSnoozeState({ discordUserId, guildId }) {
    try {
      const doc = await this.UserMonitoring.findOne(
        { discordUserId, guildId },
        { snoozedUntil: 1, snoozedAt: 1 },
      ).lean();
      const snoozedUntil = doc?.snoozedUntil ?? null;
      return {
        isSnoozed: isSnoozedAt(snoozedUntil),
        snoozedUntil: snoozedUntil ?? null,
        snoozedAt: doc?.snoozedAt ?? null,
      };
    } catch (error) {
      this.logger.error('snoozeService.getSnoozeState failed', error);
      return { isSnoozed: false, snoozedUntil: null, snoozedAt: null };
    }
  }

  /**
   * Clear snooze for `(discordUserId, guildId)`. Useful for an admin command
   * or when manually un-snoozing. Does not write an audit row by default;
   * caller can do that if desired.
   */
  async clearSnooze({ discordUserId, guildId }) {
    const result = await this.UserMonitoring.updateOne(
      { discordUserId, guildId },
      { $set: { snoozedUntil: null, snoozedAt: null, snoozeReason: null } },
    );
    return (result.modifiedCount ?? 0) > 0;
  }

  /**
   * Resolve a DM reaction into a snooze action. The reacted message MUST have
   * been a `dm_reminder_sent` row in `activity_logs` — that's where we find
   * the `(discordUserId, guildId)` pair. If the message is not one of ours
   * (or the reactor doesn't match the original recipient), returns `null`.
   */
  async handleReactionSnooze({ reactorUserId, messageId, durationMs }) {
    if (!this.options.enabled || !this.options.reactEnabled) {
      this.logger.debug?.(
        `snoozeService: react snooze disabled by config — ignoring reaction from ${reactorUserId}.`,
      );
      return null;
    }
    if (!messageId || !reactorUserId) return null;

    let log;
    try {
      log = await this.ActivityLog.findOne({
        activityType: 'dm_reminder_sent',
        'metadata.messageId': messageId,
      }).lean();
    } catch (error) {
      this.logger.error('snoozeService.handleReactionSnooze: lookup failed', error);
      return null;
    }

    if (!log) {
      // The reaction is on a message we didn't send (or on an unknown DM).
      this.logger.debug?.(
        `snoozeService: no dm_reminder_sent row for messageId=${messageId} — ignoring reaction.`,
      );
      return null;
    }

    if (log.discordUserId !== reactorUserId) {
      this.logger.warn(
        `snoozeService: reactor ${reactorUserId} does not match DM recipient ` +
          `${log.discordUserId} (messageId=${messageId}). Ignoring.`,
      );
      return null;
    }

    return await this.applySnooze({
      discordUserId: log.discordUserId,
      guildId: log.guildId,
      durationMs: durationMs ?? this.options.defaultDurationMs,
      reason: 'react',
      sourceMessageId: messageId,
    });
  }
}

let defaultInstance = null;
export function getSnoozeService() {
  if (!defaultInstance) defaultInstance = new SnoozeService();
  return defaultInstance;
}
export function resetSnoozeServiceSingleton() {
  defaultInstance = null;
}
