/**
 * DAM-20: User command suite.
 *
 * Single root command `/activity` with 5 subcommands. Every command
 * operates ON THE INVOKER — there is no `user:` option; the DAM-21
 * guard enforces this implicitly via `requireSelf: true` (and there
 * are no user-target options to bypass it).
 *
 *   /activity optout    — set monitoringEnabled=false on self
 *   /activity optin     — set monitoringEnabled=true on self (creates record if absent)
 *   /activity status    — show invoker's own monitoring summary
 *   /activity snooze    — apply snooze (DAM-10 SnoozeService)
 *   /activity history   — show invoker's recent activity_logs
 *
 * Permission: user-level, guild-only. No admin gate — the invoker is
 * the subject, so any guild member should be able to manage their own
 * data. DM invocations are rejected because the bot's data model is
 * (guildId, userId) scoped — a DM has no guild.
 */

import { PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';
import { config } from '../config/index.js';
import { UserMonitoring } from '../database/models/index.js';
import { getSnoozeService } from '../services/snoozeService.js';
import { getActivityHistoryService, describeFilter } from '../services/activityHistoryService.js';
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

async function handleOptout(interaction) {
  const doc = await UserMonitoring.findOneAndUpdate(
    { discordUserId: interaction.user.id, guildId: interaction.guildId },
    { $set: { monitoringEnabled: false } },
    { new: true, upsert: false },
  ).lean();
  if (!doc) {
    // No record means we weren't monitoring them anyway — say so
    // explicitly so users don't think the command silently failed.
    await replyEmbed(interaction, {
      level: 'info',
      title: 'Already opted out',
      description:
        'You were not being monitored in this server. Nothing to disable. ' +
        'If you want to opt IN later, use `/activity optin`.',
    });
    return;
  }
  await replyEmbed(interaction, {
    level: 'success',
    title: 'Opted out',
    description:
      'Monitoring is now OFF for your account in this server. Existing ' +
      'logs and counters are preserved (you can request deletion from a ' +
      'server admin). Reverse with `/activity optin`.',
  });
}

async function handleOptin(interaction) {
  const doc = await getOrCreateMonitoring({
    discordUserId: interaction.user.id,
    guildId: interaction.guildId,
    seed: {
      username: interaction.user.username,
      displayName: interaction.user.globalName ?? interaction.user.username,
      isBot: Boolean(interaction.user.bot),
      isInGuild: true,
      firstSeenAt: new Date(),
      // Self-opt-in is explicit consent — flag it for audit alongside
      // the "added by self" trail.
      addedBy: interaction.user.id,
    },
  });
  // findOrCreate created the record with monitoringEnabled=true. If
  // it already existed AND was disabled, flip it back on.
  if (!doc.monitoringEnabled) {
    doc.monitoringEnabled = true;
    await doc.save();
  }
  await replyEmbed(interaction, {
    level: 'success',
    title: 'Opted in',
    description:
      "You're now being monitored in this server. Use `/activity status` " +
      'to see what we track, `/activity snooze` to pause reminders, or ' +
      '`/activity optout` to opt back out.',
  });
}

async function handleStatus(interaction) {
  const doc = await UserMonitoring.findOne({
    discordUserId: interaction.user.id,
    guildId: interaction.guildId,
  }).lean();
  if (!doc) {
    await replyEmbed(interaction, {
      level: 'info',
      title: 'Not monitored',
      description: 'You are not being monitored in this server. Run `/activity optin` to opt in.',
    });
    return;
  }
  const idleEff = doc.idleTimeoutMs ?? config.idleTimer.defaultTimeoutMs;
  const cooldownEff = doc.reminderCooldownMs ?? config.reminders.repeatIntervalMs;
  const snoozedActive = doc.snoozedUntil instanceof Date && doc.snoozedUntil.getTime() > Date.now();

  await replyEmbed(interaction, {
    level: doc.monitoringEnabled ? 'success' : 'warning',
    title: 'Your monitoring status',
    description: doc.monitoringEnabled
      ? "You're currently being monitored."
      : "You're opted out. Run `/activity optin` to opt back in.",
    fields: [
      { name: 'Current status', value: doc.currentStatus ?? 'unknown', inline: true },
      {
        name: 'Last seen',
        value: doc.lastSeenAt ? (toRelativeTimestamp(new Date(doc.lastSeenAt)) ?? '—') : '—',
        inline: true,
      },
      { name: 'Idle timeout', value: formatDurationHuman(idleEff), inline: true },
      { name: 'Reminder cooldown', value: formatDurationHuman(cooldownEff), inline: true },
      { name: 'Total transitions', value: String(doc.totalTransitions ?? 0), inline: true },
      { name: 'Idle timeouts', value: String(doc.idleTimeoutCount ?? 0), inline: true },
      {
        name: 'Snooze',
        value: snoozedActive
          ? `active until ${toShortTimestamp(new Date(doc.snoozedUntil)) ?? '—'}`
          : 'inactive',
        inline: true,
      },
    ],
    footer: 'Use /activity history to see recent activity logs.',
  });
}

async function handleSnooze(interaction) {
  if (!config.snooze.enabled) {
    await replyEmbed(interaction, {
      level: 'warning',
      title: 'Snooze disabled',
      description: 'Snooze is currently disabled server-wide. Contact an admin if you need this.',
    });
    return;
  }
  const durRaw = interaction.options.getString('duration', false);
  const ms = durRaw ? parseDurationMs(durRaw) : config.snooze.defaultDurationMs;
  if (durRaw && (ms === null || ms <= 0)) {
    await replyEmbed(interaction, {
      level: 'error',
      title: 'Invalid duration',
      description: `Couldn't parse \`${durRaw}\`. Try \`30m\`, \`2h\`, or leave empty for the default.`,
    });
    return;
  }

  // Make sure a monitoring record exists so applySnooze doesn't no-op.
  // This is essential for /activity snooze without a prior /activity optin
  // — opting in via snooze isn't necessarily the user's intent, but
  // we can't snooze a non-existent record so we create one in the
  // current monitoringEnabled state. We default to enabled=true
  // because the user is engaging with the bot, signaling consent.
  await getOrCreateMonitoring({
    discordUserId: interaction.user.id,
    guildId: interaction.guildId,
    seed: {
      username: interaction.user.username,
      displayName: interaction.user.globalName ?? interaction.user.username,
      isInGuild: true,
      firstSeenAt: new Date(),
    },
  });

  const result = await getSnoozeService().applySnooze({
    discordUserId: interaction.user.id,
    guildId: interaction.guildId,
    durationMs: ms,
    reason: 'command',
    sourceMessageId: null,
  });

  if (!result) {
    await replyEmbed(interaction, {
      level: 'warning',
      title: 'Snooze not applied',
      description: 'Could not apply snooze. If the issue persists, contact an admin.',
    });
    return;
  }

  await replyEmbed(interaction, {
    level: 'success',
    title: 'Snoozed',
    description:
      `Reminders are paused for **${formatDurationHuman(result.durationMs)}** ` +
      `(until ${toShortTimestamp(result.snoozedUntil) ?? '—'}). ` +
      'They will resume automatically.',
    footer: 'Use /activity status to see current snooze state.',
  });
}

async function handleHistory(interaction) {
  const type = interaction.options.getString('type', false);
  const limitOpt = interaction.options.getInteger('limit', false);
  const page = Math.max(1, interaction.options.getInteger('page', false) ?? 1);
  const sinceRaw = interaction.options.getString('since', false);
  const untilRaw = interaction.options.getString('until', false);

  // DAM-23: parse window first so we can surface errors with friendly text.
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
    discordUserId: interaction.user.id,
    type,
    since: window.since,
    until: window.until,
    page,
    pageSize: limitOpt ?? undefined,
  });

  if (result.rows.length === 0) {
    await replyEmbed(interaction, {
      level: 'info',
      title: 'No history',
      description:
        result.total === 0
          ? type
            ? `No \`${type}\` activity logged for your account in window.`
            : 'No activity logged for your account in window.'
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
    title: `Your activity — ${result.total} event${result.total === 1 ? '' : 's'} (page ${result.page}/${result.totalPages})`,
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

// ── Subcommand dispatch ─────────────────────────────────────────────────────

const HANDLERS = Object.freeze({
  optout: handleOptout,
  optin: handleOptin,
  status: handleStatus,
  snooze: handleSnooze,
  history: handleHistory,
});

// ── Slash command definition ────────────────────────────────────────────────

const data = new SlashCommandBuilder()
  .setName('activity')
  .setDescription('Manage your own monitoring and reminder preferences.')
  // Default-Member-Permissions: SendMessages is the lowest baseline.
  // Anyone who can use the channel can use this command.
  .setDefaultMemberPermissions(PermissionFlagsBits.SendMessages)
  .setDMPermission(false)
  .addSubcommand((sc) =>
    sc.setName('optout').setDescription('Stop monitoring your activity in this server.'),
  )
  .addSubcommand((sc) =>
    sc.setName('optin').setDescription('Start monitoring your activity in this server.'),
  )
  .addSubcommand((sc) =>
    sc.setName('status').setDescription('Show your current monitoring status.'),
  )
  .addSubcommand((sc) =>
    sc
      .setName('snooze')
      .setDescription('Pause reminder DMs for a duration.')
      .addStringOption((o) =>
        o
          .setName('duration')
          .setDescription('How long to snooze (e.g. 30m, 2h). Defaults to server default.')
          .setRequired(false),
      ),
  )
  .addSubcommand((sc) =>
    sc
      .setName('history')
      .setDescription('Show your recent activity logs (paginated, date-filterable).')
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
  );

export default {
  data,
  // DAM-21: user-level, guild-only. No `requireSelf` flag because
  // these commands have no `user:` option at all — the invoker is
  // ALWAYS the subject by construction.
  permission: {
    level: 'user',
    guildOnly: true,
  },

  async execute(interaction) {
    const sub = interaction.options.getSubcommand();
    const handler = HANDLERS[sub];
    if (!handler) {
      await replyEmbed(interaction, {
        level: 'error',
        title: 'Unknown subcommand',
        description: `\`/activity ${sub}\` is not implemented.`,
      });
      return;
    }
    await handler(interaction);
  },
};
