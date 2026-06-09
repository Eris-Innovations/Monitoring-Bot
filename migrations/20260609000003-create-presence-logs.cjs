const COLLECTION = 'presence_logs';
const STATUSES = ['online', 'idle', 'dnd', 'offline'];

module.exports = {
  async up(db) {
    const collections = await db.listCollections({ name: COLLECTION }).toArray();
    if (collections.length === 0) {
      await db.createCollection(COLLECTION, {
        validator: {
          $jsonSchema: {
            bsonType: 'object',
            required: ['discordUserId', 'guildId', 'currentStatus', 'timestamp'],
            properties: {
              discordUserId: { bsonType: 'string', minLength: 1 },
              guildId: { bsonType: 'string', minLength: 1 },
              username: { bsonType: ['string', 'null'] },
              isBot: { bsonType: 'bool' },
              previousStatus: { enum: [...STATUSES, null] },
              currentStatus: { enum: STATUSES },
              previousActivities: { bsonType: 'array' },
              currentActivities: { bsonType: 'array' },
              clientStatus: { bsonType: ['object', 'null'] },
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
    await coll.createIndex({ currentStatus: 1, timestamp: -1 }, { name: 'status_timestamp' });
    await coll.createIndex(
      { discordUserId: 1, guildId: 1, timestamp: -1 },
      { name: 'user_guild_timestamp' },
    );
  },

  async down(db) {
    const collections = await db.listCollections({ name: COLLECTION }).toArray();
    if (collections.length > 0) {
      await db.collection(COLLECTION).drop();
    }
  },
};
