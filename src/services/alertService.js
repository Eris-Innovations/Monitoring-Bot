import { config } from '../config/index.js';
import { logger } from '../utils/logger.js';
import { ActivityLog, UserMonitoring } from '../database/models/index.js';
import { buildLaunchVars } from './alertTemplates.js';
import {
  classifyError,
  getNotificationService,
  isUnreachableUserError,
} from '../notifications/index.js';
import { APP_LAUNCH_TYPE_KEY } from '../notifications/types/appLaunch.js';
import { getGuildSettingsService } from './guildSettingsService.js';

/**
 * DAM-14 + DAM-15: application launch alerts.
 *
 * DAM-14 introduced the channel + DM alert surfaces. DAM-15 split the
 * service in two:
 *
 *   - AlertService (THIS FILE) — owns the *decision* layer:
 *       master switch, type filter, dedup window, user preferences,
 *       muted-app list, opt-out audit. Writes `app_alert_skipped`
 *       rows for everything it intentionally suppresses.
 *
 *   - NotificationService (src/notifications/) — owns the *delivery*
 *       layer: rendering through the registered `app_launch` type,
 *       per-adapter send + retry-with-backoff, audit rows for the
 *       actual delivery attempts (`app_alert_sent` / `app_alert_failed`).
 *
 * Net effect: AlertService.notifyAppLaunch's public shape is unchanged
 * (so the AppSessionTracker integration and all callers keep working),
 * but transient-error retries, structured error classification, and
 * extensibility to other notification types are now free.
 */

// Back-compat: kept ONLY so existing callers (and the DAM-14 test
// suite) can keep importing `classifyDeliveryError`. New code should
// reach for `classifyError` from src/notifications/ instead.
export function classifyDeliveryError(error) {
  const c = classifyError(error);
  return {
    code: c.code,
    status: c.status,
    unreachable: isUnreachableUserError(c),
  };
}

/**
 * Pure: returns true iff this activity type should fire an alert based on
 * config. Defensive against malformed config (empty list / non-array).
 */
export function isAlertTypeEnabled(type, options) {
  if (!type) return false;
  const types = options?.trackTypes;
  if (!Array.isArray(types) || types.length === 0) return false;
  return types.includes(type);
}

/**
 * Pure: case-insensitive membership check against `mutedApps`. Mirrors
 * the matching strategy in DAM-13 (applicationFilter): tries
 * applicationId, name, and applicationKey so users can mute apps
 * however they prefer.
 */
export function isAppMuted(summary, mutedApps) {
  if (!Array.isArray(mutedApps) || mutedApps.length === 0) return false;
  const candidates = [
    summary?.applicationId ? String(summary.applicationId).toLowerCase() : null,
    summary?.name ? String(summary.name).toLowerCase() : null,
    summary?.key ? String(summary.key).toLowerCase() : null,
  ];
  const muted = new Set(
    mutedApps.map((m) => (m ? String(m).trim().toLowerCase() : null)).filter(Boolean),
  );
  return candidates.some((c) => c && muted.has(c));
}

/**
 * Pure: combine global config + per-user preferences into the effective
 * { channel, dm, mutedApps } shape used for delivery decisions.
 */
export function resolveEffectivePreferences({ globalOptions, userPrefs }) {
  const channelEnabledGlobal = globalOptions?.enabled && globalOptions?.channelEnabled !== false;
  const channelEnabledUser = userPrefs?.channelEnabled !== false; // default true
  const dmEnabledUser =
    typeof userPrefs?.dmEnabled === 'boolean'
      ? userPrefs.dmEnabled
      : (globalOptions?.dmDefault ?? false);
  const mutedApps = Array.isArray(userPrefs?.mutedApps) ? userPrefs.mutedApps : [];
  return {
    channel: Boolean(channelEnabledGlobal && channelEnabledUser),
    dm: Boolean(globalOptions?.enabled && dmEnabledUser),
    mutedApps,
  };
}

