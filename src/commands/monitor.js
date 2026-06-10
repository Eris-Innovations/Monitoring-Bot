/**
 * DAM-19: Admin command suite.
 *
 * Single root command `/monitor` with 11 subcommands:
 *
 *   /monitor setup         — interactive walkthrough / current config summary
 *   /monitor status        — per-user OR per-guild monitoring status overview
 *   /monitor enable        — set monitoringEnabled=true for a target user
 *   /monitor disable       — set monitoringEnabled=false for a target user
 *   /monitor setidle       — per-user idle timeout override (DAM-7 field)
 *   /monitor setcooldown   — per-user reminder repeat cooldown override (DAM-19)
 *   /monitor setchannel    — guild-scoped alert channel override (DAM-19)
 *   /monitor setmessage    — guild-scoped alert template override (DAM-19)
 *   /monitor logs          — recent activity_logs rows for a user
 *   /monitor report        — aggregate stats over a period
 *   /monitor reset         — reset counters / snooze / settings for a target
 *
 * Permission descriptor: every subcommand requires `level: 'admin'`,
 * gated by the DAM-21 permission guard. Guild owners bypass by
 * default (`allowOwner: true`); operators can additionally delegate
 * via `PERMISSIONS_ADMIN_ROLE_IDS` env var or per-command `allowRoles`.
 *
 * Each subcommand handler is a top-level function in this file rather
 * than its own module — splitting 11 ~30-line handlers into 11 files
 * would over-fragment the surface for the modest readability gain.
 */

