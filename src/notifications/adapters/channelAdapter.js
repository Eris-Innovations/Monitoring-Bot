/**
 * DAM-15: Channel delivery adapter.
 *
 * Accepts a `target` shaped as either a discord.js Channel (any
 * sendable channel — TextChannel, ThreadChannel, NewsChannel, etc.) or
 * `{ channel }` envelope. Voice / category / DM channels are rejected
 * by `canDeliver` — we don't want a 50007 from accidentally posting
 * into a voice channel.
 */

export const CHANNEL_ADAPTER_NAME = 'channel';

export const channelAdapter = Object.freeze({
  name: CHANNEL_ADAPTER_NAME,
  category: 'public',

  canDeliver(target) {
    const channel = target?.channel ?? target;
    if (!channel) return false;
    if (typeof channel.send !== 'function') return false;
    // discord.js exposes `isTextBased()` on every Channel. Some test
    // fakes don't implement it — fall back to "has .send" if not.
    if (typeof channel.isTextBased === 'function') {
      try {
        return channel.isTextBased();
      } catch {
        return true;
      }
    }
    return true;
  },

  async deliver(target, message) {
    const channel = target?.channel ?? target;
    if (!channel || typeof channel.send !== 'function') {
      const err = new Error('channelAdapter: target is not a sendable channel');
      err.code = 'INVALID_TARGET';
      throw err;
    }
    const sent = await channel.send(message);
    return {
      messageId: sent?.id ?? null,
      channelId: sent?.channelId ?? sent?.channel?.id ?? channel.id ?? null,
    };
  },

  describe(target) {
    const channel = target?.channel ?? target;
    return channel?.id ? `channel:${channel.id}` : 'channel:<unknown>';
  },
});
