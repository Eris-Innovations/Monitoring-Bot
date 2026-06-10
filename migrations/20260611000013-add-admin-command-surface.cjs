/**
 * DAM-19 / DAM-21: schema surface for the admin command suite.
 *
 * Two changes:
 *
 *   1. users_monitoring — extends the validator to allow the new
 *      `reminderCooldownMs` field (set by `/monitor setcooldown`).
 *      Optional / nullable; null falls back to the global
 *      config.reminders.repeatIntervalMs at fire time.
 *
 *   2. guild_settings — NEW collection, one document per guild,
 *      storing admin-managed overrides for the alert channel IDs
 *      and the alert templates. The alert services consult this
 *      collection (cached) BEFORE falling back to env vars.
 *
 * The DAM-12 work added the validator pattern; this migration follows
 * the same `collMod` + index + (idempotent) collection-create flow.
 */

const USERS_COLLECTION = 'users_monitoring';
const GUILD_SETTINGS_COLLECTION = 'guild_settings';

const STATUSES = ['online', 'idle', 'dnd', 'offline'];
const RICH_ACTIVITY_TYPES = ['playing', 'streaming', 'listening', 'watching', 'competing'];

/**
 * Full users_monitoring validator at V9. Identical to V8 except for
 * the addition of the `reminderCooldownMs` property. Keeping the
 * whole document inline (rather than spreading from V8) makes the
 * roll-back path obvious — we re-issue the V8 validator on `down`.
 */
function userValidatorV9() {
  return {
    $jsonSchema: {
      bsonType: 'object',
      required: ['discordUserId', 'guildId', 'monitoringEnabled', 'monitoringLevel'],
      properties: {
        discordUserId: { bsonType: 'string', minLength: 1 },
        guildId: { bsonType: 'string', minLength: 1 },
        username: { bsonType: ['string', 'null'] },
        displayName: { bsonType: ['string', 'null'] },
        monitoringEnabled: { bsonType: 'bool' },
        monitoringLevel: { enum: ['low', 'medium', 'high'] },
        monitoringReason: { bsonType: ['string', 'null'], maxLength: 1000 },
        alertChannelId: { bsonType: ['string', 'null'] },
        addedBy: { bsonType: ['string', 'null'] },
        notes: { bsonType: ['string', 'null'], maxLength: 2000 },
        tags: { bsonType: 'array', items: { bsonType: 'string' } },
        currentStatus: { enum: [...STATUSES, null] },
        previousStatus: { enum: [...STATUSES, null] },
        lastSeenAt: { bsonType: ['date', 'null'] },
        lastOnlineAt: { bsonType: ['date', 'null'] },
        lastOfflineAt: { bsonType: ['date', 'null'] },
        lastStatusChangeAt: { bsonType: ['date', 'null'] },
        statusCounts: { bsonType: ['object', 'null'] },
        totalTransitions: { bsonType: ['int', 'long', 'double'], minimum: 0 },
        isInGuild: { bsonType: 'bool' },
        firstSeenAt: { bsonType: ['date', 'null'] },
        joinedAt: { bsonType: ['date', 'null'] },
        leftAt: { bsonType: ['date', 'null'] },
        joinCount: { bsonType: ['int', 'long', 'double'], minimum: 0 },
        leaveCount: { bsonType: ['int', 'long', 'double'], minimum: 0 },
        isBot: { bsonType: 'bool' },
        autoRegistered: { bsonType: 'bool' },
        idleTimeoutMs: { bsonType: ['int', 'long', 'double', 'null'], minimum: 1 },
        lastIdleTimeoutAt: { bsonType: ['date', 'null'] },
        idleTimeoutCount: { bsonType: ['int', 'long', 'double'], minimum: 0 },
        // DAM-19: new field.
        reminderCooldownMs: { bsonType: ['int', 'long', 'double', 'null'], minimum: 0 },
        snoozedUntil: { bsonType: ['date', 'null'] },
        snoozedAt: { bsonType: ['date', 'null'] },
        snoozeReason: { bsonType: ['string', 'null'], maxLength: 64 },
        lastSnoozeDurationMs: { bsonType: ['int', 'long', 'double', 'null'], minimum: 0 },
        snoozeCount: { bsonType: ['int', 'long', 'double'], minimum: 0 },
        currentActivities: {
          bsonType: 'array',
          items: {
            bsonType: 'object',
            required: ['type', 'key', 'seenAt'],
            properties: {
              type: { enum: RICH_ACTIVITY_TYPES },
              key: { bsonType: 'string', minLength: 1 },
              name: { bsonType: ['string', 'null'] },
              applicationId: { bsonType: ['string', 'null'] },
              details: { bsonType: ['string', 'null'] },
              state: { bsonType: ['string', 'null'] },
              url: { bsonType: ['string', 'null'] },
              startedAt: { bsonType: ['date', 'null'] },
              seenAt: { bsonType: 'date' },
            },
          },
        },
        activityCounts: { bsonType: ['object', 'null'] },
        lastActivityStartedAt: { bsonType: ['date', 'null'] },
        lastActivityEndedAt: { bsonType: ['date', 'null'] },
        lastActivityType: { enum: [...RICH_ACTIVITY_TYPES, null] },
        lastActivityName: { bsonType: ['string', 'null'], maxLength: 256 },
        notificationPreferences: {
          bsonType: ['object', 'null'],
          properties: {
            appAlerts: {
              bsonType: ['object', 'null'],
              properties: {
                channelEnabled: { bsonType: 'bool' },
                dmEnabled: { bsonType: 'bool' },
                mutedApps: { bsonType: 'array', items: { bsonType: 'string' } },
              },
            },
            presenceAlerts: {
              bsonType: ['object', 'null'],
              properties: {
                channelEnabled: { bsonType: 'bool' },
                dmEnabled: { bsonType: 'bool' },
                mutedTransitions: { bsonType: 'array', items: { enum: STATUSES } },
              },
            },
          },
        },
        createdAt: { bsonType: 'date' },
        updatedAt: { bsonType: 'date' },
      },
    },
  };
}

