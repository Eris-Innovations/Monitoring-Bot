import { SlashCommandBuilder } from 'discord.js';
import { checkoutWorkSession } from '../services/workSessionService.js';
import { formatDuration, toDiscordTimestamp } from '../utils/duration.js';

function summaryMessage(userId, summary) {
  const lines = [
    `Checkout summary for <@${userId}>`,
    `Checked in: ${toDiscordTimestamp(summary.startedAt)}`,
    `Checked out: ${toDiscordTimestamp(summary.endedAt)}`,
    `Total session: \`${formatDuration(summary.totalSessionMs)}\``,
    `Net active time: \`${formatDuration(summary.netActiveMs)}\``,
    `Total break time: \`${formatDuration(summary.totalBreakMs)}\` across \`${summary.breakCount}\` break(s)`,
    `Idle time: \`${formatDuration(summary.idleMs)}\``,
    `Idle outside break: \`${formatDuration(summary.idleOutsideBreakMs)}\``,
    `Online: \`${formatDuration(summary.statusDurations.online)}\``,
    `Idle status: \`${formatDuration(summary.statusDurations.idle)}\``,
    `DND: \`${formatDuration(summary.statusDurations.dnd)}\``,
    `Offline: \`${formatDuration(summary.statusDurations.offline)}\``,
    `Session status: \`${summary.startedStatus ?? 'unknown'}\` -> \`${summary.endedStatus ?? 'unknown'}\``,
  ];

  if (summary.autoClosedBreak) {
    lines.push('Note: an active break was automatically closed during checkout.');
  }

  return lines.join('\n');
}

export default {
  data: new SlashCommandBuilder()
    .setName('checkout')
    .setDescription('End your tracked work session and show a detailed summary.'),

  async execute(interaction) {
    const member = await interaction.guild.members.fetch(interaction.user.id);
    const result = await checkoutWorkSession(member);

    if (!result.hasSession) {
      await interaction.reply('You are not checked in. Run `/checkin` first.');
      return;
    }

    await interaction.reply(summaryMessage(interaction.user.id, result.summary));
  },
};
