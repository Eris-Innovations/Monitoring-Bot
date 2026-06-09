import { EmbedBuilder } from 'discord.js';
import { config } from '../config/index.js';
import { logger } from '../utils/logger.js';
import { ActivityLog } from '../database/models/index.js';
import {
  TEMPLATE_KEYS,
  buildIdleReminderVars,
  formatDuration,
  getTemplate,
  renderTemplate,
} from './reminderTemplates.js';
import { getSnoozeService } from './snoozeService.js';

// Discord API error codes we want to recognize as "user-side, do not retry".
// https://discord.com/developers/docs/topics/opcodes-and-status-codes#json
const UNREACHABLE_USER_CODES = new Set([
  50007, // Cannot send messages to this user
  10013, // Unknown user
  10003, // Unknown channel
  20026, // Cannot DM a bot
]);

export function classifyDmError(error) {
  const code = error?.code ?? error?.rawError?.code ?? null;
  const status = error?.status ?? error?.httpStatus ?? null;
  const unreachable = code !== null && code !== undefined && UNREACHABLE_USER_CODES.has(code);
  return { code, status, unreachable };
}

export class ReminderService {
  constructor({
    client,
    activityLogModel = ActivityLog,
    snoozeService = null, // lazy via getSnoozeService() if null
    snoozeOptions = config.snooze,
    options = config.reminders,
    log = logger,
  } = {}) {
    this.client = client ?? null;
    this.ActivityLog = activityLogModel;
    this.options = options;
    this.snoozeService = snoozeService;
    this.snoozeOptions = snoozeOptions;
    this.logger = log;
  }

  resolveSnoozeService() {
    return this.snoozeService ?? getSnoozeService();
  }

  setClient(client) {
    this.client = client;
  }

  hasClient() {
    return Boolean(this.client);
  }

