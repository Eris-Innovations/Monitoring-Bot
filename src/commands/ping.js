import { SlashCommandBuilder } from 'discord.js';

export default {
  data: new SlashCommandBuilder()
    .setName('ping')
    .setDescription('Replies with Pong and the websocket latency.'),

  async execute(interaction) {
    const sent = await interaction.reply({
      content: 'Pinging...',
      withResponse: true,
    });
    const roundTrip = sent.resource.message.createdTimestamp - interaction.createdTimestamp;
    const wsLatency = Math.round(interaction.client.ws.ping);

    await interaction.editReply(
      `Pong! Round-trip: \`${roundTrip}ms\` · Websocket: \`${wsLatency}ms\``,
    );
  },
};
