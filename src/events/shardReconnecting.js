import { Events } from 'discord.js';
import { logger } from '../utils/logger.js';

export default {
  name: Events.ShardReconnecting,
  execute(shardId) {
    logger.info(`Shard ${shardId} reconnecting...`);
  },
};
