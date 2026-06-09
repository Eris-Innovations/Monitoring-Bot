const USERS_COLLECTION = 'users_monitoring';
const STATUSES = ['online', 'idle', 'dnd', 'offline'];

const USERS_VALIDATOR_V3 = {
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
      // Member lifecycle (DAM-6)
      isInGuild: { bsonType: 'bool' },
      firstSeenAt: { bsonType: ['date', 'null'] },
      joinedAt: { bsonType: ['date', 'null'] },
      leftAt: { bsonType: ['date', 'null'] },
      joinCount: { bsonType: ['int', 'long', 'double'], minimum: 0 },
      leaveCount: { bsonType: ['int', 'long', 'double'], minimum: 0 },
      isBot: { bsonType: 'bool' },
      autoRegistered: { bsonType: 'bool' },
      createdAt: { bsonType: 'date' },
      updatedAt: { bsonType: 'date' },
    },
  },
};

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

module.exports = {
  async up(db) {
    await db.command({
      collMod: USERS_COLLECTION,
      validator: USERS_VALIDATOR_V3,
      validationLevel: 'moderate',
      validationAction: 'warn',
    });

    const users = db.collection(USERS_COLLECTION);
    await users.createIndex({ guildId: 1, isInGuild: 1 }, { name: 'guild_in_guild' });
    await users.createIndex({ guildId: 1, joinedAt: -1 }, { name: 'guild_joined_at' });

    // Backfill: existing records pre-date the lifecycle fields. Initialize sensible defaults.
    await users.updateMany(
      { isInGuild: { $exists: false } },
      {
        $set: {
          isInGuild: false,
          firstSeenAt: null,
          joinedAt: null,
          leftAt: null,
          joinCount: 0,
          leaveCount: 0,
          isBot: false,
          autoRegistered: false,
        },
      },
    );
  },

  async down(db) {
    await db.command({
      collMod: USERS_COLLECTION,
      validator: USERS_VALIDATOR_V2,
      validationLevel: 'moderate',
      validationAction: 'warn',
    });

    const users = db.collection(USERS_COLLECTION);
    await users.dropIndex('guild_in_guild').catch(() => {});
    await users.dropIndex('guild_joined_at').catch(() => {});
    await users.updateMany(
      {},
      {
        $unset: {
          isInGuild: '',
          firstSeenAt: '',
          joinedAt: '',
          leftAt: '',
          joinCount: '',
          leaveCount: '',
          isBot: '',
          autoRegistered: '',
        },
      },
    );
  },
};
