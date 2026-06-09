const USERS_COLLECTION = 'users_monitoring';
const ACTIVITY_COLLECTION = 'activity_logs';
const STATUSES = ['online', 'idle', 'dnd', 'offline'];

const ACTIVITY_TYPES_V5 = [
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
];

const ACTIVITY_TYPES_V4 = ACTIVITY_TYPES_V5.filter(
  (t) => t !== 'dm_reminder_snoozed' && t !== 'reminder_snoozed',
);

function userValidator({ withSnooze }) {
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
    createdAt: { bsonType: 'date' },
    updatedAt: { bsonType: 'date' },
  };
  if (withSnooze) {
    properties.snoozedUntil = { bsonType: ['date', 'null'] };
    properties.snoozedAt = { bsonType: ['date', 'null'] };
    properties.snoozeReason = { bsonType: ['string', 'null'], maxLength: 64 };
    properties.lastSnoozeDurationMs = { bsonType: ['int', 'long', 'double', 'null'], minimum: 0 };
    properties.snoozeCount = { bsonType: ['int', 'long', 'double'], minimum: 0 };
  }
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
      validator: userValidator({ withSnooze: true }),
      validationLevel: 'moderate',
      validationAction: 'warn',
    });

    await db.command({
      collMod: ACTIVITY_COLLECTION,
      validator: activityValidator(ACTIVITY_TYPES_V5),
      validationLevel: 'moderate',
      validationAction: 'warn',
    });

    // Backfill snooze fields on existing rows.
    await db.collection(USERS_COLLECTION).updateMany(
      { snoozeCount: { $exists: false } },
      {
        $set: {
          snoozedUntil: null,
          snoozedAt: null,
          snoozeReason: null,
          lastSnoozeDurationMs: null,
          snoozeCount: 0,
        },
      },
    );

    // Composite index for "find users currently snoozed" + "is user X snoozed?"
    // queries. Sparse-ish — most users will have snoozedUntil=null.
    await db
      .collection(USERS_COLLECTION)
      .createIndex({ discordUserId: 1, snoozedUntil: 1 }, { name: 'discordUserId_snoozedUntil' });
  },

  async down(db) {
    await db.command({
      collMod: USERS_COLLECTION,
      validator: userValidator({ withSnooze: false }),
      validationLevel: 'moderate',
      validationAction: 'warn',
    });

    await db.command({
      collMod: ACTIVITY_COLLECTION,
      validator: activityValidator(ACTIVITY_TYPES_V4),
      validationLevel: 'moderate',
      validationAction: 'warn',
    });

    await db.collection(USERS_COLLECTION).updateMany(
      {},
      {
        $unset: {
          snoozedUntil: '',
          snoozedAt: '',
          snoozeReason: '',
          lastSnoozeDurationMs: '',
          snoozeCount: '',
        },
      },
    );

    await db
      .collection(USERS_COLLECTION)
      .dropIndex('discordUserId_snoozedUntil')
      .catch(() => {});
  },
};
