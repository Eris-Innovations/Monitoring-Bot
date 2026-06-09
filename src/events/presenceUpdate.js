import { Events } from 'discord.js';
import { getPresenceTracker } from '../services/presenceTracker.js';
import { logger } from '../utils/logger.js';

export default {
  name: Events.PresenceUpdate,
  async execute(oldPresence, newPresence) {
    try {
      await getPresenceTracker().handle(oldPresence, newPresence);
    } catch (error) {
      logger.error('presenceUpdate handler failed', error);
    }
  },
};
