import { config } from '../config/index.js';
import { logger } from '../utils/logger.js';
import { ActivityLog, UserMonitoring } from '../database/models/index.js';
import { buildStatusVars } from './presenceAlertTemplates.js';
import { getNotificationService } from '../notifications/index.js';
import { PRESENCE_STATUS_TYPE_KEY } from '../notifications/types/presenceStatus.js';
import { getGuildSettingsService } from './guildSettingsService.js';

/**
 * DAM-16: presence status alerts (online / offline / idle / dnd).
 *
 * Mirrors AlertService (DAM-14) almost line-for-line at the *decision*
 * level, then delegates actual delivery to the DAM-15 notification
 * framework via `notificationService.dispatch({ type: 'presence_status' })`.
 *
 * Gating order (each step writes its own audit row on rejection):
 *   1. Master switch off                                       → silent
 *   2. invalid input / no client                               → silent
 *   3. transition not in the enabled set (e.g. idle off)       → silent
 *   4. dedup window hit (per user × per target status)         → skipped
 *   5. bot subject + includeBots=false                         → silent
 *   6. both surfaces opted out (per-user prefs)                → skipped
 *   7. user muted this specific target status (e.g. {idle})    → skipped
 *   8. resolve targets failed                                  → failed
 *   9. channel surface missing channel                         → failed
 *  10. dispatch through framework — sent / failed (per surface)
 *
 * Called fire-and-forget from PresenceTracker.recordTransition() so a
 * slow Discord API call can never block the existing 3-collection
 * write fanout.
 */

/**
 * Pure: returns true iff this target status is alert-eligible per the
 * options. `enabledTransitions` (explicit list) wins over the per-status
 * toggles when present, otherwise the toggles control. Mirrors the
 * DAM-14 `trackTypes` filter shape.
 */
export function isTransitionEnabled(currentStatus, options) {
  if (!currentStatus) return false;
  if (Array.isArray(options?.trackTransitions) && options.trackTransitions.length > 0) {
    return options.trackTransitions.includes(currentStatus);
  }
  switch (currentStatus) {
    case 'online':
      return Boolean(options?.notifyOnline);
    case 'offline':
      return Boolean(options?.notifyOffline);
    case 'idle':
      return Boolean(options?.notifyIdle);
    case 'dnd':
      return Boolean(options?.notifyDnd);
    default:
      return false;
  }
}

/**
 * Pure: returns true iff the user has muted this specific target
 * status in their notificationPreferences.presenceAlerts.mutedTransitions.
 * Case-insensitive match against the canonical 4 statuses.
 */
export function isTransitionMuted(currentStatus, mutedTransitions) {
  if (!Array.isArray(mutedTransitions) || mutedTransitions.length === 0) return false;
  if (!currentStatus) return false;
  const target = String(currentStatus).toLowerCase();
  const muted = new Set(
    mutedTransitions.map((m) => (m ? String(m).trim().toLowerCase() : null)).filter(Boolean),
  );
  return muted.has(target);
}

/**
 * Pure: combine global + per-user preferences into the effective
 * { channel, dm, mutedTransitions } shape used downstream. Symmetric
 * with alertService.resolveEffectivePreferences (DAM-14) so the
 * notification framework gets the same input shape regardless of
 * which alert type triggered it.
 */
export function resolveEffectivePreferences({ globalOptions, userPrefs }) {
  const channelEnabledGlobal = globalOptions?.enabled && globalOptions?.channelEnabled !== false;
  const channelEnabledUser = userPrefs?.channelEnabled !== false;
  const dmEnabledUser =
    typeof userPrefs?.dmEnabled === 'boolean'
      ? userPrefs.dmEnabled
      : (globalOptions?.dmDefault ?? false);
  const mutedTransitions = Array.isArray(userPrefs?.mutedTransitions)
    ? userPrefs.mutedTransitions
    : [];
  return {
    channel: Boolean(channelEnabledGlobal && channelEnabledUser),
    dm: Boolean(globalOptions?.enabled && dmEnabledUser),
    mutedTransitions,
  };
}