export class AlertService {
  constructor({
    client,
    activityLogModel = ActivityLog,
    userMonitoringModel = UserMonitoring,
    notificationService = null, // null → resolve via singleton at fire-time
    guildSettingsService = undefined, // undefined → lazy singleton; null → disable lookup
    options = config.appAlerts,
    log = logger,
  } = {}) {
    this.client = client ?? null;
    this.ActivityLog = activityLogModel;
    this.UserMonitoring = userMonitoringModel;
    this.options = options;
    this.logger = log;
    this._notificationServiceOverride = notificationService;
    // DAM-19: guild-level alert channel override lookup. Lazy-resolved
    // via the singleton on first call when undefined; explicit `null`
    // disables the lookup entirely (used by older tests that don't
    // boot the singleton).
    if (guildSettingsService === null) {
      this._guildSettingsService = null;
    } else if (guildSettingsService === undefined) {
      // Resolved on first use to avoid a hard import cycle at boot.
      this._guildSettingsService = null;
      this._lazyGuildSettings = true;
    } else {
      this._guildSettingsService = guildSettingsService;
    }

    // In-memory dedup: key -> expiresAt (ms epoch). Per-instance state
    // (not framework state), survives only while the process is up.
    this._recentAlerts = new Map();
    this._maxDedupEntries = 10_000;
  }

  setClient(client) {
    this.client = client;
  }

  hasClient() {
    return Boolean(this.client);
  }

  /** Resolve the notification framework lazily (after potential client attach). */
  _resolveNotificationService() {
    return this._notificationServiceOverride ?? getNotificationService();
  }

  /**
   * Lazy-resolve the guild settings singleton on first call. We don't
   * eagerly resolve in the constructor because tests construct
   * AlertService before the singleton's Mongo connection exists; the
   * lazy form lets them keep working without explicit null-injection.
   */
  _resolveGuildSettingsService() {
    if (this._guildSettingsService) return this._guildSettingsService;
    if (!this._lazyGuildSettings) return null;
    this._guildSettingsService = getGuildSettingsService();
    return this._guildSettingsService;
  }

  /** Sliding-window dedup: see DAM-14 README for the rationale. */
  _checkAndUpdateDedup(key, now) {
    const windowMs = this.options?.dedupWindowMs ?? 0;
    if (!windowMs || windowMs <= 0) return false;

    const nowMs = now instanceof Date ? now.getTime() : Date.now();
    const expiresAt = this._recentAlerts.get(key);
    if (expiresAt && expiresAt > nowMs) {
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
        .select({ notificationPreferences: 1, isBot: 1 })
        .lean();
      return doc ?? null;
    } catch (error) {
      this.logger.error('alertService.getUserPreferences failed', error);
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
      this.logger.error('alertService.resolveTargets failed', error);
      return null;
    }
  }

  /**
   * Resolve the channel to post app launch announcements into.
   * DAM-19: per-guild override from `guild_settings.alerts.appChannelId`
   * takes precedence over the env-config channel ID. The guild-settings
   * service is read with a 30s TTL cache, so this stays cheap even on
   * busy servers. Falls through to env config when:
   *   - no guildId was supplied (legacy callers / tests)
   *   - no override is set for the guild
   *   - the override read failed (service swallows errors and returns null)
   */
  async resolveAlertChannel({ guildId = null } = {}) {
    if (!this.client) return null;
    let channelId = null;
    const settingsSvc = this._resolveGuildSettingsService();
    if (guildId && settingsSvc) {
      try {
        channelId = await settingsSvc.resolveAlertChannelId(guildId, 'app');
      } catch (err) {
        this.logger.error('alertService.resolveAlertChannel: guildSettings lookup failed', err);
      }
    }
    channelId = channelId || this.options?.channelId || null;
    if (!channelId) return null;
    try {
      const cached = this.client.channels.cache.get(channelId);
      if (cached) return cached;
      return await this.client.channels.fetch(channelId).catch(() => null);
    } catch (error) {
      this.logger.error('alertService.resolveAlertChannel failed', error);
      return null;
    }
  }

