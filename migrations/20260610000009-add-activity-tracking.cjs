const USERS_COLLECTION = 'users_monitoring';
const ACTIVITY_COLLECTION = 'activity_logs';
const STATUSES = ['online', 'idle', 'dnd', 'offline'];
const RICH_ACTIVITY_TYPES = ['playing', 'streaming', 'listening', 'watching', 'competing'];

const ACTIVITY_TYPES_V6 = [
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
];

const ACTIVITY_TYPES_V5 = ACTIVITY_TYPES_V6.filter(
  (t) => t !== 'activity_started' && t !== 'activity_ended',
);

function userValidator({ withActivityTracking }) {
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
    createdAt: { bsonType: 'date' },
    updatedAt: { bsonType: 'date' },
  };
  if (withActivityTracking) {
    properties.currentActivities = {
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
    };
    properties.activityCounts = { bsonType: ['object', 'null'] };
    properties.lastActivityStartedAt = { bsonType: ['date', 'null'] };
    properties.lastActivityEndedAt = { bsonType: ['date', 'null'] };
    properties.lastActivityType = { enum: [...RICH_ACTIVITY_TYPES, null] };
    properties.lastActivityName = { bsonType: ['string', 'null'], maxLength: 256 };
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
      validator: userValidator({ withActivityTracking: true }),
      validationLevel: 'moderate',
      validationAction: 'warn',
    });

    await db.command({
      collMod: ACTIVITY_COLLECTION,
      validator: activityValidator(ACTIVITY_TYPES_V6),
      validationLevel: 'moderate',
      validationAction: 'warn',
    });

    // Backfill activity-tracking fields on existing rows.
    await db.collection(USERS_COLLECTION).updateMany(
      { activityCounts: { $exists: false } },
      {
        $set: {
          currentActivities: [],
          activityCounts: {
            playing: 0,
            streaming: 0,
            listening: 0,
            watching: 0,
            competing: 0,
          },
          lastActivityStartedAt: null,
          lastActivityEndedAt: null,
          lastActivityType: null,
          lastActivityName: null,
        },
      },
    );

    // Useful for "who's currently in-game" dashboards.
    await db
      .collection(USERS_COLLECTION)
      .createIndex(
        { guildId: 1, lastActivityStartedAt: -1 },
        { name: 'guildId_lastActivityStartedAt' },
      );
    await db
      .collection(USERS_COLLECTION)
      .createIndex(
        { guildId: 1, 'currentActivities.type': 1 },
        { name: 'guildId_currentActivities_type' },
      );
  },

  async down(db) {
    await db.command({
      collMod: USERS_COLLECTION,
      validator: userValidator({ withActivityTracking: false }),
      validationLevel: 'moderate',
      validationAction: 'warn',
    });

    await db.command({
      collMod: ACTIVITY_COLLECTION,
      validator: activityValidator(ACTIVITY_TYPES_V5),
      validationLevel: 'moderate',
      validationAction: 'warn',
    });

    await db.collection(USERS_COLLECTION).updateMany(
      {},
      {
        $unset: {
          currentActivities: '',
          activityCounts: '',
          lastActivityStartedAt: '',
          lastActivityEndedAt: '',
          lastActivityType: '',
          lastActivityName: '',
        },
      },
    );

    await db
      .collection(USERS_COLLECTION)
      .dropIndex('guildId_lastActivityStartedAt')
      .catch(() => {});
    await db
      .collection(USERS_COLLECTION)
      .dropIndex('guildId_currentActivities_type')
      .catch(() => {});
  },
};
