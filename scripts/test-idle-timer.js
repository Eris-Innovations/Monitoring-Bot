import { connectDatabase, disconnectDatabase, mongoose } from '../src/database/index.js';
import { ActivityLog, UserMonitoring } from '../src/database/models/index.js';
import { IdleTimerManager, clampTimeout, keyFor } from '../src/services/idleTimerManager.js';
import { PresenceTracker } from '../src/services/presenceTracker.js';
import { logger } from '../src/utils/logger.js';

const GUILD = '222222222222222222';
const USER_A = '800000000000000001';
const USER_B = '800000000000000002';
const FAST_USER = '800000000000000003'; // gets a custom 80ms idleTimeoutMs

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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fakeClock() {
  let nextId = 1;
  const scheduled = new Map();
  return {
    setTimeout: (fn, ms) => {
      const id = nextId++;
      scheduled.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (id) => scheduled.delete(id),
    fire: async (id) => {
      const entry = scheduled.get(id);
      if (!entry) throw new Error(`no timer with id ${id}`);
      scheduled.delete(id);
      await entry.fn();
    },
    pending: () => scheduled.size,
    msForId: (id) => scheduled.get(id)?.ms,
  };
}

function presenceFor({ userId, guildId, status }) {
  return {
    userId,
    guild: { id: guildId },
    status,
    activities: [],
    clientStatus: status === 'offline' ? {} : { desktop: status },
    user: { id: userId, username: `u_${userId.slice(-4)}`, bot: false },
  };
}

async function unitTests() {
  logger.info('--- IdleTimerManager unit tests (no DB, fake clock) ---');
  check('keyFor formats guild:user', keyFor('u', 'g') === 'g:u');
  check(
    'clampTimeout returns fallback for non-finite',
    clampTimeout(NaN, { min: 100, max: 1000, fallback: 500 }) === 500,
  );
  check(
    'clampTimeout clamps to min',
    clampTimeout(50, { min: 100, max: 1000, fallback: 500 }) === 100,
  );
  check(
    'clampTimeout clamps to max',
    clampTimeout(5000, { min: 100, max: 1000, fallback: 500 }) === 1000,
  );
  check(
    'clampTimeout passes through valid value',
    clampTimeout(300, { min: 100, max: 1000, fallback: 500 }) === 300,
  );

  const fired = [];
  const clock = fakeClock();
  const mgr = new IdleTimerManager({
    options: { enabled: true, defaultTimeoutMs: 500, minTimeoutMs: 100, maxTimeoutMs: 5000 },
    onTimeout: (payload) => fired.push(payload),
    setTimeoutFn: clock.setTimeout,
    clearTimeoutFn: clock.clearTimeout,
  });

  const t1 = mgr.start({ discordUserId: USER_A, guildId: GUILD });
  check('start with no timeoutMs uses default (500ms)', t1?.timeoutMs === 500);
  check('has() reports the timer', mgr.has(USER_A, GUILD));
  check('size() == 1 after start', mgr.size() === 1);

  const tB = mgr.start({ discordUserId: USER_B, guildId: GUILD, timeoutMs: 300 });
  check('per-user timer: both timers tracked', mgr.size() === 2 && tB.timeoutMs === 300);

  const replaced = mgr.start({ discordUserId: USER_A, guildId: GUILD, timeoutMs: 200 });
  check('starting same user replaces previous timer (no duplicate)', mgr.size() === 2);
  check('replaced timer has new timeoutMs', replaced.timeoutMs === 200);

  const cancelled = mgr.cancel({ discordUserId: USER_A, guildId: GUILD });
  check('cancel returns true when timer existed', cancelled === true);
  check('size() decreases after cancel', mgr.size() === 1);
  check(
    'cancel returns false when no timer exists',
    mgr.cancel({ discordUserId: USER_A, guildId: GUILD }) === false,
  );

  // Fire user B's timer
  const idsLeft = [...Array(10).keys()]
    .map((i) => i + 1)
    .filter((id) => clock.msForId(id) !== undefined);
  check('exactly one pending in fake clock', clock.pending() === 1);
  await clock.fire(idsLeft[0]);
  check('onTimeout fired once', fired.length === 1);
  check(
    'onTimeout payload has expected fields',
    fired[0].discordUserId === USER_B &&
      fired[0].guildId === GUILD &&
      fired[0].timeoutMs === 300 &&
      fired[0].firedAt instanceof Date &&
      fired[0].idleSince instanceof Date,
  );
  check('after fire, manager has no entry for that user', !mgr.has(USER_B, GUILD));

  // Clamp test through manager — use the entry's recorded timeoutMs
  const clampedHigh = mgr.start({
    discordUserId: USER_A,
    guildId: GUILD,
    timeoutMs: 9_999_999,
  });
  check('manager clamps to maxTimeoutMs (5000)', clampedHigh.timeoutMs === 5000);
  const clampedLow = mgr.start({
    discordUserId: USER_A,
    guildId: GUILD,
    timeoutMs: 5,
  });
  check('manager clamps to minTimeoutMs (100)', clampedLow.timeoutMs === 100);

  // Dispose clears
  mgr.start({ discordUserId: USER_B, guildId: GUILD });
  const before = mgr.size();
  const cleared = mgr.dispose();
  check(`dispose() clears all timers (${before} -> 0)`, cleared === before && mgr.size() === 0);

  // Disabled manager is a no-op
  const off = new IdleTimerManager({
    options: { enabled: false, defaultTimeoutMs: 500, minTimeoutMs: 100, maxTimeoutMs: 5000 },
    setTimeoutFn: clock.setTimeout,
    clearTimeoutFn: clock.clearTimeout,
  });
  check(
    'disabled manager: start returns null',
    off.start({ discordUserId: 'x', guildId: 'g' }) === null,
  );
  check('disabled manager: size stays 0', off.size() === 0);
}

async function integrationTests() {
  logger.info('--- PresenceTracker integration (real DB, real timers, short timeouts) ---');

  // Set up: one user with default timeout, one with a custom (fast) override
  await UserMonitoring.deleteMany({ discordUserId: { $in: [USER_A, USER_B, FAST_USER] } });
  await ActivityLog.deleteMany({
    discordUserId: { $in: [USER_A, USER_B, FAST_USER] },
    activityType: 'idle_timeout',
  });

  await UserMonitoring.insertMany([
    {
      discordUserId: USER_A,
      guildId: GUILD,
      monitoringEnabled: true,
      monitoringLevel: 'medium',
      tags: ['test'],
    },
    {
      discordUserId: USER_B,
      guildId: GUILD,
      monitoringEnabled: true,
      monitoringLevel: 'medium',
      tags: ['test'],
    },
    {
      discordUserId: FAST_USER,
      guildId: GUILD,
      monitoringEnabled: true,
      monitoringLevel: 'medium',
      tags: ['test'],
      idleTimeoutMs: 80, // per-user override
    },
  ]);

  const tracker = new PresenceTracker({
    options: {
      enabled: true,
      trackAllUsers: false,
      includeBots: false,
      monitoredCacheTtlMs: 1000,
    },
    idleTimerOptions: {
      enabled: true,
      defaultTimeoutMs: 5_000, // long default so default-timer users won't fire during the test
      minTimeoutMs: 10,
      maxTimeoutMs: 60_000,
    },
    // DAM-7 contract: one fire, one removal. DAM-9 repeats are covered by
    // test-reminder-cooldown.js — disable them here to keep this suite focused.
    reminderOptions: { enabled: true, dryRun: false, repeatIntervalMs: 0, maxPerSession: 1 },
  });

  // AC: Start timer when user becomes idle
  await tracker.handle(
    { status: 'online' },
    presenceFor({ userId: USER_A, guildId: GUILD, status: 'idle' }),
  );
  check('USER_A: idle transition starts timer', tracker.idleTimers.has(USER_A, GUILD));

  // AC: Per-user timers
  await tracker.handle(
    { status: 'online' },
    presenceFor({ userId: USER_B, guildId: GUILD, status: 'idle' }),
  );
  check('USER_B: independent timer', tracker.idleTimers.has(USER_B, GUILD));
  check('both timers tracked simultaneously', tracker.idleTimers.size() === 2);

  // AC: Cancel timer when user returns online
  await tracker.handle(
    { status: 'idle' },
    presenceFor({ userId: USER_A, guildId: GUILD, status: 'online' }),
  );
  check('USER_A: timer cancelled on idle -> online', !tracker.idleTimers.has(USER_A, GUILD));
  check('USER_B: still has timer', tracker.idleTimers.has(USER_B, GUILD));

  // Also cancel on idle -> dnd and idle -> offline (practical interpretation)
  await tracker.handle(
    { status: 'idle' },
    presenceFor({ userId: USER_B, guildId: GUILD, status: 'dnd' }),
  );
  check('USER_B: timer cancelled on idle -> dnd', !tracker.idleTimers.has(USER_B, GUILD));

  // Restart and test offline cancellation
  await tracker.handle(
    { status: 'online' },
    presenceFor({ userId: USER_B, guildId: GUILD, status: 'idle' }),
  );
  check('USER_B: timer restarted on online -> idle', tracker.idleTimers.has(USER_B, GUILD));
  await tracker.handle(
    { status: 'idle' },
    presenceFor({ userId: USER_B, guildId: GUILD, status: 'offline' }),
  );
  check('USER_B: timer cancelled on idle -> offline', !tracker.idleTimers.has(USER_B, GUILD));

  // AC: Configurable timeout values (per-user)
  await tracker.handle(
    { status: 'online' },
    presenceFor({ userId: FAST_USER, guildId: GUILD, status: 'idle' }),
  );
  check('FAST_USER: idle transition starts timer', tracker.idleTimers.has(FAST_USER, GUILD));

  // Wait long enough for the 80ms timer to fire, but well short of the 5s default
  await sleep(300);

  check(
    'FAST_USER: timer fired and removed from registry',
    !tracker.idleTimers.has(FAST_USER, GUILD),
  );

  const activityRow = await ActivityLog.findOne({
    discordUserId: FAST_USER,
    activityType: 'idle_timeout',
  }).lean();
  check('idle_timeout activity_log row written', !!activityRow);
  check(
    'activity_log metadata.timeoutMs matches override',
    activityRow?.metadata?.timeoutMs === 80,
  );

  const updatedRecord = await UserMonitoring.findOne({
    discordUserId: FAST_USER,
    guildId: GUILD,
  }).lean();
  check(
    'users_monitoring.idleTimeoutCount incremented to 1',
    updatedRecord?.idleTimeoutCount === 1,
  );
  check('users_monitoring.lastIdleTimeoutAt set', updatedRecord?.lastIdleTimeoutAt instanceof Date);

  // Restart a timer and verify dispose() clears it
  await tracker.handle(
    { status: 'online' },
    presenceFor({ userId: USER_A, guildId: GUILD, status: 'idle' }),
  );
  check('USER_A: timer restarted', tracker.idleTimers.has(USER_A, GUILD));
  tracker.dispose();
  check('after dispose: no timers pending', tracker.idleTimers.size() === 0);

  // Cleanup
  await UserMonitoring.deleteMany({ discordUserId: { $in: [USER_A, USER_B, FAST_USER] } });
  await ActivityLog.deleteMany({
    discordUserId: { $in: [USER_A, USER_B, FAST_USER] },
  });
}

async function run() {
  await connectDatabase();
  await unitTests();
  await integrationTests();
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