/** Same as V9 minus reminderCooldownMs — used by the `down` migration. */
function userValidatorV8() {
  const v9 = userValidatorV9();
  delete v9.$jsonSchema.properties.reminderCooldownMs;
  return v9;
}

function guildSettingsValidator() {
  return {
    $jsonSchema: {
      bsonType: 'object',
      required: ['guildId'],
      properties: {
        guildId: { bsonType: 'string', minLength: 1 },
        alerts: {
          bsonType: ['object', 'null'],
          properties: {
            appChannelId: { bsonType: ['string', 'null'] },
            presenceChannelId: { bsonType: ['string', 'null'] },
          },
        },
        templates: {
          bsonType: ['object', 'null'],
          properties: {
            appLaunch: { bsonType: ['object', 'null'] },
            presenceStatus: { bsonType: ['object', 'null'] },
          },
        },
        updatedBy: { bsonType: ['string', 'null'] },
        createdAt: { bsonType: 'date' },
        updatedAt: { bsonType: 'date' },
      },
    },
  };
}

module.exports = {
  async up(db) {
    // 1. users_monitoring: extend validator to allow reminderCooldownMs.
    await db.command({
      collMod: USERS_COLLECTION,
      validator: userValidatorV9(),
      validationLevel: 'moderate',
      validationAction: 'warn',
    });

    // 2. guild_settings: idempotent collection-create. createCollection
    // throws NamespaceExists (48) if the collection already exists —
    // we swallow that specific case so reruns are safe.
    try {
      await db.createCollection(GUILD_SETTINGS_COLLECTION, {
        validator: guildSettingsValidator(),
        validationLevel: 'moderate',
        validationAction: 'warn',
      });
    } catch (err) {
      if (err?.codeName !== 'NamespaceExists' && err?.code !== 48) throw err;
      await db.command({
        collMod: GUILD_SETTINGS_COLLECTION,
        validator: guildSettingsValidator(),
        validationLevel: 'moderate',
        validationAction: 'warn',
      });
    }

    await db
      .collection(GUILD_SETTINGS_COLLECTION)
      .createIndex({ guildId: 1 }, { unique: true, name: 'guildId_unique' });
  },

  async down(db) {
    // Roll back the users_monitoring validator to V8 (no
    // reminderCooldownMs in the schema). Any documents that already
    // have the field will fail STRICT validation, but our validation
    // level is `moderate` + action `warn` — so they're tolerated and
    // simply unset below.
    await db.command({
      collMod: USERS_COLLECTION,
      validator: userValidatorV8(),
      validationLevel: 'moderate',
      validationAction: 'warn',
    });

    await db.collection(USERS_COLLECTION).updateMany({}, { $unset: { reminderCooldownMs: '' } });

    // Drop the guild_settings collection. The `down` path is
    // destructive intentionally — there's no useful "partial" rollback
    // and the alternative of leaving the collection orphaned is worse.
    await db
      .collection(GUILD_SETTINGS_COLLECTION)
      .drop()
      .catch((err) => {
        if (err?.codeName !== 'NamespaceNotFound' && err?.code !== 26) throw err;
      });
  },
};
