import { EmbedBuilder } from 'discord.js';
import { config } from '../config/index.js';
import { logger } from '../utils/logger.js';
import { ActivityLog, UserMonitoring } from '../database/models/index.js';
import { TEMPLATE_KEYS, buildLaunchVars, getTemplate, renderTemplate } from './alertTemplates.js';

/**
 * DAM-14: application launch / lifecycle alerts.
 *
 * Triggered by AppSessionTracker.openSession() on a SUCCESSFUL new-session
 * create (not on the dedup-refresh branch). Two delivery surfaces:
 *
 *   - **Channel**  : public announcement in `config.appAlerts.channelId`.
 *                    Suppressed per-user via
 *                    notificationPreferences.appAlerts.channelEnabled.
 *   - **DM**       : opt-in audit DM to the launcher themselves.
 *                    Off by default; enabled via
 *                    notificationPreferences.appAlerts.dmEnabled.
 *
 * Failures never throw out — every surface is wrapped in try/catch and
 * the outcome is persisted to activity_logs (`app_alert_sent` /
 * `app_alert_failed` / `app_alert_skipped`). The two surfaces run in
 * parallel via `Promise.allSettled` so one failing channel never blocks
 * the other DM (and vice versa).
 */

// Discord API codes we recognize as "user-side, do not retry" — mirrors
// reminderService.UNREACHABLE_USER_CODES.
const UNREACHABLE_USER_CODES = new Set([
  50007, // Cannot send messages to this user
  10013, // Unknown user
  10003, // Unknown channel
  20026, // Cannot DM a bot
  50001, // Missing access
  50013, // Missing permissions
]);

