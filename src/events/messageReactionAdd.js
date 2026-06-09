import { ChannelType, Events } from 'discord.js';
import { config } from '../config/index.js';
import { getSnoozeService } from '../services/snoozeService.js';
import { logger } from '../utils/logger.js';

/**
 * DAM-10: React-based reminder snooze.
 *
 * When a user reacts to one of our DM reminders with the configured snooze
 * emoji, look the message up in `activity_logs` (we stamped `metadata.messageId`
 * onto every `dm_reminder_sent` row) to recover the originating guild, then
 * apply a snooze via `SnoozeService.handleReactionSnooze()`.
 *
 * Filters (cheapest → most expensive):
 *   1. Master switches off               → skip
 *   2. Reactor is a bot                  → skip (this includes our own message.react)
 *   3. Reaction emoji != configured one  → skip
 *   4. Channel is not a DM               → skip
 *   5. Reaction is on uncached message   → fetch the partial first
 *   6. Author of message != our bot user → skip
 *   7. Then defer to SnoozeService
 */
export default {
  name: Events.MessageReactionAdd,
  async execute(reaction, user) {
    try {
      if (!config.snooze.enabled || !config.snooze.reactEnabled) return;
      if (user?.bot) return;
      const emojiName = reaction.emoji?.name ?? null;
      if (emojiName !== config.snooze.emoji) return;

      // Discord may give us a partial reaction/message when the bot wasn't
      // online at original send time. Fetch before inspecting.
      let resolvedReaction = reaction;
      if (resolvedReaction.partial) {
        try {
          resolvedReaction = await resolvedReaction.fetch();
        } catch (err) {
          logger.warn(`messageReactionAdd: failed to fetch partial reaction: ${err?.message}`);
          return;
        }
      }
      let message = resolvedReaction.message;
      if (message.partial) {
        try {
          message = await message.fetch();
        } catch (err) {
          logger.warn(`messageReactionAdd: failed to fetch partial message: ${err?.message}`);
          return;
        }
      }

      // Snooze applies only to our DM reminders. Reject anything that isn't a
      // direct-message channel.
      if (message.channel?.type !== ChannelType.DM) return;

      // Must be a message WE sent (defence-in-depth — the activity_log lookup
      // also gates this, but skipping cheaply when we can saves a DB hit).
      const botUserId = resolvedReaction.client?.user?.id ?? null;
      if (botUserId && message.author?.id && message.author.id !== botUserId) return;

      const result = await getSnoozeService().handleReactionSnooze({
        reactorUserId: user.id,
        messageId: message.id,
        // null lets the service pick the configured default duration
        durationMs: null,
      });

      if (result) {
        logger.info(
          `Reaction snooze: user=${user.id} reacted ${emojiName} to DM ${message.id} ` +
            `→ snoozed until ${result.snoozedUntil.toISOString()}.`,
        );
      }
    } catch (error) {
      logger.error('messageReactionAdd handler failed', error);
    }
  },
};
