import { connectDatabase, disconnectDatabase, mongoose } from '../src/database/index.js';
import { ActivityLog, PresenceLog, UserMonitoring } from '../src/database/models/index.js';
import {
  PresenceTracker,
  buildActivityLogEntry,
  buildMonitoringUpdate,
  buildTransition,
} from '../src/services/presenceTracker.js';
import { logger } from '../src/utils/logger.js';

const SEEDED_GUILD = '000000000000000001';
const MONITORED_USER = '100000000000000001'; // alice_test from scripts/seed.js
const UNMONITORED_USER = '999999999999999999';
const BOT_USER = '888888888888888888';

function mockPresence({
  userId,
  guildId,
  status,
  activities = [],
  clientStatus = {},
  isBot = false,
}) {
  return {
    userId,
    guild: { id: guildId },
    status,
    activities,
    clientStatus,
    user: { id: userId, username: `mock_${userId.slice(-4)}`, bot: isBot },
  };
}

let passed = 0;
let failed = 0;
function check(label, ok, details) {
  if (ok) {
    passed += 1;
    logger.info(`  PASS  ${label}`);
  } else {
    failed += 1;
    logger.error(`  FAIL  ${label}`, details);
  }
}

async function resetMonitoredUser() {
  await UserMonitoring.updateOne(
    { discordUserId: MONITORED_USER, guildId: SEEDED_GUILD },
    {
      $set: {
        currentStatus: null,
        previousStatus: null,
        lastSeenAt: null,
        lastOnlineAt: null,
        lastOfflineAt: null,
        lastStatusChangeAt: null,
        statusCounts: { online: 0, idle: 0, dnd: 0, offline: 0 },
        totalTransitions: 0,
      },
    },
  );
  await PresenceLog.deleteMany({
    discordUserId: { $in: [MONITORED_USER, UNMONITORED_USER, BOT_USER] },
  });
  await ActivityLog.deleteMany({
    discordUserId: { $in: [MONITORED_USER, UNMONITORED_USER, BOT_USER] },
    activityType: 'presence_update',
  });
}

