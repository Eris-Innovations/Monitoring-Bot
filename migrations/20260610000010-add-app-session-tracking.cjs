const APP_SESSIONS_COLLECTION = 'app_sessions';
const APP_RECORDS_COLLECTION = 'app_activity_records';

const RICH_ACTIVITY_TYPES = ['playing', 'streaming', 'listening', 'watching', 'competing'];
const STARTED_BY_SOURCES = ['presence_update', 'backfill', 'inferred_open'];
const ENDED_REASONS = ['closed', 'inferred_close', 'guild_left'];

function appSessionValidator() {
  return {
    $jsonSchema: {
      bsonType: 'object',
      required: [
        'discordUserId',
        'guildId',
        'applicationKey',
        'applicationName',
        'activityType',
        'startedAt',
        'firstSeenAt',
        'lastSeenAt',
      ],
      properties: {
        discordUserId: { bsonType: 'string', minLength: 1 },
        guildId: { bsonType: 'string', minLength: 1 },
        applicationKey: { bsonType: 'string', minLength: 1 },
        applicationId: { bsonType: ['string', 'null'] },
        applicationName: { bsonType: 'string', maxLength: 256 },
        activityType: { enum: RICH_ACTIVITY_TYPES },
        startedAt: { bsonType: 'date' },
        endedAt: { bsonType: ['date', 'null'] },
        durationMs: { bsonType: ['int', 'long', 'double', 'null'], minimum: 0 },
        firstSeenAt: { bsonType: 'date' },
        lastSeenAt: { bsonType: 'date' },
        details: { bsonType: ['string', 'null'], maxLength: 512 },
        state: { bsonType: ['string', 'null'], maxLength: 512 },
        url: { bsonType: ['string', 'null'], maxLength: 1024 },
        startedBySource: { enum: STARTED_BY_SOURCES },
        endedReason: { enum: [...ENDED_REASONS, null] },
        createdAt: { bsonType: 'date' },
        updatedAt: { bsonType: 'date' },
      },
    },
  };
}

function appActivityRecordValidator() {
  return {
    $jsonSchema: {
      bsonType: 'object',
      required: ['discordUserId', 'guildId', 'applicationKey', 'applicationName', 'activityType'],
      properties: {
        discordUserId: { bsonType: 'string', minLength: 1 },
        guildId: { bsonType: 'string', minLength: 1 },
        applicationKey: { bsonType: 'string', minLength: 1 },
        applicationId: { bsonType: ['string', 'null'] },
        applicationName: { bsonType: 'string', maxLength: 256 },
        activityType: { enum: RICH_ACTIVITY_TYPES },
        sessionCount: { bsonType: ['int', 'long', 'double'], minimum: 0 },
        totalDurationMs: { bsonType: ['int', 'long', 'double'], minimum: 0 },
        longestSessionMs: { bsonType: ['int', 'long', 'double'], minimum: 0 },
        firstSeenAt: { bsonType: ['date', 'null'] },
        lastSessionStartedAt: { bsonType: ['date', 'null'] },
        lastSessionEndedAt: { bsonType: ['date', 'null'] },
        isCurrentlyActive: { bsonType: 'bool' },
        createdAt: { bsonType: 'date' },
        updatedAt: { bsonType: 'date' },
      },
    },
  };
}

async function collectionExists(db, name) {
  const list = await db.listCollections({ name }).toArray();
  return list.length > 0;
}

module.exports = {
  async up(db) {
    // app_sessions
    if (!(await collectionExists(db, APP_SESSIONS_COLLECTION))) {
      await db.createCollection(APP_SESSIONS_COLLECTION, {
        validator: appSessionValidator(),
        validationLevel: 'moderate',
        validationAction: 'warn',
      });
    } else {
      await db.command({
        collMod: APP_SESSIONS_COLLECTION,
        validator: appSessionValidator(),
        validationLevel: 'moderate',
        validationAction: 'warn',
      });
    }

    await db
      .collection(APP_SESSIONS_COLLECTION)
      .createIndex(
        { discordUserId: 1, applicationKey: 1, endedAt: 1, startedAt: -1 },
        { name: 'user_app_open_session' },
      );
    await db
      .collection(APP_SESSIONS_COLLECTION)
      .createIndex(
        { guildId: 1, applicationName: 1, startedAt: -1 },
        { name: 'guild_appname_startedAt' },
      );
    await db
      .collection(APP_SESSIONS_COLLECTION)
      .createIndex({ guildId: 1, startedAt: -1 }, { name: 'guild_startedAt' });

    // app_activity_records
    if (!(await collectionExists(db, APP_RECORDS_COLLECTION))) {
      await db.createCollection(APP_RECORDS_COLLECTION, {
        validator: appActivityRecordValidator(),
        validationLevel: 'moderate',
        validationAction: 'warn',
      });
    } else {
      await db.command({
        collMod: APP_RECORDS_COLLECTION,
        validator: appActivityRecordValidator(),
        validationLevel: 'moderate',
        validationAction: 'warn',
      });
    }

    await db
      .collection(APP_RECORDS_COLLECTION)
      .createIndex(
        { discordUserId: 1, guildId: 1, applicationKey: 1 },
        { unique: true, name: 'user_guild_appkey_unique' },
      );
    await db
      .collection(APP_RECORDS_COLLECTION)
      .createIndex({ guildId: 1, totalDurationMs: -1 }, { name: 'guild_totalDurationMs' });
    await db
      .collection(APP_RECORDS_COLLECTION)
      .createIndex(
        { guildId: 1, applicationKey: 1, totalDurationMs: -1 },
        { name: 'guild_appkey_totalDurationMs' },
      );
    await db
      .collection(APP_RECORDS_COLLECTION)
      .createIndex({ guildId: 1, isCurrentlyActive: 1 }, { name: 'guild_isCurrentlyActive' });
  },

  async down(db) {
    // Drop collections wholesale — they hold pure aggregate/log data with
    // no foreign-key relationships, so a down-migration just removes the
    // collections and their data.
    if (await collectionExists(db, APP_SESSIONS_COLLECTION)) {
      await db.collection(APP_SESSIONS_COLLECTION).drop();
    }
    if (await collectionExists(db, APP_RECORDS_COLLECTION)) {
      await db.collection(APP_RECORDS_COLLECTION).drop();
    }
  },
};