import { ChannelType, EmbedBuilder, PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';
import { config } from '../config/index.js';
import {
  APP_LAUNCH_TEMPLATE_FIELDS,
  PRESENCE_STATUS_TEMPLATE_FIELDS,
  UserMonitoring,
} from '../database/models/index.js';
import { getGuildSettingsService } from '../services/guildSettingsService.js';
import { getSnoozeService } from '../services/snoozeService.js';
import { getActivityHistoryService, describeFilter } from '../services/activityHistoryService.js';
import { getActivityReportsService } from '../services/activityReportsService.js';
import {
  formatDurationHuman,
  getOrCreateMonitoring,
  parseDurationMs,
  parseSinceUntilWindow,
  replyEmbed,
  toRelativeTimestamp,
  toShortTimestamp,
} from '../utils/commandHelpers.js';

// ── Subcommand handlers ─────────────────────────────────────────────────────

async function handleSetup(interaction) {
  // Surface the current global configuration + key feature toggles in
  // one place so admins can sanity-check what's on before issuing
  // mutation commands. Read-only.
  const lines = [
    `**Presence tracking**: ${config.presence.enabled ? 'on' : 'off'} (track all users: ${config.presence.trackAllUsers ? 'yes' : 'no'})`,
    `**Members**: auto-register=${config.members.autoRegisterOnJoin ? 'yes' : 'no'}, auto-monitor=${config.members.enableMonitoringOnRegistration ? 'yes' : 'no'}`,
    `**Idle timer**: default=${formatDurationHuman(config.idleTimer.defaultTimeoutMs)}, min=${formatDurationHuman(config.idleTimer.minTimeoutMs)}, max=${formatDurationHuman(config.idleTimer.maxTimeoutMs)}`,
    `**Reminders**: ${config.reminders.enabled ? 'on' : 'off'}, repeat=${formatDurationHuman(config.reminders.repeatIntervalMs)}, max/session=${config.reminders.maxPerSession}`,
    `**Snooze**: ${config.snooze.enabled ? 'on' : 'off'}, default=${formatDurationHuman(config.snooze.defaultDurationMs)}`,
    `**App alerts**: ${config.appAlerts.enabled ? 'on' : 'off'} (env channel: ${config.appAlerts.channelId ? `<#${config.appAlerts.channelId}>` : 'unset'})`,
    `**Presence alerts**: ${config.presenceAlerts.enabled ? 'on' : 'off'} (env channel: ${config.presenceAlerts.channelId ? `<#${config.presenceAlerts.channelId}>` : 'unset'})`,
  ];

  // Per-guild overrides (DAM-19 guild_settings).
  let overrideLine = '_no guild-level overrides set_';
  try {
    const s = await getGuildSettingsService().get(interaction.guildId);
    const overrides = [];
    if (s.alerts?.appChannelId) overrides.push(`app=<#${s.alerts.appChannelId}>`);
    if (s.alerts?.presenceChannelId) overrides.push(`presence=<#${s.alerts.presenceChannelId}>`);
    const tplCount =
      Object.values(s.templates?.appLaunch ?? {}).filter(Boolean).length +
      Object.values(s.templates?.presenceStatus ?? {}).filter(Boolean).length;
    if (tplCount > 0) overrides.push(`template overrides=${tplCount}`);
    if (overrides.length > 0) overrideLine = overrides.join(' · ');
  } catch {
    overrideLine = '_could not read guild settings_';
  }

  await replyEmbed(interaction, {
    level: 'info',
    title: 'Monitor — current configuration',
    description: lines.join('\n'),
    fields: [{ name: 'Guild-level overrides', value: overrideLine }],
    footer: 'Use /monitor setchannel, /monitor setmessage to add per-guild overrides.',
  });
}

async function handleStatus(interaction) {
  const user = interaction.options.getUser('user', false);

  // Per-user mode — show a focused profile for one target.
  if (user) {
    const doc = await UserMonitoring.findOne({
      discordUserId: user.id,
      guildId: interaction.guildId,
    }).lean();
    if (!doc) {
      await replyEmbed(interaction, {
        level: 'warning',
        title: `${user.username}: not registered`,
        description:
          'No monitoring record exists for this user yet. ' +
          'Run `/monitor enable` to create one.',
      });
      return;
    }
    const idleEff = doc.idleTimeoutMs ?? config.idleTimer.defaultTimeoutMs;
    const cooldownEff = doc.reminderCooldownMs ?? config.reminders.repeatIntervalMs;
    const snoozedActive =
      doc.snoozedUntil instanceof Date && doc.snoozedUntil.getTime() > Date.now();
    const fields = [
      {
        name: 'Monitoring',
        value: doc.monitoringEnabled ? '✅ enabled' : '🚫 disabled',
        inline: true,
      },
      { name: 'Level', value: doc.monitoringLevel ?? 'medium', inline: true },
      { name: 'In guild', value: doc.isInGuild ? 'yes' : 'no', inline: true },
      { name: 'Current status', value: doc.currentStatus ?? 'unknown', inline: true },
      {
        name: 'Last seen',
        value: doc.lastSeenAt ? (toRelativeTimestamp(new Date(doc.lastSeenAt)) ?? '—') : '—',
        inline: true,
      },
      {
        name: 'Last online',
        value: doc.lastOnlineAt ? (toRelativeTimestamp(new Date(doc.lastOnlineAt)) ?? '—') : '—',
        inline: true,
      },
      { name: 'Idle timeout', value: formatDurationHuman(idleEff), inline: true },
      { name: 'Reminder cooldown', value: formatDurationHuman(cooldownEff), inline: true },
      { name: 'Total transitions', value: String(doc.totalTransitions ?? 0), inline: true },
      { name: 'Idle timeouts', value: String(doc.idleTimeoutCount ?? 0), inline: true },
      { name: 'Snooze count', value: String(doc.snoozeCount ?? 0), inline: true },
      {
        name: 'Snoozed',
        value: snoozedActive
          ? `until ${toShortTimestamp(new Date(doc.snoozedUntil)) ?? '—'}`
          : 'no',
        inline: true,
      },
    ];
    await replyEmbed(interaction, {
      level: doc.monitoringEnabled ? 'success' : 'warning',
      title: `${user.username} — status`,
      description: `<@${user.id}> in <#${interaction.channelId}>'s server`,
      fields,
    });
    return;
  }

  // Guild summary mode — counts grouped by monitoring state.
  const [total, monitored, online, idle, dnd, offline] = await Promise.all([
    UserMonitoring.countDocuments({ guildId: interaction.guildId, isInGuild: true }),
    UserMonitoring.countDocuments({ guildId: interaction.guildId, monitoringEnabled: true }),
    UserMonitoring.countDocuments({ guildId: interaction.guildId, currentStatus: 'online' }),
    UserMonitoring.countDocuments({ guildId: interaction.guildId, currentStatus: 'idle' }),
    UserMonitoring.countDocuments({ guildId: interaction.guildId, currentStatus: 'dnd' }),
    UserMonitoring.countDocuments({ guildId: interaction.guildId, currentStatus: 'offline' }),
  ]);
  await replyEmbed(interaction, {
    level: 'info',
    title: 'Monitor — guild summary',
    fields: [
      { name: 'Members in guild', value: String(total), inline: true },
      { name: 'Monitoring enabled', value: String(monitored), inline: true },
      { name: 'Online', value: String(online), inline: true },
      { name: 'Idle', value: String(idle), inline: true },
      { name: 'Do not disturb', value: String(dnd), inline: true },
      { name: 'Offline', value: String(offline), inline: true },
    ],
    footer: 'Pass `user:` to /monitor status for a per-user view.',
  });
}

async function handleEnable(interaction) {
  const user = interaction.options.getUser('user', true);
  if (user.bot && !config.members.includeBots) {
    await replyEmbed(interaction, {
      level: 'warning',
      title: `${user.username}: is a bot`,
      description:
        'Bot users are excluded by `MEMBER_INCLUDE_BOTS=false`. ' +
        'Set it to `true` to monitor bot accounts.',
    });
    return;
  }
  const doc = await getOrCreateMonitoring({
    discordUserId: user.id,
    guildId: interaction.guildId,
    seed: {
      username: user.username,
      displayName: user.globalName ?? user.username,
      isBot: Boolean(user.bot),
      addedBy: interaction.user.id,
      isInGuild: true,
      firstSeenAt: new Date(),
    },
  });
  if (doc.monitoringEnabled) {
    await replyEmbed(interaction, {
      level: 'info',
      title: `${user.username}: already enabled`,
      description: `Monitoring is already on for <@${user.id}>.`,
    });
    return;
  }
  doc.monitoringEnabled = true;
  await doc.save();
  await replyEmbed(interaction, {
    level: 'success',
    title: `${user.username}: enabled`,
    description: `Monitoring is now ON for <@${user.id}>.`,
  });
}

async function handleDisable(interaction) {
  const user = interaction.options.getUser('user', true);
  const doc = await UserMonitoring.findOneAndUpdate(
    { discordUserId: user.id, guildId: interaction.guildId },
    { $set: { monitoringEnabled: false } },
    { new: true },
  ).lean();
  if (!doc) {
    await replyEmbed(interaction, {
      level: 'warning',
      title: `${user.username}: not registered`,
      description: 'No monitoring record exists. Nothing to disable.',
    });
    return;
  }
  await replyEmbed(interaction, {
    level: 'success',
    title: `${user.username}: disabled`,
    description: `Monitoring is now OFF for <@${user.id}>.`,
  });
}

async function handleSetidle(interaction) {
  const user = interaction.options.getUser('user', true);
  const value = interaction.options.getString('duration', true);
  const clear = value.toLowerCase() === 'default' || value.toLowerCase() === 'off';
  const ms = clear ? null : parseDurationMs(value);
  if (!clear && (ms === null || ms < config.idleTimer.minTimeoutMs)) {
    await replyEmbed(interaction, {
      level: 'error',
      title: 'Invalid duration',
      description:
        `Could not parse \`${value}\` as a duration above ${formatDurationHuman(config.idleTimer.minTimeoutMs)}. ` +
        `Try \`15m\`, \`1h30m\`, or \`default\` to clear.`,
    });
    return;
  }
  if (ms !== null && ms > config.idleTimer.maxTimeoutMs) {
    await replyEmbed(interaction, {
      level: 'error',
      title: 'Duration too long',
      description:
        `Maximum idle timeout is ${formatDurationHuman(config.idleTimer.maxTimeoutMs)}. ` +
        'Lower the value or change `IDLE_TIMER_MAX_MS`.',
    });
    return;
  }
  await getOrCreateMonitoring({
    discordUserId: user.id,
    guildId: interaction.guildId,
    seed: { username: user.username, displayName: user.globalName ?? user.username },
  });
  await UserMonitoring.updateOne(
    { discordUserId: user.id, guildId: interaction.guildId },
    { $set: { idleTimeoutMs: ms } },
  );
  await replyEmbed(interaction, {
    level: 'success',
    title: clear ? 'Idle timeout reset to default' : 'Idle timeout updated',
    description: clear
      ? `<@${user.id}> now uses the global default (${formatDurationHuman(config.idleTimer.defaultTimeoutMs)}).`
      : `<@${user.id}> will time out after **${formatDurationHuman(ms)}** of idle.`,
  });
}

async function handleSetcooldown(interaction) {
  const user = interaction.options.getUser('user', true);
  const value = interaction.options.getString('duration', true);
  const clear = value.toLowerCase() === 'default' || value.toLowerCase() === 'off';
  const ms = clear ? null : parseDurationMs(value);
  if (!clear && (ms === null || ms < 0)) {
    await replyEmbed(interaction, {
      level: 'error',
      title: 'Invalid duration',
      description:
        `Could not parse \`${value}\` as a duration. ` +
        'Try `5m`, `15m`, `0` (no repeats), or `default`.',
    });
    return;
  }
  await getOrCreateMonitoring({
    discordUserId: user.id,
    guildId: interaction.guildId,
    seed: { username: user.username, displayName: user.globalName ?? user.username },
  });
  await UserMonitoring.updateOne(
    { discordUserId: user.id, guildId: interaction.guildId },
    { $set: { reminderCooldownMs: ms } },
  );
  await replyEmbed(interaction, {
    level: 'success',
    title: clear ? 'Reminder cooldown reset to default' : 'Reminder cooldown updated',
    description: clear
      ? `<@${user.id}> now uses the global default (${formatDurationHuman(config.reminders.repeatIntervalMs)}).`
      : ms === 0
        ? `<@${user.id}> will receive only the **initial** idle reminder (no repeats).`
        : `<@${user.id}> will receive repeat reminders every **${formatDurationHuman(ms)}**.`,
  });
}

async function handleSetchannel(interaction) {
  const channel = interaction.options.getChannel('channel', true);
  const featureRaw = interaction.options.getString('type', false) ?? 'both';
  const feature = featureRaw.toLowerCase();
  if (!['app', 'presence', 'both'].includes(feature)) {
    await replyEmbed(interaction, {
      level: 'error',
      title: 'Invalid type',
      description: 'Type must be one of: `app`, `presence`, `both`.',
    });
    return;
  }
  // Channel option is restricted to text channels in the builder, so
  // this is mostly defensive — but webhook channels can sneak in via
  // the API and the alert service can't post to those.
  if (channel.type !== ChannelType.GuildText && channel.type !== ChannelType.GuildAnnouncement) {
    await replyEmbed(interaction, {
      level: 'error',
      title: 'Channel type not supported',
      description: 'Pick a regular text channel or announcement channel.',
    });
    return;
  }
  const svc = getGuildSettingsService();
  const features = feature === 'both' ? ['app', 'presence'] : [feature];
  for (const f of features) {
    await svc.setAlertChannel({
      guildId: interaction.guildId,
      feature: f,
      channelId: channel.id,
      updatedBy: interaction.user.id,
    });
  }
  await replyEmbed(interaction, {
    level: 'success',
    title: 'Alert channel updated',
    description:
      feature === 'both'
        ? `App and presence alerts will now post to <#${channel.id}>.`
        : `${feature === 'app' ? 'App' : 'Presence'} alerts will now post to <#${channel.id}>.`,
    footer: 'Per-guild override takes precedence over env config.',
  });
}

async function handleSetmessage(interaction) {
  const type = interaction.options.getString('type', true);
  const field = interaction.options.getString('field', true);
  const text = interaction.options.getString('text', false); // null = clear

  let templateType;
  let allowedFields;
  if (type === 'app_launch') {
    templateType = 'appLaunch';
    allowedFields = APP_LAUNCH_TEMPLATE_FIELDS;
  } else if (type === 'presence_status') {
    templateType = 'presenceStatus';
    allowedFields = PRESENCE_STATUS_TEMPLATE_FIELDS;
  } else {
    await replyEmbed(interaction, {
      level: 'error',
      title: 'Invalid type',
      description: 'Type must be `app_launch` or `presence_status`.',
    });
    return;
  }
  if (!allowedFields.includes(field)) {
    await replyEmbed(interaction, {
      level: 'error',
      title: `Invalid field for ${type}`,
      description: `Valid fields: ${allowedFields.map((f) => `\`${f}\``).join(', ')}.`,
    });
    return;
  }

  // Cap text to a reasonable length to avoid blowing through Discord's
  // embed limits (4096 desc + 256 title). The model also enforces a
  // maxlength, but we want a cleaner UX error than a Mongoose validation
  // exception.
  const isBodyField = /body|description/i.test(field);
  const maxLen = isBodyField ? 2000 : 256;
  if (text && text.length > maxLen) {
    await replyEmbed(interaction, {
      level: 'error',
      title: 'Template too long',
      description: `Max length for \`${field}\` is ${maxLen} characters (got ${text.length}).`,
    });
    return;
  }

  await getGuildSettingsService().setTemplateField({
    guildId: interaction.guildId,
    templateType,
    field,
    value: text || null,
    updatedBy: interaction.user.id,
  });

  await replyEmbed(interaction, {
    level: 'success',
    title: text ? `${type}.${field} updated` : `${type}.${field} cleared`,
    description: text
      ? `New value: \`\`\`${text.slice(0, 500)}\`\`\``
      : `Reverted to env/default for **${type}.${field}**.`,
    footer:
      'Placeholders like {username}, {guildName}, {appName} render at send time. ' +
      'Cache refreshes within 30s.',
  });
}

