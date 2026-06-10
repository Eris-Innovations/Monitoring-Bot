/**
 * DAM-15: DM delivery adapter.
 *
 * The notification framework hands us a `target` object whose shape is
 * defined by the type's `resolveRecipient()` — for DM we expect a
 * Discord `User`-like with a `.send()` method (the production discord.js
 * User has it; tests pass a fake user with the same shape).
 *
 * Adapters never decide WHETHER to send (that's the service / type's
 * job — preferences, opt-outs). They only know HOW to deliver to their
 * surface, and they throw on failure so the retry layer can classify.
 */

export const DM_ADAPTER_NAME = 'dm';

export const dmAdapter = Object.freeze({
  name: DM_ADAPTER_NAME,
  category: 'private',

  /**
   * Returns true iff `target` looks like something we can DM. We accept
   * both raw User objects and `{ user }` envelopes — the type's
   * recipient-resolver can pass either.
   */
  canDeliver(target) {
    const user = target?.user ?? target;
    return Boolean(user) && typeof user.send === 'function';
  },

  /**
   * Deliver `message` (a `MessagePayload` / `MessageCreateOptions` —
   * typically `{ embeds: [embed] }`) to the user. Returns the underlying
   * message on success. Throws on failure for the retry layer.
   *
   * Failure → caller wraps in classifyError + retry.
   */
  async deliver(target, message) {
    const user = target?.user ?? target;
    if (!user || typeof user.send !== 'function') {
      const err = new Error('dmAdapter: target is not a sendable user');
      err.code = 'INVALID_TARGET';
      throw err;
    }
    const sent = await user.send(message);
    return {
      messageId: sent?.id ?? null,
      channelId: sent?.channelId ?? sent?.channel?.id ?? null,
    };
  },

  /**
   * Best-effort identity string for logging. Doesn't fetch anything.
   */
  describe(target) {
    const user = target?.user ?? target;
    return user?.id ? `dm:${user.id}` : 'dm:<unknown>';
  },
});
