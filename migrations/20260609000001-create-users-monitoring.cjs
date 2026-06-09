const COLLECTION = 'users_monitoring';

module.exports = {
  async up(db) {
    const collections = await db.listCollections({ name: COLLECTION }).toArray();
    if (collections.length === 0) {
      await db.createCollection(COLLECTION, {
        validator: {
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
        },
        validationLevel: 'moderate',
        validationAction: 'warn',
      });
    }

    await db
      .collection(COLLECTION)
      .createIndex({ discordUserId: 1, guildId: 1 }, { unique: true, name: 'uniq_user_guild' });
    await db
      .collection(COLLECTION)
      .createIndex({ guildId: 1, monitoringEnabled: 1 }, { name: 'guild_monitoring_enabled' });
    await db.collection(COLLECTION).createIndex({ tags: 1 }, { name: 'tags' });
  },

  async down(db) {
    const collections = await db.listCollections({ name: COLLECTION }).toArray();
    if (collections.length > 0) {
      await db.collection(COLLECTION).drop();
    }
  },
};
