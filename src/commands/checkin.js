import { SlashCommandBuilder } from 'discord.js';
import { startWorkSession } from '../services/workSessionService.js';
import { formatDuration, toDiscordTimestamp } from '../utils/duration.js';

export default {
  data: new SlashCommandBuilder()
    .setName('checkin')
    .setDescription('Start your tracked work session.'),

  async execute(interaction) {
    const member = await interaction.guild.members.fetch(interaction.user.id);
    const result = await startWorkSession(member);

    if (result.alreadyActive) {
      const session = result.doc.activeWorkSession;
      const startedAt = new Date(session.startedAt);
      const elapsed = Date.now() - startedAt.getTime();
      const breakLine = session.breakStartedAt
        ? `\nBreak: currently on break since ${toDiscordTimestamp(new Date(session.breakStartedAt), 't')}`
        : '';
      await interaction.reply(
        `You are already checked in.\nStarted: ${toDiscordTimestamp(startedAt)}\nElapsed: \`${formatDuration(elapsed)}\`${breakLine}`,
      );
      return;
    }

    const session = result.doc.activeWorkSession;
    await interaction.reply(
      `Checked in.\nStart: ${toDiscordTimestamp(new Date(session.startedAt))}\nStarting status: \`${session.startedStatus}\``,
    );
  },
};
