import { Events } from 'discord.js';
import { logger } from '../utils/logger.js';

export default {
  name: Events.ShardDisconnect,
  execute(event, shardId) {
    logger.warn(
      `Shard ${shardId} disconnected (code=${event?.code ?? 'unknown'}, ` +
        `reason=${event?.reason || 'none'}).`,
    );
  },
};
