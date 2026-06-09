import { Events } from 'discord.js';
import { logger } from '../utils/logger.js';

export default {
  name: Events.Warn,
  execute(message) {
    logger.warn(`Discord client warning: ${message}`);
  },
};
