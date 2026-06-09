const USERS_COLLECTION = 'users_monitoring';
const ACTIVITY_COLLECTION = 'activity_logs';
const STATUSES = ['online', 'idle', 'dnd', 'offline'];

const ACTIVITY_TYPES_V2 = [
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
];

const ACTIVITY_TYPES_V1 = ACTIVITY_TYPES_V2.filter((t) => t !== 'presence_update');

const USERS_VALIDATOR_V2 = {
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
      createdAt: { bsonType: 'date' },
      updatedAt: { bsonType: 'date' },
    },
  },
};

const USERS_VALIDATOR_V1 = {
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
      createdAt: { bsonType: 'date' },
      updatedAt: { bsonType: 'date' },
    },
  },
};

const activityValidator = (types) => ({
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
});

module.exports = {
  async up(db) {
    await db.command({
      collMod: USERS_COLLECTION,
      validator: USERS_VALIDATOR_V2,
      validationLevel: 'moderate',
      validationAction: 'warn',
    });

    await db.command({
      collMod: ACTIVITY_COLLECTION,
      validator: activityValidator(ACTIVITY_TYPES_V2),
      validationLevel: 'moderate',
      validationAction: 'warn',
    });

    const users = db.collection(USERS_COLLECTION);
    await users.createIndex({ guildId: 1, currentStatus: 1 }, { name: 'guild_current_status' });
    await users.createIndex({ guildId: 1, lastSeenAt: -1 }, { name: 'guild_last_seen' });
  },

  async down(db) {
    await db.command({
      collMod: USERS_COLLECTION,
      validator: USERS_VALIDATOR_V1,
      validationLevel: 'moderate',
      validationAction: 'warn',
    });

    await db.command({
      collMod: ACTIVITY_COLLECTION,
      validator: activityValidator(ACTIVITY_TYPES_V1),
      validationLevel: 'moderate',
      validationAction: 'warn',
    });

    const users = db.collection(USERS_COLLECTION);
    await users.dropIndex('guild_current_status').catch(() => {});
    await users.dropIndex('guild_last_seen').catch(() => {});
  },
};
