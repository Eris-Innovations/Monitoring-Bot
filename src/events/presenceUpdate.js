import { Events } from 'discord.js';
import { PresenceTracker } from '../services/presenceTracker.js';
import { logger } from '../utils/logger.js';

let tracker;
function getTracker() {
  if (!tracker) tracker = new PresenceTracker();
  return tracker;
}

export default {
  name: Events.PresenceUpdate,
  async execute(oldPresence, newPresence) {
    try {
      await getTracker().handle(oldPresence, newPresence);
    } catch (error) {
      logger.error('presenceUpdate handler failed', error);
    }
  },
};