async function handleLogs(interaction) {
  const user = interaction.options.getUser('user', true);
  const type = interaction.options.getString('type', false);
  const limitOpt = interaction.options.getInteger('limit', false);
  const page = Math.max(1, interaction.options.getInteger('page', false) ?? 1);
  const sinceRaw = interaction.options.getString('since', false);
  const untilRaw = interaction.options.getString('until', false);

  // DAM-23: parse since/until first so we can fail fast with a clean
  // error message before hitting Mongo.
  const window = parseSinceUntilWindow({ since: sinceRaw, until: untilRaw });
  if (window.error) {
    await replyEmbed(interaction, {
      level: 'error',
      title: 'Invalid date filter',
      description: window.error,
    });
    return;
  }

  const result = await getActivityHistoryService().query({
    guildId: interaction.guildId,
    discordUserId: user.id,
    type,
    since: window.since,
    until: window.until,
    page,
    pageSize: limitOpt ?? undefined,
  });

  if (result.rows.length === 0) {
    await replyEmbed(interaction, {
      level: 'info',
      title: `${user.username}: no logs`,
      description:
        result.total === 0
          ? type
            ? `No \`${type}\` activity logged for this user in window.`
            : 'No activity logged for this user in window.'
          : `Page ${page} is past the end (only ${result.totalPages} page${
              result.totalPages === 1 ? '' : 's'
            } available).`,
      footer: describeFilter({
        page: result.page,
        totalPages: result.totalPages,
        type,
        since: window.since,
        until: window.until,
      }),
    });
    return;
  }

  const lines = result.rows.map((r) => {
    const when = r.timestamp ? toRelativeTimestamp(new Date(r.timestamp)) : '—';
    const content = (r.content ?? '').slice(0, 80);
    return `${when} · **${r.activityType}** · ${content || '_no content_'}`;
  });
  const navHint = result.hasNextPage
    ? `\n_Use \`page:${result.page + 1}\` for the next page._`
    : '';
  await replyEmbed(interaction, {
    level: 'info',
    title: `${user.username} — ${result.total} log${result.total === 1 ? '' : 's'} (page ${result.page}/${result.totalPages})`,
    description: lines.join('\n') + navHint,
    footer: describeFilter({
      page: result.page,
      totalPages: result.totalPages,
      type,
      since: window.since,
      until: window.until,
    }),
  });
}

