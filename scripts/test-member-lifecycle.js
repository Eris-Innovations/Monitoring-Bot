import { connectDatabase, disconnectDatabase, mongoose } from '../src/database/index.js';
import { ActivityLog, PresenceLog, UserMonitoring } from '../src/database/models/index.js';
import {
  MemberLifecycleTracker,
  buildJoinUpsert,
  buildLeaveUpdate,
  buildJoinActivityEntry,
  buildLeaveActivityEntry,
  extractMemberInfo,
} from '../src/services/memberLifecycleTracker.js';
import { logger } from '../src/utils/logger.js';

const GUILD = '111111111111111111';
const NEW_USER = '700000000000000001';
const BOT_USER = '700000000000000099';

function mockMember({ userId, username = 'newcomer', joinedAtOffsetMs = -1000, isBot = false }) {
  const joinedAt = new Date(Date.now() + joinedAtOffsetMs);
  const createdAt = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  return {
    id: userId,
    guild: { id: GUILD },
    joinedAt,
    joinedTimestamp: joinedAt.getTime(),
    displayName: `disp_${username}`,
    nickname: null,
    user: {
      id: userId,
      username,
      globalName: username,
      bot: isBot,
      createdAt,
      createdTimestamp: createdAt.getTime(),
    },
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

async function cleanup() {
  await UserMonitoring.deleteMany({
    discordUserId: { $in: [NEW_USER, BOT_USER] },
    guildId: GUILD,
  });
  await ActivityLog.deleteMany({
    discordUserId: { $in: [NEW_USER, BOT_USER] },
    guildId: GUILD,
  });
  await PresenceLog.deleteMany({
    discordUserId: { $in: [NEW_USER, BOT_USER] },
    guildId: GUILD,
  });
}

async function run() {
  await connectDatabase();
  await cleanup();

  logger.info('--- Pure helpers ---');
  const info = extractMemberInfo(mockMember({ userId: NEW_USER }));
  check(
    'extractMemberInfo returns userId+guildId',
    info?.discordUserId === NEW_USER && info?.guildId === GUILD,
  );
  check('extractMemberInfo parses joinedAt as Date', info?.joinedAt instanceof Date);
  check(
    'extractMemberInfo parses accountCreatedAt as Date',
    info?.accountCreatedAt instanceof Date,
  );

  const upsert = buildJoinUpsert(info, {
    now: new Date(),
    options: { enableMonitoringOnRegistration: false },
  });
  check(
    'buildJoinUpsert: filter contains user+guild',
    upsert.filter.discordUserId === NEW_USER && upsert.filter.guildId === GUILD,
  );
  check('buildJoinUpsert: $set.isInGuild=true', upsert.update.$set.isInGuild === true);
  check('buildJoinUpsert: $set.leftAt=null (clears on rejoin)', upsert.update.$set.leftAt === null);
  check(
    'buildJoinUpsert: $setOnInsert.autoRegistered=true',
    upsert.update.$setOnInsert.autoRegistered === true,
  );
  check(
    'buildJoinUpsert: $setOnInsert.monitoringEnabled=false (opt-in)',
    upsert.update.$setOnInsert.monitoringEnabled === false,
  );
  check('buildJoinUpsert: $inc.joinCount=1', upsert.update.$inc.joinCount === 1);
  check('buildJoinUpsert: upsert option set', upsert.options.upsert === true);

  const monitorUpsert = buildJoinUpsert(info, {
    now: new Date(),
    options: { enableMonitoringOnRegistration: true },
  });
  check(
    'AUTO_MONITOR_NEW_MEMBERS=true honored',
    monitorUpsert.update.$setOnInsert.monitoringEnabled === true,
  );

  const leave = buildLeaveUpdate(info);
  check('buildLeaveUpdate: $set.isInGuild=false', leave.update.$set.isInGuild === false);
  check('buildLeaveUpdate: $set.leftAt is Date', leave.update.$set.leftAt instanceof Date);
  check(
    'buildLeaveUpdate: $set.currentStatus=offline',
    leave.update.$set.currentStatus === 'offline',
  );
  check('buildLeaveUpdate: $inc.leaveCount=1', leave.update.$inc.leaveCount === 1);

  const joinEntry = buildJoinActivityEntry(info, { now: new Date() });
  check(
    'buildJoinActivityEntry: member_join + metadata.accountAgeMs >= 0',
    joinEntry.activityType === 'member_join' &&
      typeof joinEntry.metadata.accountAgeMs === 'number' &&
      joinEntry.metadata.accountAgeMs >= 0,
  );
  const leaveEntry = buildLeaveActivityEntry(info);
  check('buildLeaveActivityEntry: member_leave', leaveEntry.activityType === 'member_leave');

  logger.info('--- handleJoin: brand-new user is auto-registered ---');
  const tracker = new MemberLifecycleTracker({
    options: {
      enabled: true,
      autoRegisterOnJoin: true,
      enableMonitoringOnRegistration: false,
      includeBots: false,
      hardDeleteOnLeave: false,
    },
  });

  const join1 = await tracker.handleJoin(mockMember({ userId: NEW_USER }));
  check('handleJoin returns autoRegistered=true', join1?.autoRegistered === true);
  check('handleJoin reports upserted=true on first join', join1?.upserted === true);

  const afterJoin = await UserMonitoring.findOne({
    discordUserId: NEW_USER,
    guildId: GUILD,
  }).lean();
  check('users_monitoring row created', !!afterJoin);
  check('isInGuild=true', afterJoin?.isInGuild === true);
  check('autoRegistered=true', afterJoin?.autoRegistered === true);
  check('monitoringEnabled defaults to false', afterJoin?.monitoringEnabled === false);
  check('firstSeenAt set', afterJoin?.firstSeenAt instanceof Date);
  check('joinedAt set', afterJoin?.joinedAt instanceof Date);
  check('leftAt is null', afterJoin?.leftAt === null);
  check('joinCount=1', afterJoin?.joinCount === 1);
  check('tags contains auto-registered', afterJoin?.tags?.includes('auto-registered'));

  const joinActivityCount = await ActivityLog.countDocuments({
    discordUserId: NEW_USER,
    activityType: 'member_join',
  });
  check(`activity_logs: 1 member_join row (got ${joinActivityCount})`, joinActivityCount === 1);

  logger.info('--- handleLeave: soft-remove preserves record + history ---');
  await tracker.handleLeave(mockMember({ userId: NEW_USER }));
  const afterLeave = await UserMonitoring.findOne({
    discordUserId: NEW_USER,
    guildId: GUILD,
  }).lean();
  check('record still exists after leave (soft-remove)', !!afterLeave);
  check('isInGuild=false after leave', afterLeave?.isInGuild === false);
  check('leftAt is Date', afterLeave?.leftAt instanceof Date);
  check('currentStatus=offline after leave', afterLeave?.currentStatus === 'offline');
  check('leaveCount=1', afterLeave?.leaveCount === 1);
  check('firstSeenAt preserved', afterLeave?.firstSeenAt instanceof Date);

  const leaveActivityCount = await ActivityLog.countDocuments({
    discordUserId: NEW_USER,
    activityType: 'member_leave',
  });
  check(`activity_logs: 1 member_leave row (got ${leaveActivityCount})`, leaveActivityCount === 1);

  logger.info(
    '--- handleJoin again: rejoin updates joinedAt, clears leftAt, preserves firstSeenAt ---',
  );
  const firstSeen = afterJoin.firstSeenAt;
  await new Promise((r) => setTimeout(r, 50));
  await tracker.handleJoin(mockMember({ userId: NEW_USER, joinedAtOffsetMs: 0 }));
  const afterRejoin = await UserMonitoring.findOne({
    discordUserId: NEW_USER,
    guildId: GUILD,
  }).lean();
  check('rejoin: isInGuild=true', afterRejoin?.isInGuild === true);
  check('rejoin: leftAt cleared to null', afterRejoin?.leftAt === null);
  check('rejoin: joinCount=2', afterRejoin?.joinCount === 2);
  check(
    'rejoin: firstSeenAt unchanged',
    afterRejoin?.firstSeenAt?.getTime() === firstSeen.getTime(),
  );
  check(
    'rejoin: joinedAt updated to newer timestamp',
    afterRejoin?.joinedAt instanceof Date &&
      afterRejoin.joinedAt.getTime() >= afterJoin.joinedAt.getTime(),
  );

  logger.info('--- Bot user is skipped when includeBots=false ---');
  const botResult = await tracker.handleJoin(
    mockMember({ userId: BOT_USER, username: 'somebot', isBot: true }),
  );
  check('bot handleJoin returns null', botResult === null);
  const botRecord = await UserMonitoring.findOne({
    discordUserId: BOT_USER,
    guildId: GUILD,
  }).lean();
  check('bot user has no row created', botRecord === null);

  logger.info('--- autoRegisterOnJoin=false: writes activity_log but not users_monitoring ---');
  const noRegisterUser = '700000000000000002';
  const noRegTracker = new MemberLifecycleTracker({
    options: {
      enabled: true,
      autoRegisterOnJoin: false,
      enableMonitoringOnRegistration: false,
      includeBots: false,
      hardDeleteOnLeave: false,
    },
  });
  await noRegTracker.handleJoin(mockMember({ userId: noRegisterUser, username: 'noreg' }));
  const noRegRecord = await UserMonitoring.findOne({
    discordUserId: noRegisterUser,
    guildId: GUILD,
  }).lean();
  check('no users_monitoring row when autoRegisterOnJoin=false', noRegRecord === null);
  const noRegActivity = await ActivityLog.countDocuments({
    discordUserId: noRegisterUser,
    activityType: 'member_join',
  });
  check(`activity_log still written (got ${noRegActivity})`, noRegActivity === 1);
  await UserMonitoring.deleteMany({ discordUserId: noRegisterUser });
  await ActivityLog.deleteMany({ discordUserId: noRegisterUser });

  logger.info('--- hardDeleteOnLeave=true: purges record + logs ---');
  const hardTracker = new MemberLifecycleTracker({
    options: {
      enabled: true,
      autoRegisterOnJoin: true,
      enableMonitoringOnRegistration: false,
      includeBots: false,
      hardDeleteOnLeave: true,
    },
  });
  const hardUser = '700000000000000003';
  await hardTracker.handleJoin(mockMember({ userId: hardUser, username: 'hard' }));
  // Seed a fake activity_log row that will get purged
  await ActivityLog.create({
    discordUserId: hardUser,
    guildId: GUILD,
    activityType: 'message_create',
    content: 'soon to be deleted',
    timestamp: new Date(),
  });
  const hardResult = await hardTracker.handleLeave(
    mockMember({ userId: hardUser, username: 'hard' }),
  );
  check('hard-delete returns hardDeleted=true', hardResult?.hardDeleted === true);
  check('hard-delete removed monitoring record (1)', hardResult?.deletedMonitoring === 1);
  const hardRecord = await UserMonitoring.findOne({ discordUserId: hardUser, guildId: GUILD });
  check('users_monitoring row removed', hardRecord === null);
  const remainingActivity = await ActivityLog.countDocuments({
    discordUserId: hardUser,
    activityType: { $ne: 'member_leave' },
  });
  check('non-leave activity_logs purged', remainingActivity === 0);
  await ActivityLog.deleteMany({ discordUserId: hardUser });

  await cleanup();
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
