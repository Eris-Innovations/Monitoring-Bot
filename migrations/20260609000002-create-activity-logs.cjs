const COLLECTION = 'activity_logs';

const ACTIVITY_TYPES = [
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
];

module.exports = {
  async up(db) {
    const collections = await db.listCollections({ name: COLLECTION }).toArray();
    if (collections.length === 0) {
      await db.createCollection(COLLECTION, {
        validator: {
          $jsonSchema: {
            bsonType: 'object',
            required: ['discordUserId', 'guildId', 'activityType', 'timestamp'],
            properties: {
              discordUserId: { bsonType: 'string', minLength: 1 },
              guildId: { bsonType: 'string', minLength: 1 },
              activityType: { enum: ACTIVITY_TYPES },
              channelId: { bsonType: ['string', 'null'] },
              channelName: { bsonType: ['string', 'null'] },
              content: { bsonType: ['string', 'null'], maxLength: 4000 },
              metadata: { bsonType: ['object', 'null'] },
              timestamp: { bsonType: 'date' },
              createdAt: { bsonType: 'date' },
            },
          },
        },
        validationLevel: 'moderate',
        validationAction: 'warn',
      });
    }

    const coll = db.collection(COLLECTION);
    await coll.createIndex({ discordUserId: 1, timestamp: -1 }, { name: 'user_timestamp' });
    await coll.createIndex({ guildId: 1, timestamp: -1 }, { name: 'guild_timestamp' });
    await coll.createIndex({ activityType: 1, timestamp: -1 }, { name: 'type_timestamp' });
  },

  async down(db) {
    const collections = await db.listCollections({ name: COLLECTION }).toArray();
    if (collections.length > 0) {
      await db.collection(COLLECTION).drop();
    }
  },
};