export class PresenceAlertService {
  constructor({
    client,
    activityLogModel = ActivityLog,
    userMonitoringModel = UserMonitoring,
    notificationService = null,
    guildSettingsService = undefined,
    options = config.presenceAlerts,
    log = logger,
  } = {}) {
    this.client = client ?? null;
    this.ActivityLog = activityLogModel;
    this.UserMonitoring = userMonitoringModel;
    this.options = options;
    this.logger = log;
    // DAM-19: per-guild override resolver, lazy. See alertService for
    // the same pattern + rationale.
    if (guildSettingsService === null) {
      this._guildSettingsService = null;
    } else if (guildSettingsService === undefined) {
      this._guildSettingsService = null;
      this._lazyGuildSettings = true;
    } else {
      this._guildSettingsService = guildSettingsService;
    }
    this._notificationServiceOverride = notificationService;

    // Per-instance flapping-protection dedup: key → expiresAt (ms epoch).
    // Independent from AlertService's dedup table — different domain
    // (status changes vs app launches) and different keys.
    this._recentAlerts = new Map();
    this._maxDedupEntries = 10_000;
  }

  setClient(client) {
    this.client = client;
  }

  hasClient() {
    return Boolean(this.client);
  }

  _resolveNotificationService() {
    return this._notificationServiceOverride ?? getNotificationService();
  }

  /**
   * Sliding-window dedup: `userId:guildId:targetStatus` as the key.
   * A user oscillating between online↔offline within the window
   * still produces ONE alert per direction (different target),
   * which is the intuitive behavior.
   */
  _checkAndUpdateDedup(key, now) {
    const windowMs = this.options?.dedupWindowMs ?? 0;
    if (!windowMs || windowMs <= 0) return false;

    const nowMs = now instanceof Date ? now.getTime() : Date.now();
    const expiresAt = this._recentAlerts.get(key);
    if (expiresAt && expiresAt > nowMs) {
      // Refresh the timer — we want "30s since LAST suppression event",
      // not "30s since first alert". Stops a flapping connection from
      // ever escaping the window.
      this._recentAlerts.set(key, nowMs + windowMs);
      return true;
    }
    if (this._recentAlerts.size >= this._maxDedupEntries) {
      for (const [k, exp] of this._recentAlerts.entries()) {
        if (exp <= nowMs) this._recentAlerts.delete(k);
        if (this._recentAlerts.size < this._maxDedupEntries) break;
      }
    }
    this._recentAlerts.set(key, nowMs + windowMs);
    return false;
  }

  resetDedup() {
    this._recentAlerts.clear();
  }

  async getUserPreferences({ discordUserId, guildId }) {
    try {
      const doc = await this.UserMonitoring.findOne({ discordUserId, guildId })
        .select({
          notificationPreferences: 1,
          isBot: 1,
          lastOnlineAt: 1,
          lastOfflineAt: 1,
          lastStatusChangeAt: 1,
        })
        .lean();
      return doc ?? null;
    } catch (error) {
      this.logger.error('presenceAlertService.getUserPreferences failed', error);
      return null;
    }
  }

  async resolveTargets({ discordUserId, guildId }) {
    if (!this.client) return null;
    try {
      const guild =
        this.client.guilds.cache.get(guildId) ??
        (await this.client.guilds.fetch(guildId).catch(() => null));
      if (!guild) return null;

      const member = await guild.members.fetch(discordUserId).catch(() => null);
      const user =
        member?.user ??
        this.client.users.cache.get(discordUserId) ??
        (await this.client.users.fetch(discordUserId).catch(() => null));
      if (!user) return null;

      return { guild, member, user };
    } catch (error) {
      this.logger.error('presenceAlertService.resolveTargets failed', error);
      return null;
    }
  }

