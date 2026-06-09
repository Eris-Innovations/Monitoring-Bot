import { ActivityType, Events } from 'discord.js';
import { config } from '../config/index.js';
import { logger } from '../utils/logger.js';

const ACTIVITY_TYPE_MAP = {
  Playing: ActivityType.Playing,
  Streaming: ActivityType.Streaming,
  Listening: ActivityType.Listening,
  Watching: ActivityType.Watching,
  Competing: ActivityType.Competing,
  Custom: ActivityType.Custom,
};

function applyPresence(client) {
  const { activity, activityType, status } = config.discord.presence;
  if (!activity) return;
  const type = ACTIVITY_TYPE_MAP[activityType] ?? ActivityType.Watching;
  try {
    client.user.setPresence({
      status,
      activities: [{ name: activity, type }],
    });
    logger.info(`Presence set: ${activityType} "${activity}" (status=${status}).`);
  } catch (error) {
    logger.warn('Failed to set presence', error);
  }
}

export default {
  name: Events.ClientReady,
  once: true,
  execute(client) {
    const guildCount = client.guilds.cache.size;
    const memberCount = client.guilds.cache.reduce(
      (sum, guild) => sum + (guild.memberCount ?? 0),
      0,
    );
    const wsPing = Math.round(client.ws.ping);

    logger.info(`Logged in as ${client.user.tag} (id=${client.user.id}).`);
    logger.info(
      `Connected to ${guildCount} guild(s), ~${memberCount} member(s) visible. ` +
        `WebSocket ping: ${wsPing}ms.`,
    );

    applyPresence(client);
    logger.info('Bot is ready.');
  },
};
