import { connectDatabase, disconnectDatabase } from '../src/database/index.js';
import { UserMonitoring, ActivityLog } from '../src/database/models/index.js';
import { logger } from '../src/utils/logger.js';

const SEED_TAG = 'seed';

const SEED_GUILD_ID = '000000000000000001';

const SEED_USERS = [
  {
    discordUserId: '100000000000000001',
    guildId: SEED_GUILD_ID,
    username: 'alice_test',
    displayName: 'Alice (Test)',
    monitoringEnabled: true,
    monitoringLevel: 'medium',
    monitoringReason: 'Repeated low-severity rule violations.',
    alertChannelId: '200000000000000001',
    addedBy: '900000000000000000',
    notes: 'Seeded sample user.',
    tags: [SEED_TAG, 'rule-violation'],
  },
  {
    discordUserId: '100000000000000002',
    guildId: SEED_GUILD_ID,
    username: 'bob_test',
    displayName: 'Bob (Test)',
    monitoringEnabled: true,
    monitoringLevel: 'high',
    monitoringReason: 'Suspected raid coordination.',
    alertChannelId: '200000000000000001',
    addedBy: '900000000000000000',
    notes: 'Seeded sample user.',
    tags: [SEED_TAG, 'raid-watch'],
  },
  {
    discordUserId: '100000000000000003',
    guildId: SEED_GUILD_ID,
    username: 'carol_test',
    displayName: 'Carol (Test)',
    monitoringEnabled: false,
    monitoringLevel: 'low',
    monitoringReason: 'Previously flagged; monitoring paused.',
    alertChannelId: null,
    addedBy: '900000000000000000',
    notes: 'Seeded sample user.',
    tags: [SEED_TAG],
  },
];

function buildSeedActivity() {
  const now = Date.now();
  const rows = [];
  for (const user of SEED_USERS.slice(0, 2)) {
    rows.push({
      discordUserId: user.discordUserId,
      guildId: user.guildId,
      activityType: 'message_create',
      channelId: '300000000000000001',
      channelName: 'general',
      content: `Seed message from ${user.username}`,
      metadata: { seed: true },
      timestamp: new Date(now - 60_000),
    });
    rows.push({
      discordUserId: user.discordUserId,
      guildId: user.guildId,
      activityType: 'voice_join',
      channelId: '300000000000000002',
      channelName: 'Voice 1',
      content: '',
      metadata: { seed: true },
      timestamp: new Date(now - 30_000),
    });
  }
  return rows;
}

async function seed() {
  await connectDatabase();

  logger.info('Seeding users_monitoring...');
  let usersUpserted = 0;
  for (const user of SEED_USERS) {
    const res = await UserMonitoring.updateOne(
      { discordUserId: user.discordUserId, guildId: user.guildId },
      { $set: user },
      { upsert: true },
    );
    if (res.upsertedCount > 0 || res.modifiedCount > 0) usersUpserted += 1;
  }
  logger.info(`users_monitoring: upserted/updated ${usersUpserted} of ${SEED_USERS.length}.`);

  logger.info('Seeding activity_logs...');
  const activities = buildSeedActivity();
  await ActivityLog.deleteMany({ 'metadata.seed': true });
  const inserted = await ActivityLog.insertMany(activities);
  logger.info(`activity_logs: inserted ${inserted.length} rows.`);
}

async function main() {
  try {
    await seed();
    logger.info('Seed complete.');
  } catch (error) {
    logger.error('Seed failed', error);
    process.exitCode = 1;
  } finally {
    await disconnectDatabase();
  }
}

main();