  async resolveAlertChannel({ guildId = null } = {}) {
    if (!this.client) return null;
    let channelId = null;
    const settingsSvc = this._resolveGuildSettingsService();
    if (guildId && settingsSvc) {
      try {
        channelId = await settingsSvc.resolveAlertChannelId(guildId, 'presence');
      } catch (err) {
        this.logger.error(
          'presenceAlertService.resolveAlertChannel: guildSettings lookup failed',
          err,
        );
      }
    }
    channelId = channelId || this.options?.channelId || null;
    if (!channelId) return null;
    try {
      const cached = this.client.channels.cache.get(channelId);
      if (cached) return cached;
      return await this.client.channels.fetch(channelId).catch(() => null);
    } catch (error) {
      this.logger.error('presenceAlertService.resolveAlertChannel failed', error);
      return null;
    }
  }

  _resolveGuildSettingsService() {
    if (this._guildSettingsService) return this._guildSettingsService;
    if (!this._lazyGuildSettings) return null;
    this._guildSettingsService = getGuildSettingsService();
    return this._guildSettingsService;
  }

  async writeActivityLog({ activityType, discordUserId, guildId, content, metadata, timestamp }) {
    try {
      await this.ActivityLog.create({
        discordUserId,
        guildId,
        activityType,
        channelId: metadata?.channelId ?? null,
        channelName: null,
        content,
        metadata,
        timestamp: timestamp ?? new Date(),
      });
    } catch (error) {
      this.logger.error(`presenceAlertService: failed to write ${activityType} log`, error);
    }
  }

