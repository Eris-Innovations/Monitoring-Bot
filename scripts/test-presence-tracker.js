import { connectDatabase, disconnectDatabase, mongoose } from '../src/database/index.js';
import { PresenceLog } from '../src/database/models/index.js';
import { PresenceTracker, buildTransition } from '../src/services/presenceTracker.js';
import { logger } from '../src/utils/logger.js';

const SEEDED_GUILD = '000000000000000001';
const MONITORED_USER = '100000000000000001'; // from scripts/seed.js (alice_test)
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
    user: {
      id: userId,
      username: `mock_${userId.slice(-4)}`,
      bot: isBot,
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

async function run() {
  await connectDatabase();
  const tracker = new PresenceTracker();

  await PresenceLog.deleteMany({
    discordUserId: { $in: [MONITORED_USER, UNMONITORED_USER, BOT_USER] },
  });

  logger.info('--- Pure diff (buildTransition) ---');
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

  logger.info('--- End-to-end: each of the 4 status transitions persists ---');
  const transitions = [
    { from: 'offline', to: 'online' },
    { from: 'online', to: 'idle' },
    { from: 'idle', to: 'dnd' },
    { from: 'dnd', to: 'offline' },
  ];
  for (const { from, to } of transitions) {
    const saved = await tracker.handle(
      { status: from, activities: [] },
      mockPresence({
        userId: MONITORED_USER,
        guildId: SEEDED_GUILD,
        status: to,
        clientStatus: to === 'offline' ? {} : { desktop: to },
      }),
    );
    check(`${from} -> ${to} persisted`, !!saved && saved.currentStatus === to, saved);
  }

  logger.info('--- Filter: identical status does NOT persist ---');
  const noopBefore = await PresenceLog.countDocuments({ discordUserId: MONITORED_USER });
  await tracker.handle(
    { status: 'online' },
    mockPresence({ userId: MONITORED_USER, guildId: SEEDED_GUILD, status: 'online' }),
  );
  const noopAfter = await PresenceLog.countDocuments({ discordUserId: MONITORED_USER });
  check('no-op transition writes 0 rows', noopBefore === noopAfter);

  logger.info('--- Filter: unmonitored user is skipped by default ---');
  const skipped = await tracker.handle(
    { status: 'offline' },
    mockPresence({ userId: UNMONITORED_USER, guildId: SEEDED_GUILD, status: 'online' }),
  );
  check('unmonitored user returns null', skipped === null);
  const unmonCount = await PresenceLog.countDocuments({ discordUserId: UNMONITORED_USER });
  check('unmonitored user writes 0 rows', unmonCount === 0);

  logger.info('--- Filter: bot user is skipped by default ---');
  const botSaved = await tracker.handle(
    { status: 'offline' },
    mockPresence({
      userId: BOT_USER,
      guildId: SEEDED_GUILD,
      status: 'online',
      isBot: true,
    }),
  );
  check('bot user returns null', botSaved === null);

  logger.info('--- Verify final row count for monitored user ---');
  const finalCount = await PresenceLog.countDocuments({ discordUserId: MONITORED_USER });
  check(`monitored user has 4 transition rows (got ${finalCount})`, finalCount === 4);

  await PresenceLog.deleteMany({
    discordUserId: { $in: [MONITORED_USER, UNMONITORED_USER, BOT_USER] },
  });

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
