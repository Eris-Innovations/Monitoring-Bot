import { Events } from 'discord.js';
import { logger } from '../utils/logger.js';

export default {
  name: Events.ShardResume,
  execute(shardId, replayedEvents) {
    logger.info(`Shard ${shardId} resumed (replayed ${replayedEvents} event(s)).`);
  },
};