/**
 * DAM-24: `/monitor report` now supports:
 *
 *   scope:   server (default) | user
 *   user:    required when scope=user
 *   period:  relative duration ("24h", "7d") OR explicit since/until
 *   since/until: ISO date or relative duration (`24h`, `7d`)
 *   format:  embed (default) | csv | json
 *
 * When `format` is csv/json, we generate the report and attach it
 * as a file alongside a short embed summary. Embed mode renders
 * inline (no file).
 *
 * Period vs since/until: when both are provided, since/until win.
 * The `period` option remains for the common "last N" shortcut.
 */
async function handleReport(interaction) {
  const scope = (interaction.options.getString('scope', false) ?? 'server').toLowerCase();
  if (!['server', 'user'].includes(scope)) {
    await replyEmbed(interaction, {
      level: 'error',
      title: 'Invalid scope',
      description: 'Scope must be `server` or `user`.',
    });
    return;
  }
  const user = interaction.options.getUser('user', false);
  if (scope === 'user' && !user) {
    await replyEmbed(interaction, {
      level: 'error',
      title: '`user:` is required for scope=user',
      description: 'Pass the `user` option, or set `scope:server` for a guild-wide report.',
    });
    return;
  }
  const format = (interaction.options.getString('format', false) ?? 'embed').toLowerCase();
  if (!['embed', 'csv', 'json'].includes(format)) {
    await replyEmbed(interaction, {
      level: 'error',
      title: 'Invalid format',
      description: 'Format must be `embed`, `csv`, or `json`.',
    });
    return;
  }

  // Resolve the time window. since/until override `period` when set.
  const sinceRaw = interaction.options.getString('since', false);
  const untilRaw = interaction.options.getString('until', false);
  let since = null;
  let until = null;
  if (sinceRaw || untilRaw) {
    const w = parseSinceUntilWindow({ since: sinceRaw, until: untilRaw });
    if (w.error) {
      await replyEmbed(interaction, {
        level: 'error',
        title: 'Invalid date filter',
        description: w.error,
      });
      return;
    }
    since = w.since;
    until = w.until;
  } else {
    const periodRaw = interaction.options.getString('period', false) ?? '24h';
    const periodMs = parseDurationMs(periodRaw);
    if (!periodMs || periodMs < 60_000 || periodMs > 30 * 86_400_000) {
      await replyEmbed(interaction, {
        level: 'error',
        title: 'Invalid period',
        description: 'Period must be between `1m` and `30d`. Try `24h`, `7d`, `1h`.',
      });
      return;
    }
    since = new Date(Date.now() - periodMs);
  }

  const reports = getActivityReportsService();
  const report =
    scope === 'user'
      ? await reports.buildUserReport({
          discordUserId: user.id,
          guildId: interaction.guildId,
          since,
          until,
        })
      : await reports.buildServerReport({
          guildId: interaction.guildId,
          since,
          until,
        });

  const title =
    scope === 'user' ? `Report — ${user.username}` : 'Server activity report';
  const windowText =
    `${since ? toShortTimestamp(since) : '—'} → ${until ? toShortTimestamp(until) : 'now'}`;
  const summary =
    report.total === 0
      ? '_No activity in this window._'
      : `${report.total} event${report.total === 1 ? '' : 's'} · window ${windowText}`;

  // For file-format requests, the embed acts as a header and the
  // attachment carries the data. Slash command replies cap at 25MB
  // attachments which is well above anything this report will produce.
  if (format !== 'embed') {
    const att = reports.createReportAttachment(report, { format });
    const headerEmbed = new EmbedBuilder()
      .setColor(0x5865f2)
      .setTitle(`${title} (export)`)
      .setDescription(summary);
    await interaction.reply({
      embeds: [headerEmbed],
      files: [att],
      ephemeral: true,
    });
    return;
  }

  await replyEmbed(interaction, {
    level: 'info',
    title,
    description: summary,
    fields: reports.toEmbedFields(report),
    footer:
      scope === 'user'
        ? `User: <@${user.id}> · ${report.monitoringEnabled === false ? 'monitoring OFF' : 'monitoring ON'}`
        : `Top ${report.topUsers.length} user${report.topUsers.length === 1 ? '' : 's'} shown.`,
  });
}

