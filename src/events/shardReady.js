import { Events } from 'discord.js';
import { logger } from '../utils/logger.js';

export default {
  name: Events.ShardReady,
  execute(shardId, unavailableGuilds) {
    const unavailable = unavailableGuilds?.size ?? 0;
    logger.info(
      `Shard ${shardId} ready` +
        (unavailable > 0 ? ` (${unavailable} guild(s) currently unavailable)` : '') +
        '.',
    );
  },
};
