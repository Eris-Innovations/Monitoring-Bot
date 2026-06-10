/**
 * DAM-19: Per-guild settings service.
 *
 * Centralises read/write access to the `guild_settings` collection and
 * adds a small TTL cache so the hot path (every alert send) doesn't
 * issue a Mongo query per delivery.
 *
 * Cache semantics:
 *
 *   - Lazy population: first `get(guildId)` after a TTL expiry does a
 *     fresh Mongo read; subsequent reads in the window hit the cache.
 *   - Write-through: `setAlertChannel`, `setTemplateField` etc.
 *     refresh the cache entry inline so the next read sees the new
 *     value immediately, with no TTL gap.
 *   - Explicit invalidation: `invalidate(guildId)` for tests and the
 *     case where another process edits the collection.
 *
 * The service is a singleton because both alertService and
 * presenceAlertService need to consult it from inside the dispatch
 * hot path. Tests instantiate their own `GuildSettingsService({...})`
 * with an injected model + clock — same pattern as the rest of the
 * service layer.
 */

import { GuildSettings } from '../database/models/index.js';
import { logger as defaultLogger } from '../utils/logger.js';

const DEFAULT_CACHE_TTL_MS = 30_000;
const NEGATIVE_CACHE_TTL_MS = 5_000; // cache "no doc" briefly to avoid hammering on guilds with no settings

const EMPTY_SETTINGS = Object.freeze({
  alerts: Object.freeze({ appChannelId: null, presenceChannelId: null }),
  templates: Object.freeze({
    appLaunch: Object.freeze({}),
    presenceStatus: Object.freeze({}),
  }),
});

export class GuildSettingsService {
  constructor({
    model = GuildSettings,
    cacheTtlMs = DEFAULT_CACHE_TTL_MS,
    log = defaultLogger,
    now = () => Date.now(),
  } = {}) {
    this.Model = model;
    this.cacheTtlMs = cacheTtlMs;
    this.logger = log;
    this.now = now;
    // Map<guildId, { value, expiresAt }>. `value` is the plain
    // settings object (cloned from the Mongo doc) or EMPTY_SETTINGS
    // for negative-cached "no document" entries.
    this._cache = new Map();
  }

  /**
   * Returns the plain settings object for a guild, hitting the cache
   * when possible. Always returns a usable object — falls back to
   * EMPTY_SETTINGS when there's no doc OR when a Mongo error happens
   * (so the alert hot path NEVER blocks on guild-settings unavailability).
   */
  async get(guildId) {
    if (!guildId) return EMPTY_SETTINGS;

    const cached = this._cache.get(guildId);
    if (cached && cached.expiresAt > this.now()) {
      return cached.value;
    }

    try {
      const doc = await this.Model.findOne({ guildId }).lean();
      const value = doc
        ? {
            alerts: {
              appChannelId: doc.alerts?.appChannelId ?? null,
              presenceChannelId: doc.alerts?.presenceChannelId ?? null,
            },
            templates: {
              appLaunch: doc.templates?.appLaunch ?? {},
              presenceStatus: doc.templates?.presenceStatus ?? {},
            },
            updatedBy: doc.updatedBy ?? null,
            updatedAt: doc.updatedAt ?? null,
          }
        : EMPTY_SETTINGS;
      this._cache.set(guildId, {
        value,
        expiresAt: this.now() + (doc ? this.cacheTtlMs : NEGATIVE_CACHE_TTL_MS),
      });
      return value;
    } catch (err) {
      this.logger.error(`guildSettingsService.get(${guildId}) failed`, err);
      return EMPTY_SETTINGS;
    }
  }

  /**
   * Resolve the channel ID for a specific alert type. Convenience
   * wrapper around `get()` that returns null when nothing is set so
   * callers can `?? config.foo.channelId` to fall back to env.
   *
   * `feature` ∈ { 'app', 'presence' }.
   */
  async resolveAlertChannelId(guildId, feature) {
    const s = await this.get(guildId);
    if (feature === 'app') return s.alerts?.appChannelId ?? null;
    if (feature === 'presence') return s.alerts?.presenceChannelId ?? null;
    return null;
  }