async function handleReset(interaction) {
  const user = interaction.options.getUser('user', true);
  const scopeRaw = interaction.options.getString('scope', false) ?? 'all';
  const scope = scopeRaw.toLowerCase();
  if (!['all', 'counters', 'snooze', 'settings'].includes(scope)) {
    await replyEmbed(interaction, {
      level: 'error',
      title: 'Invalid scope',
      description: 'Scope must be one of: `all`, `counters`, `snooze`, `settings`.',
    });
    return;
  }

  const sets = {};
  if (scope === 'all' || scope === 'counters') {
    Object.assign(sets, {
      totalTransitions: 0,
      idleTimeoutCount: 0,
      snoozeCount: 0,
      'statusCounts.online': 0,
      'statusCounts.idle': 0,
      'statusCounts.dnd': 0,
      'statusCounts.offline': 0,
      'activityCounts.playing': 0,
      'activityCounts.streaming': 0,
      'activityCounts.listening': 0,
      'activityCounts.watching': 0,
      'activityCounts.competing': 0,
    });
  }
  if (scope === 'all' || scope === 'snooze') {
    Object.assign(sets, {
      snoozedUntil: null,
      snoozedAt: null,
      snoozeReason: null,
      lastSnoozeDurationMs: null,
    });
    // Cancel the in-memory snooze, if any. Doesn't matter if the
    // service isn't booted (tests / dev).
    try {
      const snoozeSvc = getSnoozeService();
      snoozeSvc?.cancel?.({ discordUserId: user.id, guildId: interaction.guildId });
    } catch {
      // service may not be initialized in test harnesses — non-fatal
    }
  }
  if (scope === 'all' || scope === 'settings') {
    Object.assign(sets, {
      idleTimeoutMs: null,
      reminderCooldownMs: null,
    });
  }

  const result = await UserMonitoring.updateOne(
    { discordUserId: user.id, guildId: interaction.guildId },
    { $set: sets },
  );

  if (result.matchedCount === 0) {
    await replyEmbed(interaction, {
      level: 'warning',
      title: `${user.username}: not registered`,
      description: 'No monitoring record exists. Nothing to reset.',
    });
    return;
  }

  await replyEmbed(interaction, {
    level: 'success',
    title: `${user.username}: ${scope === 'all' ? 'fully' : scope} reset`,
    description:
      scope === 'all'
        ? `Counters, snooze, and per-user settings cleared for <@${user.id}>.`
        : `\`${scope}\` cleared for <@${user.id}>.`,
  });
}

