import { logger } from '../utils/logger.js';

export function keyFor(discordUserId, guildId) {
  return `${guildId}:${discordUserId}`;
}

/**
 * In-memory per-user "reminder session" state. Lives alongside IdleTimerManager:
 *   - `start()`  is called when a user transitions INTO `idle` (creates fresh session)
 *   - `clear()`  is called when a user transitions OUT OF `idle` (resets the count)
 *   - `get()`    is called by the idle-timeout handler to read/mutate count + inFlight
 *
 * This is purely process-local; sessions do not survive restart (intentional —
 * timers don't either, and we don't want zombie reminder counters lingering).
 */
export class ReminderSessionTracker {
  constructor({ log = logger } = {}) {
    this.sessions = new Map();
    this.logger = log;
  }

  /**
   * Create or replace a session. Always resets `reminderCount` to 0 and
   * `maxReached` to false — by design, since a new idle transition means a new
   * reminder window.
   */
  start({ discordUserId, guildId, idleSince = new Date() }) {
    const key = keyFor(discordUserId, guildId);
    const session = {
      key,
      discordUserId,
      guildId,
      idleSince,
      reminderCount: 0,
      lastSendAt: null,
      maxReached: false,
      inFlight: false,
      createdAt: new Date(),
    };
    this.sessions.set(key, session);
    return session;
  }

  get({ discordUserId, guildId }) {
    return this.sessions.get(keyFor(discordUserId, guildId)) ?? null;
  }

  has({ discordUserId, guildId }) {
    return this.sessions.has(keyFor(discordUserId, guildId));
  }

  /** Returns true if a session existed and was deleted. */
  clear({ discordUserId, guildId }) {
    return this.sessions.delete(keyFor(discordUserId, guildId));
  }

  size() {
    return this.sessions.size;
  }

  /** Clear every session. Call on shutdown. */
  dispose() {
    const cleared = this.sessions.size;
    this.sessions.clear();
    if (cleared > 0) {
      this.logger.info(`reminder-session: cleared ${cleared} session(s) on shutdown.`);
    }
    return cleared;
  }
}
