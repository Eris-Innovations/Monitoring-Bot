import { Events } from 'discord.js';
import { logger } from '../utils/logger.js';

export default {
  name: Events.Invalidated,
  execute() {
    logger.error(
      'Discord session was invalidated and cannot reconnect (likely token reset or kicked ' +
        'by another login). Shutting down so the process supervisor can restart cleanly.',
    );
    process.exit(1);
  },
};
