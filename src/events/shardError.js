import { Events } from 'discord.js';
import { logger } from '../utils/logger.js';

export default {
  name: Events.ShardError,
  execute(error, shardId) {
    logger.error(`Shard ${shardId} error`, error);
  },
};