  /**
   * Skipped/failed-pre-dispatch audit writer. The notification framework
   * writes its OWN rows for delivery attempts; this method only handles
   * rows that AlertService itself produces (skipped, resolve-failed,
   * no-channel before-dispatch). Keeping the writer here means the
   * activity_log shape stays identical to the DAM-14 baseline.
   */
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
      this.logger.error(`alertService: failed to write ${activityType} log`, error);
    }
  }

  /**
   * Main entry point. Called fire-and-forget from
   * AppSessionTracker.openSession() on a TRUE new-session create.
   * Never throws.
   *
   * Return shape (back-compat with pre-DAM-15 callers):
   *
   *   {
   *     sent:             boolean,            // at least one surface delivered
   *     channelDelivered: true | false | null, // null = surface disabled by prefs
   *     dmDelivered:      true | false | null,
   *     reason:           'attempted' | 'disabled' | 'type-disabled' | 'deduped'
   *                     | 'opted-out' | 'muted' | 'bot-target' | 'resolve-failed'
   *                     | 'invalid-input' | 'no-client',
   *   }
   */
  async notifyAppLaunch({
    discordUserId,
    guildId,
    summary,
    sessionId = null,
    timestamp = new Date(),
  }) {
    if (!this.options?.enabled) return { sent: false, reason: 'disabled' };
    if (!discordUserId || !guildId || !summary) {
      return { sent: false, reason: 'invalid-input' };
    }
    if (!isAlertTypeEnabled(summary.type, this.options)) {
      return { sent: false, reason: 'type-disabled' };
    }
    if (!this.client) {
      this.logger.debug?.(
        `alertService.notifyAppLaunch called before client attached ` +
          `(user=${discordUserId} app=${summary.key})`,
      );
      return { sent: false, reason: 'no-client' };
    }

    // ── Dedup window ──────────────────────────────────────────────────────
    const dedupKey = `${guildId}:${discordUserId}:${summary.key}:launch`;
    if (this._checkAndUpdateDedup(dedupKey, timestamp)) {
      await this.writeActivityLog({
        activityType: 'app_alert_skipped',
        discordUserId,
        guildId,
        content: `Suppressed duplicate alert for ${summary.name ?? summary.key}`,
        metadata: {
          reason: 'dedup-window',
          applicationKey: summary.key,
          applicationId: summary.applicationId ?? null,
          applicationName: summary.name ?? null,
          windowMs: this.options.dedupWindowMs,
          sessionId,
        },
        timestamp,
      });
      return { sent: false, reason: 'deduped' };
    }

    // ── Preference resolution ─────────────────────────────────────────────
    const userDoc = await this.getUserPreferences({ discordUserId, guildId });
    if (userDoc?.isBot && !this.options.includeBots) {
      return { sent: false, reason: 'bot-target' };
    }
    const effective = resolveEffectivePreferences({
      globalOptions: this.options,
      userPrefs: userDoc?.notificationPreferences?.appAlerts ?? null,
    });

    if (isAppMuted(summary, effective.mutedApps)) {
      await this.writeActivityLog({
        activityType: 'app_alert_skipped',
        discordUserId,
        guildId,
        content: `Alert muted for ${summary.name ?? summary.key} by user preference`,
        metadata: {
          reason: 'muted-app',
          applicationKey: summary.key,
          applicationName: summary.name ?? null,
          sessionId,
        },
        timestamp,
      });
      return { sent: false, reason: 'muted' };
    }

    if (!effective.channel && !effective.dm) {
      await this.writeActivityLog({
        activityType: 'app_alert_skipped',
        discordUserId,
        guildId,
        content: `Alert skipped — both channel and DM disabled`,
        metadata: {
          reason: 'opted-out',
          channelEnabledGlobal: this.options.channelEnabled,
          channelEnabledUser: userDoc?.notificationPreferences?.appAlerts?.channelEnabled,
          dmEnabledUser: userDoc?.notificationPreferences?.appAlerts?.dmEnabled,
          applicationKey: summary.key,
          sessionId,
        },
        timestamp,
      });
      return { sent: false, reason: 'opted-out' };
    }

    // ── Resolve Discord targets ───────────────────────────────────────────
    const targets = await this.resolveTargets({ discordUserId, guildId });
    if (!targets) {
      await this.writeActivityLog({
        activityType: 'app_alert_failed',
        discordUserId,
        guildId,
        content: 'Could not resolve user/guild for app launch alert',
        metadata: {
          reason: 'resolve-failed',
          applicationKey: summary.key,
          sessionId,
        },
        timestamp,
      });
      return { sent: false, reason: 'resolve-failed' };
    }
    const { user, member, guild } = targets;

    if (user.bot && !this.options.includeBots) {
      return { sent: false, reason: 'bot-target' };
    }

    // ── Build template vars (single render context shared across surfaces)
    const vars = buildLaunchVars({
      summary,
      user,
      member,
      guild,
      botUser: this.client.user,
      session: { id: sessionId, startedAt: summary.startedAt ?? timestamp },
    });

    // ── Resolve channel target (only when channel surface is enabled) ────
    // We write our OWN no-channel audit row here rather than relying on
    // the framework's silent skip, because that's the failure mode the
    // DAM-14 tests assert ('app_alert_failed' with reason='no-channel').
    let resolvedChannel = null;
    let channelPreDispatchOutcome = null; // 'failed' | null
    if (effective.channel) {
      resolvedChannel = await this.resolveAlertChannel({ guildId });
      if (!resolvedChannel) {
        await this.writeActivityLog({
          activityType: 'app_alert_failed',
          discordUserId,
          guildId,
          content: 'Channel alert skipped — channel not configured / not found',
          metadata: {
            surface: 'channel',
            reason: 'no-channel',
            configuredChannelId: this.options?.channelId ?? null,
            applicationKey: summary.key,
            sessionId,
          },
          timestamp,
        });
        channelPreDispatchOutcome = 'failed';
      } else if (typeof resolvedChannel.send !== 'function') {
        await this.writeActivityLog({
          activityType: 'app_alert_failed',
          discordUserId,
          guildId,
          content: `Channel ${resolvedChannel.id} is not text-sendable`,
          metadata: {
            surface: 'channel',
            reason: 'channel-not-sendable',
            channelId: resolvedChannel.id,
            applicationKey: summary.key,
            sessionId,
          },
          timestamp,
        });
        channelPreDispatchOutcome = 'failed';
        resolvedChannel = null;
      }
    }

    // ── Build the dispatch envelope ───────────────────────────────────────
    // DAM-17: webhook surface is gated by the same channel decision —
    // a user who suppressed channel announcements about themselves
    // doesn't want their data shipped to an external receiver either.
    // The webhook is an admin-level mirror of the in-Discord channel
    // post, not an independent broadcast channel.
    const webhookTarget = this._buildWebhookTarget();
    const webhookEnabled = effective.channel && Boolean(webhookTarget);

    const adapters = [];
    if (effective.channel && resolvedChannel) adapters.push('channel');
    if (effective.dm) adapters.push('dm');
    if (webhookEnabled) adapters.push('webhook');

    // Result flag conventions (preserved from DAM-14):
    //   null  → surface disabled by preferences (never attempted)
    //   false → surface attempted but failed (or pre-dispatch fail)
    //   true  → surface delivered
    let channelDeliveredFlag = effective.channel
      ? channelPreDispatchOutcome === 'failed'
        ? false
        : false // will be updated by dispatch result
      : null;
    let dmDeliveredFlag = effective.dm ? false : null;
    let webhookDeliveredFlag = webhookEnabled ? false : null;

    if (adapters.length === 0) {
      // Every enabled surface either was disabled or pre-failed. Nothing
      // for the framework to do, but return shape stays consistent.
      return {
        sent: false,
        channelDelivered: channelDeliveredFlag,
        dmDelivered: dmDeliveredFlag,
        webhookDelivered: webhookDeliveredFlag,
        reason: 'attempted',
      };
    }

    // DAM-19: pre-resolve guild-level template overrides so
    // buildMessage stays synchronous in the notification framework.
    // Missing service or read failure → null → env/default templates.
    let templateOverrides = null;
    const settingsSvc = this._resolveGuildSettingsService();
    if (settingsSvc && guildId) {
      try {
        const s = await settingsSvc.get(guildId);
        templateOverrides = s.templates?.appLaunch ?? null;
      } catch (err) {
        this.logger.error('alertService.notifyAppLaunch: template lookup failed', err);
      }
    }

    const notificationService = this._resolveNotificationService();
    const dispatchResult = await notificationService.dispatch({
      type: APP_LAUNCH_TYPE_KEY,
      payload: { summary, vars, sessionId, templateOverrides },
      recipient: {
        channel: resolvedChannel,
        dm: user,
        webhook: webhookTarget,
      },
      routing: { adapters },
      correlation: { discordUserId, guildId, sessionId },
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
   * null when no URL is configured — the caller treats null as "skip
   * the webhook surface". The bot's display name is forwarded as
   * `username` so Discord webhooks render correctly out of the box.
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
export function getAlertService() {
  if (!defaultInstance) defaultInstance = new AlertService();
  return defaultInstance;
}
export function setAlertClient(client) {
  getAlertService().setClient(client);
}
export function resetAlertServiceSingleton() {
  defaultInstance = null;
}
