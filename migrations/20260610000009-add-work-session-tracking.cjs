const USERS_COLLECTION = 'users_monitoring';
const ACTIVITY_COLLECTION = 'activity_logs';
const STATUSES = ['online', 'idle', 'dnd', 'offline'];

const ACTIVITY_TYPES_V6 = [
  'checkin',
  'checkout',
  'break_start',
  'break_end',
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

const ACTIVITY_TYPES_V5 = ACTIVITY_TYPES_V6.filter(
  (type) => !['checkin', 'checkout', 'break_start', 'break_end'].includes(type),
);

function userValidator() {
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
        activeWorkSession: {
          bsonType: ['object', 'null'],
          properties: {
            startedAt: { bsonType: 'date' },
            startedStatus: { enum: [...STATUSES, null] },
            breakStartedAt: { bsonType: ['date', 'null'] },
            totalBreakMs: { bsonType: ['int', 'long', 'double'], minimum: 0 },
            breakCount: { bsonType: ['int', 'long', 'double'], minimum: 0 },
          },
        },
        lastCheckInAt: { bsonType: ['date', 'null'] },
        lastCheckOutAt: { bsonType: ['date', 'null'] },
        sessionCount: { bsonType: ['int', 'long', 'double'], minimum: 0 },
        totalSessionMs: { bsonType: ['int', 'long', 'double'], minimum: 0 },
        totalBreakMs: { bsonType: ['int', 'long', 'double'], minimum: 0 },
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
      },
    },
  };
}

function userValidatorV5() {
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
        snoozedUntil: { bsonType: ['date', 'null'] },
        snoozedAt: { bsonType: ['date', 'null'] },
        snoozeReason: { bsonType: ['string', 'null'], maxLength: 64 },
        lastSnoozeDurationMs: { bsonType: ['int', 'long', 'double', 'null'], minimum: 0 },
        snoozeCount: { bsonType: ['int', 'long', 'double'], minimum: 0 },
        createdAt: { bsonType: 'date' },
        updatedAt: { bsonType: 'date' },
      },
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
      validator: userValidator(),
      validationLevel: 'moderate',
      validationAction: 'warn',
    });

    await db.command({
      collMod: ACTIVITY_COLLECTION,
      validator: activityValidator(ACTIVITY_TYPES_V6),
      validationLevel: 'moderate',
      validationAction: 'warn',
    });

    await db.collection(USERS_COLLECTION).updateMany(
      { sessionCount: { $exists: false } },
      {
        $set: {
          activeWorkSession: null,
          lastCheckInAt: null,
          lastCheckOutAt: null,
          sessionCount: 0,
          totalSessionMs: 0,
          totalBreakMs: 0,
        },
      },
    );
  },

  async down(db) {
    await db.command({
      collMod: USERS_COLLECTION,
      validator: userValidatorV5(),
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
          activeWorkSession: '',
          lastCheckInAt: '',
          lastCheckOutAt: '',
          sessionCount: '',
          totalSessionMs: '',
          totalBreakMs: '',
        },
      },
    );
  },
};
