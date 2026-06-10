const USERS_COLLECTION = 'users_monitoring';
const ACTIVITY_COLLECTION = 'activity_logs';
const STATUSES = ['online', 'idle', 'dnd', 'offline'];
const RICH_ACTIVITY_TYPES = ['playing', 'streaming', 'listening', 'watching', 'competing'];

// DAM-16: extends the V7 activity-types enum with three new presence
// alert audit types. Same roll-forward / roll-back pattern as DAM-14.
const ACTIVITY_TYPES_V8 = [
  'message_create',
  'message_edit',
  'message_delete',
  'voice_join',
  'voice_leave',
  'voice_move',
  'member_join',
  'member_leave',
  'member_update',
  'role_update',
  'nickname_change',
  'reaction_add',
  'reaction_remove',
  'presence_update',
  'idle_timeout',
  'dm_reminder_sent',
  'dm_reminder_failed',
  'dm_reminder_snoozed',
  'reminder_snoozed',
  'activity_started',
  'activity_ended',
  'app_alert_sent',
  'app_alert_failed',
  'app_alert_skipped',
  'presence_alert_sent',
  'presence_alert_failed',
  'presence_alert_skipped',
];

const ACTIVITY_TYPES_V7 = ACTIVITY_TYPES_V8.filter(
  (t) =>
    t !== 'presence_alert_sent' && t !== 'presence_alert_failed' && t !== 'presence_alert_skipped',
);

// Validator for `users_monitoring`. `withPresenceAlerts=true` extends
// the DAM-14 notificationPreferences subdoc with a presenceAlerts block.
function userValidator({ withPresenceAlerts }) {
  const properties = {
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
    createdAt: { bsonType: 'date' },
    updatedAt: { bsonType: 'date' },
  };

  // notificationPreferences always allowed (DAM-14 baseline), but the
  // shape of the inner subdoc grows here.
  const notificationPrefsProps = {
    appAlerts: {
      bsonType: ['object', 'null'],
      properties: {
        channelEnabled: { bsonType: 'bool' },
        dmEnabled: { bsonType: 'bool' },
        mutedApps: { bsonType: 'array', items: { bsonType: 'string' } },
      },
    },
  };
  if (withPresenceAlerts) {
    notificationPrefsProps.presenceAlerts = {
      bsonType: ['object', 'null'],
      properties: {
        channelEnabled: { bsonType: 'bool' },
        dmEnabled: { bsonType: 'bool' },
        mutedTransitions: {
          bsonType: 'array',
          items: { enum: STATUSES },
        },
      },
    };
  }
  properties.notificationPreferences = {
    bsonType: ['object', 'null'],
    properties: notificationPrefsProps,
  };

  return {
    $jsonSchema: {
      bsonType: 'object',
      required: ['discordUserId', 'guildId', 'monitoringEnabled', 'monitoringLevel'],
      properties,
    },
  };
}

function activityValidator(types) {
  return {
    $jsonSchema: {
      bsonType: 'object',
      required: ['discordUserId', 'guildId', 'activityType', 'timestamp'],
      properties: {
        discordUserId: { bsonType: 'string', minLength: 1 },
        guildId: { bsonType: 'string', minLength: 1 },
        activityType: { enum: types },
        channelId: { bsonType: ['string', 'null'] },
        channelName: { bsonType: ['string', 'null'] },
        content: { bsonType: ['string', 'null'], maxLength: 4000 },
        metadata: { bsonType: ['object', 'null'] },
        timestamp: { bsonType: 'date' },
        createdAt: { bsonType: 'date' },
      },
    },
  };
}

module.exports = {
  async up(db) {
    await db.command({
      collMod: USERS_COLLECTION,
      validator: userValidator({ withPresenceAlerts: true }),
      validationLevel: 'moderate',
      validationAction: 'warn',
    });

    await db.command({
      collMod: ACTIVITY_COLLECTION,
      validator: activityValidator(ACTIVITY_TYPES_V8),
      validationLevel: 'moderate',
      validationAction: 'warn',
    });

    // Backfill default presenceAlerts subdoc for users that already
    // have a notificationPreferences object but no presenceAlerts key.
    // Mirrors DAM-14 defaults (channel ON, DM OFF, no mutes).
    await db.collection(USERS_COLLECTION).updateMany(
      {
        notificationPreferences: { $exists: true },
        'notificationPreferences.presenceAlerts': { $exists: false },
      },
      {
        $set: {
          'notificationPreferences.presenceAlerts': {
            channelEnabled: true,
            dmEnabled: false,
            mutedTransitions: [],
          },
        },
      },
    );

    // Bulk-prefs lookup index, mirroring the DAM-14 appAlerts variant.
    await db
      .collection(USERS_COLLECTION)
      .createIndex(
        { guildId: 1, 'notificationPreferences.presenceAlerts.channelEnabled': 1 },
        { name: 'guildId_presenceAlerts_channelEnabled' },
      );
  },

  async down(db) {
    await db.command({
      collMod: USERS_COLLECTION,
      validator: userValidator({ withPresenceAlerts: false }),
      validationLevel: 'moderate',
      validationAction: 'warn',
    });

    await db.command({
      collMod: ACTIVITY_COLLECTION,
      validator: activityValidator(ACTIVITY_TYPES_V7),
      validationLevel: 'moderate',
      validationAction: 'warn',
    });

    await db
      .collection(USERS_COLLECTION)
      .updateMany({}, { $unset: { 'notificationPreferences.presenceAlerts': '' } });

    await db
      .collection(USERS_COLLECTION)
      .dropIndex('guildId_presenceAlerts_channelEnabled')
      .catch(() => {});
  },
};
