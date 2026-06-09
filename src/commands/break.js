import { SlashCommandBuilder } from 'discord.js';
import { toggleBreak } from '../services/workSessionService.js';
import { formatDuration, toDiscordTimestamp } from '../utils/duration.js';

export default {
  data: new SlashCommandBuilder()
    .setName('break')
    .setDescription('Toggle your break on or off during an active session.'),

  async execute(interaction) {
    const member = await interaction.guild.members.fetch(interaction.user.id);
    const result = await toggleBreak(member);

    if (!result.hasSession) {
      await interaction.reply('You are not checked in. Run `/checkin` first.');
      return;
    }

    const session = result.doc.activeWorkSession;
    if (result.onBreak) {
      await interaction.reply(
        `Break started.\nBreak count: \`${session.breakCount}\`\nStarted: ${toDiscordTimestamp(new Date(session.breakStartedAt))}`,
      );
      return;
    }

    await interaction.reply(
      `Break ended.\nThis break: \`${formatDuration(result.breakMs)}\`\nTotal break this session: \`${formatDuration(session.totalBreakMs)}\``,
    );
  },
};
