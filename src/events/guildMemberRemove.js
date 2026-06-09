import { Events } from 'discord.js';
import { MemberLifecycleTracker } from '../services/memberLifecycleTracker.js';
import { logger } from '../utils/logger.js';

let tracker;
function getTracker() {
  if (!tracker) tracker = new MemberLifecycleTracker();
  return tracker;
}

export default {
  name: Events.GuildMemberRemove,
  async execute(member) {
    try {
      await getTracker().handleLeave(member);
    } catch (error) {
      logger.error('guildMemberRemove handler failed', error);
    }
  },
};