export function classifyDeliveryError(error) {
  const code = error?.code ?? error?.rawError?.code ?? null;
  const status = error?.status ?? error?.httpStatus ?? null;
  const unreachable = code !== null && code !== undefined && UNREACHABLE_USER_CODES.has(code);
  return { code, status, unreachable };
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
 * { channel, dm, mutedApps } shape used for delivery decisions. A `null`
 * userPrefs (no monitoring row / no subdoc) means we apply DEFAULTS:
 * channel ON, DM follows global `dmDefault`, no mutes.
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
    options = config.appAlerts,
    log = logger,
  } = {}) {
    this.client = client ?? null;
    this.ActivityLog = activityLogModel;
    this.UserMonitoring = userMonitoringModel;
    this.options = options;
    this.logger = log;

    // In-memory dedup: key -> expiresAt (ms epoch). Survives only while
    // the process is up. Restart-resilience for DAM-12's dedupOpen path
    // handles the cross-restart case (no new session ⇒ no alert).
    this._recentAlerts = new Map();
    this._maxDedupEntries = 10_000; // hard cap to bound memory
  }

  setClient(client) {
    this.client = client;
  }

  hasClient() {
    return Boolean(this.client);
  }

  /**
   * Returns true iff we've seen this (user, app, event) within the
   * configured dedup window. Side-effect: refreshes the entry's expiry
   * on a hit (sliding window), records a new entry on a miss.
   */
  _checkAndUpdateDedup(key, now) {
    const windowMs = this.options?.dedupWindowMs ?? 0;
    if (!windowMs || windowMs <= 0) return false;

    const nowMs = now instanceof Date ? now.getTime() : Date.now();
    const expiresAt = this._recentAlerts.get(key);
    if (expiresAt && expiresAt > nowMs) {
      // Sliding window: refresh expiry so rapid-fire repeats stay
      // suppressed for the full window from the LAST attempt.
      this._recentAlerts.set(key, nowMs + windowMs);
      return true;
    }
    // Cheap eviction: when the map gets too large, dump expired entries
    // before adding the new one. Worst case is O(n), but only on the
    // overflow path so amortized cost is low.
    if (this._recentAlerts.size >= this._maxDedupEntries) {
      for (const [k, exp] of this._recentAlerts.entries()) {
        if (exp <= nowMs) this._recentAlerts.delete(k);
        if (this._recentAlerts.size < this._maxDedupEntries) break;
      }
    }
    this._recentAlerts.set(key, nowMs + windowMs);
    return false;
  }

  /** Test hook — clears the dedup cache. */
  resetDedup() {
    this._recentAlerts.clear();
  }

  /**
   * Resolve a user's monitoring record (preferences live on it). Returns
   * the lean doc or null. Errors are swallowed and logged — alerts must
   * never be the reason a session open fails.
   */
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

  async resolveAlertChannel() {
    if (!this.client) return null;
    const channelId = this.options?.channelId;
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

  buildChannelMessage(vars) {
    const tpl = getTemplate(TEMPLATE_KEYS.APP_LAUNCH_CHANNEL);
    const title = renderTemplate(tpl.title, vars);
    const body = renderTemplate(tpl.body, vars);
    const footer = renderTemplate(tpl.footer, vars);
    const embed = new EmbedBuilder()
      .setTitle(title)
      .setDescription(body)
      .setTimestamp(new Date())
      .setFooter({ text: footer });
    return { embed, title, body, footer };
  }

  buildDmMessage(vars) {
    const tpl = getTemplate(TEMPLATE_KEYS.APP_LAUNCH_DM);
    const title = renderTemplate(tpl.title, vars);
    const body = renderTemplate(tpl.body, vars);
    const footer = renderTemplate(tpl.footer, vars);
    const embed = new EmbedBuilder()
      .setTitle(title)
      .setDescription(body)
      .setTimestamp(new Date())
      .setFooter({ text: footer });
    return { embed, title, body, footer };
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
      this.logger.error(`alertService: failed to write ${activityType} log`, error);
    }
  }

  /**
   * Main entry point. Called fire-and-forget from
   * AppSessionTracker.openSession() on a TRUE new-session create.
   *
   * Returns a small result object for tests; production callers ignore
   * the return value. Never throws.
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
      // We're being called before client attachment (very early boot or
      // tests). Skip silently — no audit row because nothing was even
      // attempted at the Discord layer.
      this.logger.debug?.(
        `alertService.notifyAppLaunch called before client attached ` +
          `(user=${discordUserId} app=${summary.key})`,
      );
      return { sent: false, reason: 'no-client' };
    }

    // Dedup window: suppress repeats within the configured ms. The key
    // includes the activity type so a user could (legitimately) trigger
    // both a `playing` and a `listening` alert for the same app id.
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
      // Both surfaces opted out — write an audit row so admins can see
      // the alert was intentionally suppressed.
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

    // Honor includeBots at the Discord-resolved-user level too, in case
    // the monitoring record's `isBot` was stale.
    if (user.bot && !this.options.includeBots) {
      return { sent: false, reason: 'bot-target' };
    }

    const vars = buildLaunchVars({
      summary,
      user,
      member,
      guild,
      botUser: this.client.user,
      session: { id: sessionId, startedAt: summary.startedAt ?? timestamp },
    });

    // Fire both surfaces in parallel. Each is independently logged so an
    // ops viewer can see exactly which surface succeeded/failed.
    const work = [];
    if (effective.channel) {
      work.push(this._sendChannel({ vars, summary, discordUserId, guildId, sessionId, timestamp }));
    }
    if (effective.dm) {
      work.push(
        this._sendDm({ vars, summary, user, discordUserId, guildId, sessionId, timestamp }),
      );
    }
    const results = await Promise.allSettled(work);
    const failures = results.filter((r) => r.status === 'rejected');
    for (const f of failures) {
      this.logger.error('alertService: surface failed', f.reason);
    }

    return {
      sent: results.some((r) => r.status === 'fulfilled' && r.value?.delivered),
      channelDelivered: effective.channel
        ? (results.find((r) => r.value?.surface === 'channel')?.value?.delivered ?? false)
        : null,
      dmDelivered: effective.dm
        ? (results.find((r) => r.value?.surface === 'dm')?.value?.delivered ?? false)
        : null,
      reason: 'attempted',
    };
  }

  async _sendChannel({ vars, summary, discordUserId, guildId, sessionId, timestamp }) {
    const channel = await this.resolveAlertChannel();
    if (!channel) {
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
      return { surface: 'channel', delivered: false, reason: 'no-channel' };
    }
    if (typeof channel.send !== 'function') {
      // Could happen if the resolved channel is a voice or category etc.
      await this.writeActivityLog({
        activityType: 'app_alert_failed',
        discordUserId,
        guildId,
        content: `Channel ${channel.id} is not text-sendable`,
        metadata: {
          surface: 'channel',
          reason: 'channel-not-sendable',
          channelId: channel.id,
          applicationKey: summary.key,
          sessionId,
        },
        timestamp,
      });
      return { surface: 'channel', delivered: false, reason: 'not-sendable' };
    }

    const { embed, title, body, footer } = this.buildChannelMessage(vars);
    try {
      const message = await channel.send({ embeds: [embed] });
      await this.writeActivityLog({
        activityType: 'app_alert_sent',
        discordUserId,
        guildId,
        content: title,
        metadata: {
          surface: 'channel',
          title,
          body,
          footer,
          channelId: channel.id,
          messageId: message?.id ?? null,
          applicationKey: summary.key,
          applicationId: summary.applicationId ?? null,
          applicationName: summary.name ?? null,
          activityType: summary.type,
          sessionId,
        },
        timestamp,
      });
      this.logger.info(
        `App alert (channel): user=${discordUserId} guild=${guildId} ` +
          `app="${summary.name ?? summary.key}" channel=${channel.id}`,
      );
      return { surface: 'channel', delivered: true, messageId: message?.id ?? null };
    } catch (error) {
      const { code, status, unreachable } = classifyDeliveryError(error);
      await this.writeActivityLog({
        activityType: 'app_alert_failed',
        discordUserId,
        guildId,
        content: `Channel alert failed: ${error?.message ?? 'unknown error'}`.slice(0, 4000),
        metadata: {
          surface: 'channel',
          reason: 'send-failed',
          errorCode: code,
          httpStatus: status,
          unreachable,
          channelId: channel.id,
          applicationKey: summary.key,
          sessionId,
        },
        timestamp,
      });
      this.logger.error(
        `App alert (channel) failed: user=${discordUserId} guild=${guildId} ` +
          `code=${code} status=${status}`,
        error,
      );
      return { surface: 'channel', delivered: false, reason: 'send-failed', errorCode: code };
    }
  }

  async _sendDm({ vars, summary, user, discordUserId, guildId, sessionId, timestamp }) {
    const { embed, title, body, footer } = this.buildDmMessage(vars);
    try {
      const message = await user.send({ embeds: [embed] });
      await this.writeActivityLog({
        activityType: 'app_alert_sent',
        discordUserId,
        guildId,
        content: title,
        metadata: {
          surface: 'dm',
          title,
          body,
          footer,
          messageId: message?.id ?? null,
          channelId: message?.channelId ?? message?.channel?.id ?? null,
          applicationKey: summary.key,
          applicationId: summary.applicationId ?? null,
          applicationName: summary.name ?? null,
          activityType: summary.type,
          sessionId,
        },
        timestamp,
      });
      this.logger.info(
        `App alert (DM): user=${discordUserId} guild=${guildId} ` +
          `app="${summary.name ?? summary.key}"`,
      );
      return { surface: 'dm', delivered: true, messageId: message?.id ?? null };
    } catch (error) {
      const { code, status, unreachable } = classifyDeliveryError(error);
      await this.writeActivityLog({
        activityType: 'app_alert_failed',
        discordUserId,
        guildId,
        content: `DM alert failed: ${error?.message ?? 'unknown error'}`.slice(0, 4000),
        metadata: {
          surface: 'dm',
          reason: 'send-failed',
          errorCode: code,
          httpStatus: status,
          unreachable,
          applicationKey: summary.key,
          sessionId,
        },
        timestamp,
      });
      if (unreachable) {
        this.logger.warn(
          `App alert (DM) skipped (unreachable, code=${code}): ` +
            `user=${discordUserId} guild=${guildId}`,
        );
      } else {
        this.logger.error(
          `App alert (DM) failed: user=${discordUserId} guild=${guildId} ` +
            `code=${code} status=${status}`,
          error,
        );
      }
      return { surface: 'dm', delivered: false, reason: 'send-failed', errorCode: code };
    }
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