  /**
   * Resolve a specific template field. `templateType` is the same key
   * as in the schema (`appLaunch` | `presenceStatus`); `field` is one
   * of the per-type fields (see `APP_LAUNCH_TEMPLATE_FIELDS` etc.).
   * Returns null when the override isn't set — callers fall back to
   * env/default in that case.
   */
  async resolveTemplateField(guildId, templateType, field) {
    const s = await this.get(guildId);
    const bag = s.templates?.[templateType];
    if (!bag) return null;
    const v = bag[field];
    return typeof v === 'string' && v.length > 0 ? v : null;
  }

  /**
   * Set / clear an alert channel override. Pass `null` for channelId
   * to clear (the alert service then falls back to env config).
   * Updates the cache write-through.
   */
  async setAlertChannel({ guildId, feature, channelId, updatedBy = null }) {
    if (!guildId) throw new Error('guildSettingsService.setAlertChannel: guildId required');
    if (feature !== 'app' && feature !== 'presence') {
      throw new Error(`guildSettingsService.setAlertChannel: invalid feature "${feature}"`);
    }
    const field = feature === 'app' ? 'alerts.appChannelId' : 'alerts.presenceChannelId';
    const update = {
      $set: { [field]: channelId ?? null },
    };
    if (updatedBy) update.$set.updatedBy = updatedBy;
    const doc = await this.Model.findOneAndUpdate(
      { guildId },
      { ...update, $setOnInsert: { guildId } },
      { new: true, upsert: true, setDefaultsOnInsert: true },
    ).lean();
    this._writeThrough(guildId, doc);
    return doc;
  }

  /**
   * Set / clear a single template field. Validated against the per-type
   * allowlist (the command layer validates too, but defence in depth).
   */
  async setTemplateField({ guildId, templateType, field, value, updatedBy = null }) {
    if (!guildId) throw new Error('guildSettingsService.setTemplateField: guildId required');
    if (templateType !== 'appLaunch' && templateType !== 'presenceStatus') {
      throw new Error(
        `guildSettingsService.setTemplateField: invalid templateType "${templateType}"`,
      );
    }
    if (typeof field !== 'string' || !field) {
      throw new Error('guildSettingsService.setTemplateField: field required');
    }
    const path = `templates.${templateType}.${field}`;
    const update = value ? { $set: { [path]: value } } : { $unset: { [path]: '' } };
    if (updatedBy) {
      update.$set = { ...(update.$set ?? {}), updatedBy };
    }
    const doc = await this.Model.findOneAndUpdate(
      { guildId },
      { ...update, $setOnInsert: { guildId } },
      { new: true, upsert: true, setDefaultsOnInsert: true },
    ).lean();
    this._writeThrough(guildId, doc);
    return doc;
  }

  /**
   * Clear all overrides for a guild — used by `/monitor reset` when
   * the admin opts to also wipe guild-level overrides.
   */
  async clear(guildId) {
    if (!guildId) return;
    await this.Model.deleteOne({ guildId });
    this.invalidate(guildId);
  }

  invalidate(guildId) {
    if (guildId) this._cache.delete(guildId);
    else this._cache.clear();
  }

  _writeThrough(guildId, doc) {
    if (!doc) {
      this._cache.delete(guildId);
      return;
    }
    this._cache.set(guildId, {
      value: {
        alerts: {
          appChannelId: doc.alerts?.appChannelId ?? null,
          presenceChannelId: doc.alerts?.presenceChannelId ?? null,
        },
        templates: {
          appLaunch: doc.templates?.appLaunch ?? {},
          presenceStatus: doc.templates?.presenceStatus ?? {},
        },
        updatedBy: doc.updatedBy ?? null,
        updatedAt: doc.updatedAt ?? null,
      },
      expiresAt: this.now() + this.cacheTtlMs,
    });
  }
}

// ── singleton ───────────────────────────────────────────────────────────────

let singleton = null;

export function getGuildSettingsService() {
  if (!singleton) singleton = new GuildSettingsService();
  return singleton;
}

export function resetGuildSettingsServiceSingleton() {
  singleton = null;
}

export { EMPTY_SETTINGS };