  /**
   * Resolve a (guild, user) pair into the live `User` and `GuildMember` objects
   * we need to (a) send a DM and (b) read the member's displayName.
   * Returns `null` if the user/guild cannot be resolved.
   */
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
      this.logger.error('reminderService.resolveTargets failed', error);
      return null;
    }
  }

  /**
   * Renders a template (title, body, footer) against the given vars and returns
   * the EmbedBuilder + a plain-text fallback string (for logging / non-embed sends).
   */
  buildIdleReminderMessage(vars) {
    const template = getTemplate(TEMPLATE_KEYS.IDLE_REMINDER);
    const title = renderTemplate(template.title, vars);
    const body = renderTemplate(template.body, vars);
    const footer = renderTemplate(template.footer, vars);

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
        channelId: null,
        channelName: null,
        content,
        metadata,
        timestamp: timestamp ?? new Date(),
      });
    } catch (error) {
      this.logger.error(`reminderService: failed to write ${activityType} log`, error);
    }
  }

  /**
   * Send a DM idle reminder. Returns:
   *   { delivered: true,  messageId,  vars }                  on success
   *   { delivered: false, reason, errorCode?, vars }          on failure / skip
   *
   * `reminderCount` / `maxReminders` (DAM-9) are 1-based and default to `1, 1`
   * so legacy callers (a single one-shot reminder) keep their existing behaviour.
   */
  async sendIdleReminder({
    discordUserId,
    guildId,
    timeoutMs,
    idleSince,
    firedAt,
    reminderCount = 1,
    maxReminders = 1,
  }) {
    if (!this.options.enabled) return { delivered: false, reason: 'disabled' };
    if (!this.client) {
      this.logger.warn('reminderService.sendIdleReminder called before client was attached.');
      return { delivered: false, reason: 'no-client' };
    }

    // DAM-10: snooze gate. Honour an active snooze BEFORE doing any user
    // resolution / template rendering / DM send. The handler interprets
    // `reason: 'snoozed'` to skip the count increment AND schedule the next
    // repeat at `snoozedUntil` instead of `repeatIntervalMs`.
    if (this.snoozeOptions?.enabled) {
      const snoozeSvc = this.resolveSnoozeService();
      const snooze = await snoozeSvc.getSnoozeState({ discordUserId, guildId });
      if (snooze.isSnoozed) {
        const msRemaining = snooze.snoozedUntil.getTime() - Date.now();
        await this.writeActivityLog({
          activityType: 'dm_reminder_snoozed',
          discordUserId,
          guildId,
          content: `DM skipped — user snoozed for another ${formatDuration(msRemaining)}.`,
          metadata: {
            template: 'idleReminder',
            reason: 'snoozed',
            snoozedUntil: snooze.snoozedUntil,
            msRemaining,
            reminderCount,
            maxReminders,
          },
          timestamp: firedAt,
        });
        this.logger.info(
          `DM reminder skipped (snoozed): user=${discordUserId} guild=${guildId} ` +
            `until ${snooze.snoozedUntil.toISOString()} ` +
            `(~${formatDuration(msRemaining)} remaining).`,
        );
        return {
          delivered: false,
          reason: 'snoozed',
          snoozedUntil: snooze.snoozedUntil,
        };
      }
    }

    const targets = await this.resolveTargets({ discordUserId, guildId });
    if (!targets) {
      await this.writeActivityLog({
        activityType: 'dm_reminder_failed',
        discordUserId,
        guildId,
        content: 'Idle reminder DM skipped — could not resolve user/guild.',
        metadata: {
          template: 'idleReminder',
          reason: 'resolve-failed',
          reminderCount,
          maxReminders,
        },
        timestamp: firedAt,
      });
      return { delivered: false, reason: 'resolve-failed' };
    }

    const { user, member, guild } = targets;

    // Never DM bot accounts (Discord rejects with 20026 anyway).
    if (user.bot) {
      return { delivered: false, reason: 'bot-target' };
    }

    const vars = buildIdleReminderVars({
      user,
      member,
      guild,
      timeoutMs,
      idleSince,
      firedAt,
      botUser: this.client.user,
      reminderCount,
      maxReminders,
    });
    const { embed, title, body, footer } = this.buildIdleReminderMessage(vars);

    if (this.options.dryRun) {
      await this.writeActivityLog({
        activityType: 'dm_reminder_sent',
        discordUserId,
        guildId,
        content: `[DRY RUN] ${title}`,
        metadata: {
          template: 'idleReminder',
          dryRun: true,
          title,
          body,
          footer,
          vars,
          reminderCount,
          maxReminders,
        },
        timestamp: firedAt,
      });
      this.logger.info(
        `DM reminder (dry-run): user=${discordUserId} guild=${guildId} ` +
          `[${reminderCount}/${maxReminders}] title="${title}"`,
      );
      return { delivered: false, reason: 'dry-run', vars };
    }

    try {
      const message = await user.send({ embeds: [embed] });

      // DAM-10: add a clickable snooze emoji to the DM. Failures here are
      // non-fatal — the DM itself went out, so the user can still snooze via
      // any other channel (command, manual). We log and continue.
      let reactionAdded = false;
      if (this.snoozeOptions?.enabled && this.snoozeOptions?.reactEnabled) {
        try {
          await message.react(this.snoozeOptions.emoji);
          reactionAdded = true;
        } catch (reactErr) {
          this.logger.warn(
            `Could not add snooze reaction to DM ${message.id}: ` +
              `${reactErr?.message ?? reactErr}`,
          );
        }
      }

      await this.writeActivityLog({
        activityType: 'dm_reminder_sent',
        discordUserId,
        guildId,
        content: title,
        metadata: {
          template: 'idleReminder',
          title,
          body,
          footer,
          messageId: message.id,
          channelId: message.channelId ?? message.channel?.id ?? null,
          reminderCount,
          maxReminders,
          snoozeEmoji: reactionAdded ? this.snoozeOptions?.emoji : null,
          vars: { idleDurationMs: vars.idleDurationMs, timeoutMs: vars.timeoutMs },
        },
        timestamp: firedAt,
      });
      this.logger.info(
        `DM reminder sent: user=${discordUserId} guild=${guildId} ` +
          `[${reminderCount}/${maxReminders}] ` +
          `(idle ${vars.idleDuration}, threshold ${vars.timeoutDuration})` +
          `${reactionAdded ? ` [snooze: ${this.snoozeOptions.emoji}]` : ''}.`,
      );
      return { delivered: true, messageId: message.id, vars };
    } catch (error) {
      const { code, status, unreachable } = classifyDmError(error);
      await this.writeActivityLog({
        activityType: 'dm_reminder_failed',
        discordUserId,
        guildId,
        content: `DM failed: ${error?.message ?? 'unknown error'}`.slice(0, 4000),
        metadata: {
          template: 'idleReminder',
          errorCode: code,
          httpStatus: status,
          unreachable,
          reminderCount,
          maxReminders,
          vars: { idleDurationMs: vars.idleDurationMs, timeoutMs: vars.timeoutMs },
        },
        timestamp: firedAt,
      });
      if (unreachable) {
        this.logger.warn(
          `DM reminder skipped (user unreachable, code=${code}): ` +
            `user=${discordUserId} guild=${guildId} [${reminderCount}/${maxReminders}]`,
        );
      } else {
        this.logger.error(
          `DM reminder failed (code=${code}, status=${status}): ` +
            `user=${discordUserId} guild=${guildId} [${reminderCount}/${maxReminders}]`,
          error,
        );
      }
      return { delivered: false, reason: 'send-failed', errorCode: code, vars };
    }
  }
}

let defaultInstance = null;
export function getReminderService() {
  if (!defaultInstance) defaultInstance = new ReminderService();
  return defaultInstance;
}
export function setReminderClient(client) {
  getReminderService().setClient(client);
}
export function resetReminderServiceSingleton() {
  defaultInstance = null;
}