async function run() {
  await connectDatabase();
  const tracker = new PresenceTracker();
  await resetMonitoredUser();

  logger.info('--- Pure helpers ---');
  check(
    'identical status returns null',
    buildTransition({
      oldPresence: { status: 'online' },
      newPresence: mockPresence({ userId: 'x', guildId: 'y', status: 'online' }),
    }) === null,
  );
  check(
    'missing userId returns null',
    buildTransition({
      oldPresence: { status: 'online' },
      newPresence: { guild: { id: 'g' }, status: 'idle' },
    }) === null,
  );
  const fresh = buildTransition({
    oldPresence: null,
    newPresence: mockPresence({ userId: 'u', guildId: 'g', status: 'online' }),
  });
  check(
    'null oldPresence -> previousStatus=null, current set',
    fresh?.previousStatus === null && fresh?.currentStatus === 'online',
  );

  const sampleTransition = {
    discordUserId: 'u',
    guildId: 'g',
    currentStatus: 'online',
    previousStatus: 'offline',
    previousActivities: [],
    currentActivities: [],
    clientStatus: { desktop: 'online' },
    isBot: false,
    timestamp: new Date(),
    username: 'someone',
  };
  const update = buildMonitoringUpdate(sampleTransition);
  check(
    'buildMonitoringUpdate sets lastOnlineAt for online transition',
    update.$set.lastOnlineAt instanceof Date,
  );
  check(
    'buildMonitoringUpdate does NOT set lastOfflineAt for online',
    update.$set.lastOfflineAt === undefined,
  );
  check(
    'buildMonitoringUpdate increments statusCounts.online',
    update.$inc['statusCounts.online'] === 1 && update.$inc.totalTransitions === 1,
  );
  const offlineUpdate = buildMonitoringUpdate({ ...sampleTransition, currentStatus: 'offline' });
  check(
    'buildMonitoringUpdate sets lastOfflineAt for offline transition',
    offlineUpdate.$set.lastOfflineAt instanceof Date &&
      offlineUpdate.$set.lastOnlineAt === undefined,
  );

  const activityEntry = buildActivityLogEntry(sampleTransition);
  check(
    'buildActivityLogEntry produces presence_update row with metadata',
    activityEntry.activityType === 'presence_update' &&
      activityEntry.metadata.currentStatus === 'online' &&
      activityEntry.content.includes('offline -> online'),
  );

  logger.info('--- End-to-end: each of the 4 status transitions writes to all 3 collections ---');
  const transitions = [
    { from: 'offline', to: 'online' },
    { from: 'online', to: 'idle' },
    { from: 'idle', to: 'dnd' },
    { from: 'dnd', to: 'offline' },
  ];
  for (const { from, to } of transitions) {
    const result = await tracker.handle(
      { status: from, activities: [] },
      mockPresence({
        userId: MONITORED_USER,
        guildId: SEEDED_GUILD,
        status: to,
        clientStatus: to === 'offline' ? {} : { desktop: to },
      }),
    );
    check(
      `${from} -> ${to}: presence_log written`,
      !!result?.presenceLog && result.presenceLog.currentStatus === to,
    );
    check(`${from} -> ${to}: monitoring record updated`, result?.monitoringUpdated === true);
    check(
      `${from} -> ${to}: activity_log written`,
      !!result?.activityLog && result.activityLog.activityType === 'presence_update',
    );
  }

  logger.info('--- Monitoring record reflects engine state ---');
  const record = await UserMonitoring.findOne({
    discordUserId: MONITORED_USER,
    guildId: SEEDED_GUILD,
  }).lean();
  check('currentStatus = offline (last seen)', record?.currentStatus === 'offline');
  check('previousStatus = dnd', record?.previousStatus === 'dnd');
  check('lastSeenAt is set', record?.lastSeenAt instanceof Date);
  check('lastStatusChangeAt is set', record?.lastStatusChangeAt instanceof Date);
  check('lastOnlineAt is set (saw online during run)', record?.lastOnlineAt instanceof Date);
  check('lastOfflineAt is set (saw offline during run)', record?.lastOfflineAt instanceof Date);
  check('totalTransitions === 4', record?.totalTransitions === 4);
  check(
    'statusCounts incremented once per status',
    record?.statusCounts?.online === 1 &&
      record?.statusCounts?.idle === 1 &&
      record?.statusCounts?.dnd === 1 &&
      record?.statusCounts?.offline === 1,
  );
  check(
    'lastOnlineAt is at or before lastOfflineAt (offline came last)',
    record?.lastOnlineAt instanceof Date &&
      record?.lastOfflineAt instanceof Date &&
      record.lastOnlineAt.getTime() <= record.lastOfflineAt.getTime(),
  );

  logger.info('--- activity_logs has 4 presence_update entries for this user ---');
  const activityCount = await ActivityLog.countDocuments({
    discordUserId: MONITORED_USER,
    activityType: 'presence_update',
  });
  check(`activity_logs presence_update count === 4 (got ${activityCount})`, activityCount === 4);

  logger.info('--- Filter behaviour preserved ---');
  const skipped = await tracker.handle(
    { status: 'offline' },
    mockPresence({ userId: UNMONITORED_USER, guildId: SEEDED_GUILD, status: 'online' }),
  );
  check('unmonitored user returns null', skipped === null);
  const botResult = await tracker.handle(
    { status: 'offline' },
    mockPresence({
      userId: BOT_USER,
      guildId: SEEDED_GUILD,
      status: 'online',
      isBot: true,
    }),
  );
  check('bot user returns null', botResult === null);

  await resetMonitoredUser();
  logger.info(`\nResults: ${passed} passed, ${failed} failed.`);
}

run()
  .catch((error) => {
    logger.error('Test crashed', error);
    failed += 1;
  })
  .finally(async () => {
    await disconnectDatabase();
    await mongoose.connection.close().catch(() => {});
    process.exit(failed === 0 ? 0 : 1);
  });
