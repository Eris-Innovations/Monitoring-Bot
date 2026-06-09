import { config } from '../config/index.js';
import { logger } from '../utils/logger.js';

export function keyFor(discordUserId, guildId) {
  return `${guildId}:${discordUserId}`;
}

export function clampTimeout(requestedMs, { min, max, fallback }) {
  const candidate = Number.isFinite(requestedMs) ? requestedMs : fallback;
  if (candidate < min) return min;
  if (candidate > max) return max;
  return candidate;
}

/**
 * In-memory per-user idle timer registry.
 *
 * Not persistent across restarts by design — idle timers represent transient,
 * "is the user still idle right now?" state. On bot restart, we get fresh
 * presence events that re-establish current state.
 */
export class IdleTimerManager {
  constructor({
    options = config.idleTimer,
    onTimeout,
    log = logger,
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout,
  } = {}) {
    this.options = options;
    this.onTimeout = onTimeout ?? (() => {});
    this.logger = log;
    this.setTimeoutFn = setTimeoutFn;
    this.clearTimeoutFn = clearTimeoutFn;
    this.timers = new Map();
  }

  resolveTimeout(requestedMs) {
    return clampTimeout(requestedMs, {
      min: this.options.minTimeoutMs,
      max: this.options.maxTimeoutMs,
      fallback: this.options.defaultTimeoutMs,
    });
  }

  has(discordUserId, guildId) {
    return this.timers.has(keyFor(discordUserId, guildId));
  }

  size() {
    return this.timers.size;
  }

  /**
   * Start (or restart) a timer for this user. If a timer already exists, it is
   * cancelled and replaced — guarantees only one outstanding timer per user.
   */
  start({ discordUserId, guildId, timeoutMs, idleSince, context = {} }) {
    if (!this.options.enabled) return null;
    if (!discordUserId || !guildId) return null;

    const key = keyFor(discordUserId, guildId);
    const existing = this.timers.get(key);
    if (existing) this.clearTimeoutFn(existing.handle);

    const resolved = this.resolveTimeout(timeoutMs);
    const startedAt = new Date();
    const firesAt = new Date(startedAt.getTime() + resolved);

    const handle = this.setTimeoutFn(async () => {
      this.timers.delete(key);
      try {
        await this.onTimeout({
          discordUserId,
          guildId,
          timeoutMs: resolved,
          idleSince: idleSince ?? startedAt,
          firedAt: new Date(),
          context,
        });
      } catch (error) {
        this.logger.error(`idle-timer onTimeout failed for ${key}`, error);
      }
    }, resolved);

    if (typeof handle?.unref === 'function') handle.unref();

    const entry = {
      handle,
      startedAt,
      firesAt,
      timeoutMs: resolved,
      idleSince: idleSince ?? startedAt,
    };
    this.timers.set(key, entry);
    this.logger.debug?.(
      `idle-timer started for ${key} (timeout=${resolved}ms, fires=${firesAt.toISOString()})`,
    );
    return entry;
  }

  cancel({ discordUserId, guildId }) {
    const key = keyFor(discordUserId, guildId);
    const existing = this.timers.get(key);
    if (!existing) return false;
    this.clearTimeoutFn(existing.handle);
    this.timers.delete(key);
    this.logger.debug?.(`idle-timer cancelled for ${key}`);
    return true;
  }

  /** Clear all timers (call on shutdown). */
  dispose() {
    for (const entry of this.timers.values()) {
      this.clearTimeoutFn(entry.handle);
    }
    const cleared = this.timers.size;
    this.timers.clear();
    if (cleared > 0) {
      this.logger.info(`idle-timer: cleared ${cleared} pending timer(s) on shutdown.`);
    }
    return cleared;
  }
}