  /**
   * Main entry point. Fire-and-forget from PresenceTracker.
   *
   * `transition` is the same shape as PresenceTracker emits to
   * `presence_logs` (DAM-4): `{ discordUserId, guildId, previousStatus,
   * currentStatus, timestamp, isBot, ... }`. Returns:
   *
   *   {
   *     sent:             boolean,            // at least one surface delivered
   *     channelDelivered: true | false | null, // null = surface disabled by prefs
   *     dmDelivered:      true | false | null,
   *     reason:           'attempted' | 'disabled' | 'transition-disabled'
   *                     | 'deduped' | 'opted-out' | 'muted' | 'bot-target'
   *                     | 'resolve-failed' | 'invalid-input' | 'no-client',
   *   }
   */
  async notifyStatusChange(transition) {
    if (!this.options?.enabled) return { sent: false, reason: 'disabled' };
    if (!transition?.discordUserId || !transition?.guildId || !transition?.currentStatus) {
      return { sent: false, reason: 'invalid-input' };
    }
    if (!isTransitionEnabled(transition.currentStatus, this.options)) {
      return { sent: false, reason: 'transition-disabled' };
    }

    // Bot filter — quick path before any expensive resolution. The
    // transition payload already carries `isBot` from PresenceTracker.
    if (transition.isBot && !this.options.includeBots) {
      return { sent: false, reason: 'bot-target' };
    }

    if (!this.client) {
      this.logger.debug?.(
        `presenceAlertService called before client attached ` +
          `(user=${transition.discordUserId} status=${transition.currentStatus})`,
      );
      return { sent: false, reason: 'no-client' };
    }

    const timestamp = transition.timestamp instanceof Date ? transition.timestamp : new Date();
    const dedupKey = `${transition.guildId}:${transition.discordUserId}:${transition.currentStatus}`;

    if (this._checkAndUpdateDedup(dedupKey, timestamp)) {
      await this.writeActivityLog({
        activityType: 'presence_alert_skipped',
        discordUserId: transition.discordUserId,
        guildId: transition.guildId,
        content: `Suppressed duplicate ${transition.currentStatus} alert`,
        metadata: {
          reason: 'dedup-window',
          previousStatus: transition.previousStatus ?? null,
          currentStatus: transition.currentStatus,
          windowMs: this.options.dedupWindowMs,
        },
        timestamp,
      });
      return { sent: false, reason: 'deduped' };
    }

    // ── Preference resolution ─────────────────────────────────────────────
    const userDoc = await this.getUserPreferences({
      discordUserId: transition.discordUserId,
      guildId: transition.guildId,
    });

    // Double-check bot filter against the persisted record too — the
    // transition might have come in with isBot undefined (older code path)
    // but the user doc knows.
    if (userDoc?.isBot && !this.options.includeBots) {
      return { sent: false, reason: 'bot-target' };
    }

    const effective = resolveEffectivePreferences({
      globalOptions: this.options,
      userPrefs: userDoc?.notificationPreferences?.presenceAlerts ?? null,
    });

    if (isTransitionMuted(transition.currentStatus, effective.mutedTransitions)) {
      await this.writeActivityLog({
        activityType: 'presence_alert_skipped',
        discordUserId: transition.discordUserId,
        guildId: transition.guildId,
        content: `Alert muted by user for ${transition.currentStatus} transitions`,
        metadata: {
          reason: 'muted-transition',
          currentStatus: transition.currentStatus,
          mutedTransitions: effective.mutedTransitions,
        },
        timestamp,
      });
      return { sent: false, reason: 'muted' };
    }

    if (!effective.channel && !effective.dm) {
      await this.writeActivityLog({
        activityType: 'presence_alert_skipped',
        discordUserId: transition.discordUserId,
        guildId: transition.guildId,
        content: 'Alert skipped — both channel and DM disabled for user',
        metadata: {
          reason: 'opted-out',
          channelEnabledGlobal: this.options.channelEnabled,
          channelEnabledUser: userDoc?.notificationPreferences?.presenceAlerts?.channelEnabled,
          dmEnabledUser: userDoc?.notificationPreferences?.presenceAlerts?.dmEnabled,
          currentStatus: transition.currentStatus,
        },
        timestamp,
      });
      return { sent: false, reason: 'opted-out' };
    }

    // ── Resolve Discord targets ──────────────────────────────────────────
    const targets = await this.resolveTargets({
      discordUserId: transition.discordUserId,
      guildId: transition.guildId,
    });
    if (!targets) {
      await this.writeActivityLog({
        activityType: 'presence_alert_failed',
        discordUserId: transition.discordUserId,
        guildId: transition.guildId,
        content: 'Could not resolve user/guild for presence alert',
        metadata: {
          reason: 'resolve-failed',
          currentStatus: transition.currentStatus,
        },
        timestamp,
      });
      return { sent: false, reason: 'resolve-failed' };
    }
    const { user, member, guild } = targets;

    if (user.bot && !this.options.includeBots) {
      return { sent: false, reason: 'bot-target' };
    }

    // Build the template vars ONCE (shared across surfaces). The
    // monitoring doc supplies lastOnlineAt / lastOfflineAt / etc for
    // the `{awayDuration}` / `{sessionDuration}` placeholders.
    const vars = buildStatusVars({
      transition,
      user,
      member,
      guild,
      botUser: this.client.user,
      monitoring: userDoc,
    });

    // ── Resolve channel target (only when channel surface is enabled) ────
    let resolvedChannel = null;
    let channelPreDispatchOutcome = null;
    if (effective.channel) {
      resolvedChannel = await this.resolveAlertChannel({ guildId: transition.guildId });
      if (!resolvedChannel) {
        await this.writeActivityLog({
          activityType: 'presence_alert_failed',
          discordUserId: transition.discordUserId,
          guildId: transition.guildId,
          content: 'Channel alert skipped — channel not configured / not found',
          metadata: {
            surface: 'channel',
            reason: 'no-channel',
            configuredChannelId: this.options?.channelId ?? null,
            currentStatus: transition.currentStatus,
          },
          timestamp,
        });
        channelPreDispatchOutcome = 'failed';
      } else if (typeof resolvedChannel.send !== 'function') {
        await this.writeActivityLog({
          activityType: 'presence_alert_failed',
          discordUserId: transition.discordUserId,
          guildId: transition.guildId,
          content: `Channel ${resolvedChannel.id} is not text-sendable`,
          metadata: {
            surface: 'channel',
            reason: 'channel-not-sendable',
            channelId: resolvedChannel.id,
            currentStatus: transition.currentStatus,
          },
          timestamp,
        });
        channelPreDispatchOutcome = 'failed';
        resolvedChannel = null;
      }
    }

    // DAM-17: webhook surface — server-level broadcast mirror, gated
    // by the same per-user channel preference (privacy-safe default).
    const webhookTarget = this._buildWebhookTarget();
    const webhookEnabled = effective.channel && Boolean(webhookTarget);

    const adapters = [];
    if (effective.channel && resolvedChannel) adapters.push('channel');
    if (effective.dm) adapters.push('dm');
    if (webhookEnabled) adapters.push('webhook');

    let channelDeliveredFlag = effective.channel
      ? channelPreDispatchOutcome === 'failed'
        ? false
        : false
      : null;
    let dmDeliveredFlag = effective.dm ? false : null;
    let webhookDeliveredFlag = webhookEnabled ? false : null;

    if (adapters.length === 0) {
      return {
        sent: false,
        channelDelivered: channelDeliveredFlag,
        dmDelivered: dmDeliveredFlag,
        webhookDelivered: webhookDeliveredFlag,
        reason: 'attempted',
      };
    }

    // DAM-19: pre-resolve guild-level template overrides for the
    // presenceStatus type. Same lazy-singleton pattern as appLaunch.
    let templateOverrides = null;
    const settingsSvc = this._resolveGuildSettingsService();
    if (settingsSvc && transition.guildId) {
      try {
        const s = await settingsSvc.get(transition.guildId);
        templateOverrides = s.templates?.presenceStatus ?? null;
      } catch (err) {
        this.logger.error('presenceAlertService.notifyStatusChange: template lookup failed', err);
      }
    }

    const notificationService = this._resolveNotificationService();
    const dispatchResult = await notificationService.dispatch({
      type: PRESENCE_STATUS_TYPE_KEY,
      payload: {
        transition,
        vars,
        templateOverrides,
      },
      recipient: {
        channel: resolvedChannel,
        dm: user,
        webhook: webhookTarget,
      },
      routing: { adapters },
      correlation: {
        discordUserId: transition.discordUserId,
        guildId: transition.guildId,
      },
      timestamp,
    });

    if (dispatchResult.surfaces.channel) {
      channelDeliveredFlag = dispatchResult.surfaces.channel.delivered;
    }
    if (dispatchResult.surfaces.dm) {
      dmDeliveredFlag = dispatchResult.surfaces.dm.delivered;
    }
    if (dispatchResult.surfaces.webhook) {
      webhookDeliveredFlag = dispatchResult.surfaces.webhook.delivered;
    }

    return {
      sent: dispatchResult.anySent === true,
      channelDelivered: channelDeliveredFlag,
      dmDelivered: dmDeliveredFlag,
      webhookDelivered: webhookDeliveredFlag,
      reason: 'attempted',
    };
  }

  /**
   * DAM-17: build the webhook target envelope from config. Returns
   * null when no URL is configured — the caller treats null as
   * "skip the webhook surface".
   */
  _buildWebhookTarget() {
    const url = this.options?.webhookUrl;
    if (!url) return null;
    return {
      url,
      format: this.options?.webhookFormat ?? 'discord',
      username: this.client?.user?.username ?? 'Monitoring Bot',
    };
  }
}

let defaultInstance = null;
export function getPresenceAlertService() {
  if (!defaultInstance) defaultInstance = new PresenceAlertService();
  return defaultInstance;
}
export function setPresenceAlertClient(client) {
  getPresenceAlertService().setClient(client);
}
export function resetPresenceAlertServiceSingleton() {
  defaultInstance = null;
}