// ── Subcommand dispatch ─────────────────────────────────────────────────────

const HANDLERS = Object.freeze({
  setup: handleSetup,
  status: handleStatus,
  enable: handleEnable,
  disable: handleDisable,
  setidle: handleSetidle,
  setcooldown: handleSetcooldown,
  setchannel: handleSetchannel,
  setmessage: handleSetmessage,
  logs: handleLogs,
  report: handleReport,
  reset: handleReset,
});

// ── Slash command definition ────────────────────────────────────────────────

const data = new SlashCommandBuilder()
  .setName('monitor')
  .setDescription('Administer the monitoring bot for this server.')
  // Default-Member-Permissions tells Discord to hide the command from
  // members who can't run it. Belt-and-suspenders alongside our
  // DAM-21 guard — the guard is the source of truth, this is just UX.
  .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
  .setDMPermission(false)
  .addSubcommand((sc) =>
    sc.setName('setup').setDescription('Show the current bot configuration for this server.'),
  )
  .addSubcommand((sc) =>
    sc
      .setName('status')
      .setDescription('Show monitoring status for a user (or guild summary).')
      .addUserOption((o) =>
        o.setName('user').setDescription('Show details for this user.').setRequired(false),
      ),
  )
  .addSubcommand((sc) =>
    sc
      .setName('enable')
      .setDescription('Enable monitoring for a user.')
      .addUserOption((o) => o.setName('user').setDescription('Target user.').setRequired(true)),
  )
  .addSubcommand((sc) =>
    sc
      .setName('disable')
      .setDescription('Disable monitoring for a user.')
      .addUserOption((o) => o.setName('user').setDescription('Target user.').setRequired(true)),
  )
  .addSubcommand((sc) =>
    sc
      .setName('setidle')
      .setDescription('Set a per-user idle timeout (e.g. 15m, 1h30m, default).')
      .addUserOption((o) => o.setName('user').setDescription('Target user.').setRequired(true))
      .addStringOption((o) =>
        o
          .setName('duration')
          .setDescription('Duration string, or `default` / `off` to clear.')
          .setRequired(true),
      ),
  )
  .addSubcommand((sc) =>
    sc
      .setName('setcooldown')
      .setDescription('Set a per-user reminder cooldown (e.g. 5m, 0, default).')
      .addUserOption((o) => o.setName('user').setDescription('Target user.').setRequired(true))
      .addStringOption((o) =>
        o
          .setName('duration')
          .setDescription('Repeat interval, `0` for no repeats, or `default`.')
          .setRequired(true),
      ),
  )
  .addSubcommand((sc) =>
    sc
      .setName('setchannel')
      .setDescription('Override the alert channel for this server.')
      .addChannelOption((o) =>
        o
          .setName('channel')
          .setDescription('Channel for alerts.')
          .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
          .setRequired(true),
      )
      .addStringOption((o) =>
        o
          .setName('type')
          .setDescription('Which feature: app, presence, or both.')
          .setRequired(false)
          .addChoices(
            { name: 'both', value: 'both' },
            { name: 'app', value: 'app' },
            { name: 'presence', value: 'presence' },
          ),
      ),
  )
  .addSubcommand((sc) =>
    sc
      .setName('setmessage')
      .setDescription('Set / clear a guild-level alert message template.')
      .addStringOption((o) =>
        o
          .setName('type')
          .setDescription('Which template family.')
          .setRequired(true)
          .addChoices(
            { name: 'app_launch', value: 'app_launch' },
            { name: 'presence_status', value: 'presence_status' },
          ),
      )
      .addStringOption((o) =>
        o
          .setName('field')
          .setDescription('Field name (see /monitor setup for available fields).')
          .setRequired(true),
      )
      .addStringOption((o) =>
        o.setName('text').setDescription('Template text. Omit to clear.').setRequired(false),
      ),
  )
  .addSubcommand((sc) =>
    sc
      .setName('logs')
      .setDescription('Show recent activity logs for a user (paginated, date-filterable).')
      .addUserOption((o) => o.setName('user').setDescription('Target user.').setRequired(true))
      .addStringOption((o) =>
        o.setName('type').setDescription('Filter by activity type.').setRequired(false),
      )
      .addIntegerOption((o) =>
        o
          .setName('limit')
          .setDescription('Page size, 1-25 (default 10).')
          .setRequired(false)
          .setMinValue(1)
          .setMaxValue(25),
      )
      .addIntegerOption((o) =>
        o
          .setName('page')
          .setDescription('1-indexed page number (default 1).')
          .setRequired(false)
          .setMinValue(1),
      )
      .addStringOption((o) =>
        o
          .setName('since')
          .setDescription('Earliest timestamp: ISO date or duration (e.g. 24h, 7d).')
          .setRequired(false),
      )
      .addStringOption((o) =>
        o
          .setName('until')
          .setDescription('Latest timestamp: ISO date or duration (e.g. 1h).')
          .setRequired(false),
      ),
  )
  .addSubcommand((sc) =>
    sc
      .setName('report')
      .setDescription('Activity report (server or per-user, embed or CSV/JSON file).')
      .addStringOption((o) =>
        o
          .setName('scope')
          .setDescription('Server-wide or single-user report.')
          .setRequired(false)
          .addChoices(
            { name: 'server', value: 'server' },
            { name: 'user', value: 'user' },
          ),
      )
      .addUserOption((o) =>
        o
          .setName('user')
          .setDescription('Required when scope=user.')
          .setRequired(false),
      )
      .addStringOption((o) =>
        o
          .setName('period')
          .setDescription('Lookback window when since/until are not set, e.g. 24h.')
          .setRequired(false),
      )
      .addStringOption((o) =>
        o
          .setName('since')
          .setDescription('Window start: ISO date or duration (overrides period).')
          .setRequired(false),
      )
      .addStringOption((o) =>
        o
          .setName('until')
          .setDescription('Window end: ISO date or duration (defaults to now).')
          .setRequired(false),
      )
      .addStringOption((o) =>
        o
          .setName('format')
          .setDescription('Output format. csv/json attach a file.')
          .setRequired(false)
          .addChoices(
            { name: 'embed', value: 'embed' },
            { name: 'csv', value: 'csv' },
            { name: 'json', value: 'json' },
          ),
      ),
  )
  .addSubcommand((sc) =>
    sc
      .setName('reset')
      .setDescription('Reset counters / snooze / per-user settings.')
      .addUserOption((o) => o.setName('user').setDescription('Target user.').setRequired(true))
      .addStringOption((o) =>
        o
          .setName('scope')
          .setDescription('What to reset.')
          .setRequired(false)
          .addChoices(
            { name: 'all', value: 'all' },
            { name: 'counters', value: 'counters' },
            { name: 'snooze', value: 'snooze' },
            { name: 'settings', value: 'settings' },
          ),
      ),
  );

export default {
  data,
  // DAM-21: admin-level, guild-only, owner bypasses by default.
  // The DAM-21 guard reads `allowRoles` and `config.permissions.adminRoleIds`
  // to widen access to delegated roles.
  permission: {
    level: 'admin',
    guildOnly: true,
    allowOwner: true,
  },

  async execute(interaction) {
    const sub = interaction.options.getSubcommand();
    const handler = HANDLERS[sub];
    if (!handler) {
      // Should never happen — Discord enforces the registered set —
      // but guard against the case where someone deploys a stale
      // command definition.
      await replyEmbed(interaction, {
        level: 'error',
        title: 'Unknown subcommand',
        description: `\`/monitor ${sub}\` is not implemented.`,
      });
      return;
    }
    await handler(interaction);
  },
};
