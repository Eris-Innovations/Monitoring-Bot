import { connectDatabase, disconnectDatabase, mongoose } from '../src/database/index.js';
import { ActivityLog, PresenceLog, UserMonitoring } from '../src/database/models/index.js';
import { IdleTimerManager } from '../src/services/idleTimerManager.js';
import { PresenceTracker } from '../src/services/presenceTracker.js';
import { ReminderService } from '../src/services/reminderService.js';
import { ReminderSessionTracker } from '../src/services/reminderSessionTracker.js';
import { logger } from '../src/utils/logger.js';

const GUILD = '444444444444444444';
const USER_A = 'a00000000000000001';
const USER_B = 'a00000000000000002';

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

// Fake clock identical to the idle-timer test, so the cooldown loop runs
// synchronously and we can fire each repeat on demand.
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
    fireNext: async () => {
      const [id] = scheduled.keys();
      if (id === undefined) throw new Error('no pending timers');
      return scheduled.get(id)
        ? await (async () => {
            const entry = scheduled.get(id);
            scheduled.delete(id);
            await entry.fn();
            return id;
          })()
        : null;
    },
    pending: () => scheduled.size,
    pendingIds: () => [...scheduled.keys()],
    msForId: (id) => scheduled.get(id)?.ms,
  };
}

// Minimal mock Discord client — same shape used by test-reminder-service.js.
function makeMockClient({ sendImpl } = {}) {
  const sends = [];
  const makeUser = (id) => ({
    id,
    bot: false,
    username: `cooldown_${id.slice(-4)}`,
    globalName: null,
    send: async (payload) => {
      sends.push({ userId: id, payload });
      if (typeof sendImpl === 'function') return await sendImpl(id, payload);
      return {
        id: `msg_${id}_${sends.length}`,
        channelId: `dm_${id}`,
        // DAM-10: stub react so ReminderService's post-send call doesn't warn.
        // The cooldown tests don't care about reactions (covered by test-snooze).
        react: async () => ({}),
      };
    },
  });
  const guild = {
    id: GUILD,
    name: 'Cooldown Guild',
    members: {
      fetch: async (uid) => ({ user: makeUser(uid), displayName: `Member ${uid.slice(-4)}` }),
    },
  };
  return {
    user: { username: 'CooldownBot' },
    guilds: {
      cache: { get: (id) => (id === GUILD ? guild : null) },
      fetch: async (id) => (id === GUILD ? guild : null),
    },
    users: { cache: { get: () => null }, fetch: async (uid) => makeUser(uid) },
    _sends: sends,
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

async function seedMonitoringRow(discordUserId, { idleTimeoutMs = null } = {}) {
  await UserMonitoring.updateOne(
    { discordUserId, guildId: GUILD },
    {
      $set: {
        discordUserId,
        guildId: GUILD,
        monitoringEnabled: true,
        monitoringLevel: 'medium',
        idleTimeoutMs,
      },
    },
    { upsert: true },
  );
}

async function clearTestData() {
  await ActivityLog.deleteMany({ guildId: GUILD });
  await UserMonitoring.deleteMany({ guildId: GUILD });
  await PresenceLog.deleteMany({ guildId: GUILD });
}

// ─── Tests ───────────────────────────────────────────────────────────────────

async function testRepeatLoop() {
  logger.info('--- Repeat loop: 3-reminder cap, then stop ---');
  await clearTestData();
  await seedMonitoringRow(USER_A);

  const clock = fakeClock();
  const client = makeMockClient();

  // Inject a test reminderService through the default handler by constructing
  // the tracker manually with onIdleTimeout = our handler.
  const reminderService = new ReminderService({
    client,
    activityLogModel: ActivityLog,
    options: { enabled: true, dryRun: false, repeatIntervalMs: 30, maxPerSession: 3 },
  });
  const sessions = new ReminderSessionTracker();

  const idleTimerOptions = {
    enabled: true,
    defaultTimeoutMs: 100,
    minTimeoutMs: 1,
    maxTimeoutMs: 10_000,
  };
  const idleTimers = new IdleTimerManager({
    options: idleTimerOptions,
    onTimeout: () => {},
    setTimeoutFn: clock.setTimeout,
    clearTimeoutFn: clock.clearTimeout,
  });

  // Re-use the production handler factory:
  const { makeDefaultIdleTimeoutHandler } = await import('../src/services/presenceTracker.js');
  const handler = makeDefaultIdleTimeoutHandler({
    activityLogModel: ActivityLog,
    userMonitoringModel: UserMonitoring,
    reminderService,
    sessionTracker: sessions,
    reminderOptions: { enabled: true, repeatIntervalMs: 30, maxPerSession: 3 },
    scheduleNext: ({ discordUserId, guildId, timeoutMs, idleSince, context }) =>
      idleTimers.start({ discordUserId, guildId, timeoutMs, idleSince, context }),
  });
  idleTimers.onTimeout = handler;

  const tracker = new PresenceTracker({
    options: { enabled: true, trackAllUsers: false, includeBots: false, monitoredCacheTtlMs: 0 },
    idleTimerOptions,
    reminderOptions: { enabled: true, repeatIntervalMs: 30, maxPerSession: 3 },
    idleTimerManager: idleTimers,
    reminderSessionTracker: sessions,
  });

  // user goes idle → applyIdleTimer starts a session + the first timer
  await tracker.handle(
    presenceFor({ userId: USER_A, guildId: GUILD, status: 'online' }),
    presenceFor({ userId: USER_A, guildId: GUILD, status: 'idle' }),
  );

  check(
    'initial idle: session created with count=0',
    sessions.get({
      discordUserId: USER_A,
      guildId: GUILD,
    })?.reminderCount === 0,
  );
  check('initial idle: 1 timer pending', clock.pending() === 1);

  // Fire timer #1 — reminder #1 sent, repeat scheduled
  await clock.fireNext();
  let session = sessions.get({ discordUserId: USER_A, guildId: GUILD });
  check('after fire #1: reminderCount=1', session?.reminderCount === 1);
  check('after fire #1: maxReached=false', session?.maxReached === false);
  check(
    'after fire #1: 1 send happened',
    client._sends.filter((s) => s.userId === USER_A).length === 1,
  );
  check('after fire #1: next timer scheduled', clock.pending() === 1);
  const sentRow1 = await ActivityLog.findOne({
    discordUserId: USER_A,
    activityType: 'dm_reminder_sent',
  })
    .sort({ createdAt: -1 })
    .lean();
  check('after fire #1: activity log has reminderCount=1', sentRow1?.metadata?.reminderCount === 1);
  check('after fire #1: activity log has maxReminders=3', sentRow1?.metadata?.maxReminders === 3);
  const idleTimeoutRows1 = await ActivityLog.countDocuments({
    discordUserId: USER_A,
    activityType: 'idle_timeout',
  });
  check('after fire #1: exactly one idle_timeout row', idleTimeoutRows1 === 1);

  // Fire timer #2 — reminder #2 sent, repeat scheduled
  await clock.fireNext();
  session = sessions.get({ discordUserId: USER_A, guildId: GUILD });
  check('after fire #2: reminderCount=2', session?.reminderCount === 2);
  check(
    'after fire #2: 2 total sends',
    client._sends.filter((s) => s.userId === USER_A).length === 2,
  );
  check('after fire #2: another timer scheduled', clock.pending() === 1);
  const idleTimeoutRows2 = await ActivityLog.countDocuments({
    discordUserId: USER_A,
    activityType: 'idle_timeout',
  });
  check(
    'after fire #2: STILL exactly one idle_timeout row (not re-written on repeats)',
    idleTimeoutRows2 === 1,
  );

  // Fire timer #3 — reminder #3 sent, cap reached, NO further repeat
  await clock.fireNext();
  session = sessions.get({ discordUserId: USER_A, guildId: GUILD });
  check('after fire #3: reminderCount=3', session?.reminderCount === 3);
  check('after fire #3: maxReached=true', session?.maxReached === true);
  check(
    'after fire #3: 3 total sends',
    client._sends.filter((s) => s.userId === USER_A).length === 3,
  );
  check('after fire #3: NO further timer scheduled', clock.pending() === 0);

  // Verify the sequence of reminderCounts in activity_logs
  const allSentRows = await ActivityLog.find({
    discordUserId: USER_A,
    activityType: 'dm_reminder_sent',
  })
    .sort({ timestamp: 1, createdAt: 1 })
    .lean();
  check('activity_logs: 3 dm_reminder_sent rows total', allSentRows.length === 3, {
    count: allSentRows.length,
  });
  check(
    'activity_logs: reminderCount sequence is [1,2,3]',
    JSON.stringify(allSentRows.map((r) => r.metadata?.reminderCount)) === '[1,2,3]',
    { actual: allSentRows.map((r) => r.metadata?.reminderCount) },
  );

  tracker.dispose();
}

async function testResetOnReturn() {
  logger.info('--- Reset count on return: session cleared when user leaves idle ---');
  await clearTestData();
  await seedMonitoringRow(USER_A);

  const clock = fakeClock();
  const client = makeMockClient();
  const reminderService = new ReminderService({
    client,
    activityLogModel: ActivityLog,
    options: { enabled: true, dryRun: false, repeatIntervalMs: 30, maxPerSession: 3 },
  });
  const sessions = new ReminderSessionTracker();
  const idleTimerOptions = {
    enabled: true,
    defaultTimeoutMs: 100,
    minTimeoutMs: 1,
    maxTimeoutMs: 10_000,
  };
  const idleTimers = new IdleTimerManager({
    options: idleTimerOptions,
    onTimeout: () => {},
    setTimeoutFn: clock.setTimeout,
    clearTimeoutFn: clock.clearTimeout,
  });
  const { makeDefaultIdleTimeoutHandler } = await import('../src/services/presenceTracker.js');
  idleTimers.onTimeout = makeDefaultIdleTimeoutHandler({
    activityLogModel: ActivityLog,
    userMonitoringModel: UserMonitoring,
    reminderService,
    sessionTracker: sessions,
    reminderOptions: { enabled: true, repeatIntervalMs: 30, maxPerSession: 3 },
    scheduleNext: ({ discordUserId, guildId, timeoutMs, idleSince, context }) =>
      idleTimers.start({ discordUserId, guildId, timeoutMs, idleSince, context }),
  });
  const tracker = new PresenceTracker({
    options: { enabled: true, trackAllUsers: false, includeBots: false, monitoredCacheTtlMs: 0 },
    idleTimerOptions,
    reminderOptions: { enabled: true, repeatIntervalMs: 30, maxPerSession: 3 },
    idleTimerManager: idleTimers,
    reminderSessionTracker: sessions,
  });

  // Go idle → fire #1 → fire #2 (so count=2, mid-session)
  await tracker.handle(
    presenceFor({ userId: USER_A, guildId: GUILD, status: 'online' }),
    presenceFor({ userId: USER_A, guildId: GUILD, status: 'idle' }),
  );
  await clock.fireNext();
  await clock.fireNext();
  check(
    'mid-session: reminderCount=2',
    sessions.get({ discordUserId: USER_A, guildId: GUILD })?.reminderCount === 2,
  );
  check('mid-session: 2 sends so far', client._sends.length === 2);
  check('mid-session: next repeat scheduled', clock.pending() === 1);

  // User comes back to online → applyIdleTimer should cancel timer + clear session
  await tracker.handle(
    presenceFor({ userId: USER_A, guildId: GUILD, status: 'idle' }),
    presenceFor({ userId: USER_A, guildId: GUILD, status: 'online' }),
  );
  check(
    'on return: session cleared',
    sessions.get({ discordUserId: USER_A, guildId: GUILD }) === null,
  );
  check('on return: no timers pending', clock.pending() === 0);

  // Go idle AGAIN → fresh session, count starts at 0
  await tracker.handle(
    presenceFor({ userId: USER_A, guildId: GUILD, status: 'online' }),
    presenceFor({ userId: USER_A, guildId: GUILD, status: 'idle' }),
  );
  const newSession = sessions.get({ discordUserId: USER_A, guildId: GUILD });
  check('second idle session: created fresh', newSession !== null);
  check('second idle session: reminderCount=0 (RESET)', newSession?.reminderCount === 0);
  check('second idle session: new timer scheduled', clock.pending() === 1);

  // Fire once → should be reminder #1 of the NEW session
  await clock.fireNext();
  check(
    'second session fire #1: reminderCount=1 (not 3)',
    sessions.get({ discordUserId: USER_A, guildId: GUILD })?.reminderCount === 1,
  );
  check('second session fire #1: 3 total sends across both sessions', client._sends.length === 3);

  // Verify the reminderCount sequence across both sessions
  const allSentRows = await ActivityLog.find({
    discordUserId: USER_A,
    activityType: 'dm_reminder_sent',
  })
    .sort({ timestamp: 1, createdAt: 1 })
    .lean();
  check(
    'activity_logs: reminderCount sequence is [1,2,1] (reset between sessions)',
    JSON.stringify(allSentRows.map((r) => r.metadata?.reminderCount)) === '[1,2,1]',
    { actual: allSentRows.map((r) => r.metadata?.reminderCount) },
  );
  const idleTimeoutRows = await ActivityLog.countDocuments({
    discordUserId: USER_A,
    activityType: 'idle_timeout',
  });
  check('activity_logs: 2 idle_timeout rows total (one per session)', idleTimeoutRows === 2, {
    idleTimeoutRows,
  });

  tracker.dispose();
}

async function testDedupAndSessionScoping() {
  logger.info('--- Dedup + per-user session scoping ---');
  await clearTestData();
  await seedMonitoringRow(USER_A);
  await seedMonitoringRow(USER_B);

  const clock = fakeClock();
  const client = makeMockClient();
  const reminderService = new ReminderService({
    client,
    activityLogModel: ActivityLog,
    options: { enabled: true, dryRun: false, repeatIntervalMs: 30, maxPerSession: 2 },
  });
  const sessions = new ReminderSessionTracker();
  const idleTimerOptions = {
    enabled: true,
    defaultTimeoutMs: 100,
    minTimeoutMs: 1,
    maxTimeoutMs: 10_000,
  };
  const idleTimers = new IdleTimerManager({
    options: idleTimerOptions,
    onTimeout: () => {},
    setTimeoutFn: clock.setTimeout,
    clearTimeoutFn: clock.clearTimeout,
  });
  const { makeDefaultIdleTimeoutHandler } = await import('../src/services/presenceTracker.js');
  idleTimers.onTimeout = makeDefaultIdleTimeoutHandler({
    activityLogModel: ActivityLog,
    userMonitoringModel: UserMonitoring,
    reminderService,
    sessionTracker: sessions,
    reminderOptions: { enabled: true, repeatIntervalMs: 30, maxPerSession: 2 },
    scheduleNext: ({ discordUserId, guildId, timeoutMs, idleSince, context }) =>
      idleTimers.start({ discordUserId, guildId, timeoutMs, idleSince, context }),
  });
  const tracker = new PresenceTracker({
    options: { enabled: true, trackAllUsers: false, includeBots: false, monitoredCacheTtlMs: 0 },
    idleTimerOptions,
    reminderOptions: { enabled: true, repeatIntervalMs: 30, maxPerSession: 2 },
    idleTimerManager: idleTimers,
    reminderSessionTracker: sessions,
  });

  // Two users go idle independently → two sessions, two timers
  await tracker.handle(
    presenceFor({ userId: USER_A, guildId: GUILD, status: 'online' }),
    presenceFor({ userId: USER_A, guildId: GUILD, status: 'idle' }),
  );
  await tracker.handle(
    presenceFor({ userId: USER_B, guildId: GUILD, status: 'online' }),
    presenceFor({ userId: USER_B, guildId: GUILD, status: 'idle' }),
  );
  check('per-user: 2 sessions', sessions.size() === 2);
  check('per-user: 2 timers pending', clock.pending() === 2);

  // Dedup: directly invoke the handler twice in a row with inFlight set
  // (simulating a stuck/duplicate fire). The second invocation must NOT
  // increment the count or send a DM.
  const sessionA = sessions.get({ discordUserId: USER_A, guildId: GUILD });
  sessionA.inFlight = true;
  const sendsBefore = client._sends.length;
  await idleTimers.onTimeout({
    discordUserId: USER_A,
    guildId: GUILD,
    timeoutMs: 100,
    idleSince: sessionA.idleSince,
    firedAt: new Date(),
  });
  const sendsAfter = client._sends.length;
  check('dedup: in-flight fire produced 0 sends', sendsAfter === sendsBefore);
  check(
    'dedup: reminderCount unchanged (still 0)',
    sessions.get({ discordUserId: USER_A, guildId: GUILD })?.reminderCount === 0,
  );
  sessionA.inFlight = false;

  // Per-user scoping: fire USER_B's timer ONLY (the one with smaller ms? no — both 100ms)
  // We'll fire whichever is first in the pending order. We need to know its userId.
  // Easiest: clear USER_A's first by canceling, leaving only USER_B's timer.
  idleTimers.cancel({ discordUserId: USER_A, guildId: GUILD });
  sessions.clear({ discordUserId: USER_A, guildId: GUILD });
  check('after cancel A: 1 timer pending', clock.pending() === 1);
  check('after cancel A: 1 session', sessions.size() === 1);

  await clock.fireNext(); // USER_B fire #1
  check(
    'USER_B fire #1: reminderCount=1',
    sessions.get({ discordUserId: USER_B, guildId: GUILD })?.reminderCount === 1,
  );
  check(
    'USER_B fire #1: only USER_B got DM',
    client._sends.every((s) => s.userId === USER_B) && client._sends.length === 1,
  );

  await clock.fireNext(); // USER_B fire #2 (== cap of 2)
  const sessionB = sessions.get({ discordUserId: USER_B, guildId: GUILD });
  check('USER_B fire #2: reminderCount=2 (cap)', sessionB?.reminderCount === 2);
  check('USER_B fire #2: maxReached=true', sessionB?.maxReached === true);
  check('USER_B fire #2: no further timer scheduled', clock.pending() === 0);
  check('USER_B fire #2: total 2 sends to USER_B', client._sends.length === 2);

  tracker.dispose();
}

async function testNoRepeatWhenIntervalIsZero() {
  logger.info('--- Repeat interval = 0 disables repeats (DAM-8 behaviour preserved) ---');
  await clearTestData();
  await seedMonitoringRow(USER_A);

  const clock = fakeClock();
  const client = makeMockClient();
  const reminderService = new ReminderService({
    client,
    activityLogModel: ActivityLog,
    options: { enabled: true, dryRun: false, repeatIntervalMs: 0, maxPerSession: 5 },
  });
  const sessions = new ReminderSessionTracker();
  const idleTimerOptions = {
    enabled: true,
    defaultTimeoutMs: 100,
    minTimeoutMs: 1,
    maxTimeoutMs: 10_000,
  };
  const idleTimers = new IdleTimerManager({
    options: idleTimerOptions,
    onTimeout: () => {},
    setTimeoutFn: clock.setTimeout,
    clearTimeoutFn: clock.clearTimeout,
  });
  const { makeDefaultIdleTimeoutHandler } = await import('../src/services/presenceTracker.js');
  idleTimers.onTimeout = makeDefaultIdleTimeoutHandler({
    activityLogModel: ActivityLog,
    userMonitoringModel: UserMonitoring,
    reminderService,
    sessionTracker: sessions,
    reminderOptions: { enabled: true, repeatIntervalMs: 0, maxPerSession: 5 },
    scheduleNext: ({ discordUserId, guildId, timeoutMs, idleSince, context }) =>
      idleTimers.start({ discordUserId, guildId, timeoutMs, idleSince, context }),
  });
  const tracker = new PresenceTracker({
    options: { enabled: true, trackAllUsers: false, includeBots: false, monitoredCacheTtlMs: 0 },
    idleTimerOptions,
    reminderOptions: { enabled: true, repeatIntervalMs: 0, maxPerSession: 5 },
    idleTimerManager: idleTimers,
    reminderSessionTracker: sessions,
  });

  await tracker.handle(
    presenceFor({ userId: USER_A, guildId: GUILD, status: 'online' }),
    presenceFor({ userId: USER_A, guildId: GUILD, status: 'idle' }),
  );
  await clock.fireNext();
  check(
    'interval=0: reminderCount=1 after first fire',
    sessions.get({ discordUserId: USER_A, guildId: GUILD })?.reminderCount === 1,
  );
  check('interval=0: NO repeat scheduled', clock.pending() === 0);
  check('interval=0: exactly 1 send', client._sends.length === 1);

  tracker.dispose();
}

async function testNoFireWhenSessionClearedBeforeFire() {
  logger.info('--- Defensive: timer fires after session was cleared (no-op) ---');
  await clearTestData();
  await seedMonitoringRow(USER_A);

  const clock = fakeClock();
  const client = makeMockClient();
  const reminderService = new ReminderService({
    client,
    activityLogModel: ActivityLog,
    options: { enabled: true, dryRun: false, repeatIntervalMs: 30, maxPerSession: 3 },
  });
  const sessions = new ReminderSessionTracker();
  const idleTimerOptions = {
    enabled: true,
    defaultTimeoutMs: 100,
    minTimeoutMs: 1,
    maxTimeoutMs: 10_000,
  };
  const idleTimers = new IdleTimerManager({
    options: idleTimerOptions,
    onTimeout: () => {},
    setTimeoutFn: clock.setTimeout,
    clearTimeoutFn: clock.clearTimeout,
  });
  const { makeDefaultIdleTimeoutHandler } = await import('../src/services/presenceTracker.js');
  idleTimers.onTimeout = makeDefaultIdleTimeoutHandler({
    activityLogModel: ActivityLog,
    userMonitoringModel: UserMonitoring,
    reminderService,
    sessionTracker: sessions,
    reminderOptions: { enabled: true, repeatIntervalMs: 30, maxPerSession: 3 },
    scheduleNext: ({ discordUserId, guildId, timeoutMs, idleSince, context }) =>
      idleTimers.start({ discordUserId, guildId, timeoutMs, idleSince, context }),
  });
  const tracker = new PresenceTracker({
    options: { enabled: true, trackAllUsers: false, includeBots: false, monitoredCacheTtlMs: 0 },
    idleTimerOptions,
    reminderOptions: { enabled: true, repeatIntervalMs: 30, maxPerSession: 3 },
    idleTimerManager: idleTimers,
    reminderSessionTracker: sessions,
  });

  await tracker.handle(
    presenceFor({ userId: USER_A, guildId: GUILD, status: 'online' }),
    presenceFor({ userId: USER_A, guildId: GUILD, status: 'idle' }),
  );

  // Race condition: clear the session manually (simulating applyIdleTimer
  // running between schedule and fire), THEN fire the timer.
  sessions.clear({ discordUserId: USER_A, guildId: GUILD });
  const sendsBefore = client._sends.length;
  await clock.fireNext();
  check('session cleared pre-fire: no DM sent', client._sends.length === sendsBefore, {
    before: sendsBefore,
    after: client._sends.length,
  });
  // No idle_timeout row should be written either since the session was gone.
  const idleRows = await ActivityLog.countDocuments({
    discordUserId: USER_A,
    activityType: 'idle_timeout',
  });
  check('session cleared pre-fire: no idle_timeout row written', idleRows === 0, { idleRows });
  check('session cleared pre-fire: no repeat scheduled', clock.pending() === 0);

  tracker.dispose();
}

async function testSessionTrackerUnit() {
  logger.info('--- ReminderSessionTracker unit tests ---');
  const t = new ReminderSessionTracker();
  check('size=0 initially', t.size() === 0);
  check('get returns null for absent', t.get({ discordUserId: 'x', guildId: 'g' }) === null);
  check('has returns false for absent', t.has({ discordUserId: 'x', guildId: 'g' }) === false);

  const since = new Date('2026-06-09T10:00:00Z');
  const s = t.start({ discordUserId: 'u1', guildId: 'g1', idleSince: since });
  check('start: returns session with key', s.key === 'g1:u1');
  check('start: reminderCount=0', s.reminderCount === 0);
  check('start: idleSince preserved', s.idleSince === since);
  check('start: inFlight=false', s.inFlight === false);
  check('start: maxReached=false', s.maxReached === false);
  check('size=1 after start', t.size() === 1);

  const s2 = t.get({ discordUserId: 'u1', guildId: 'g1' });
  check('get returns same session object', s2 === s);

  // Mutate
  s.reminderCount = 2;
  check(
    'mutation persists via get',
    t.get({ discordUserId: 'u1', guildId: 'g1' })?.reminderCount === 2,
  );

  // Replace
  const sReplaced = t.start({ discordUserId: 'u1', guildId: 'g1' });
  check('start replaces existing: new count=0', sReplaced.reminderCount === 0);
  check('start replaces: size still 1', t.size() === 1);

  // Per-user scoping
  t.start({ discordUserId: 'u2', guildId: 'g1' });
  check('multi-user: size=2', t.size() === 2);
  t.clear({ discordUserId: 'u1', guildId: 'g1' });
  check('clear returns true when existed', !t.has({ discordUserId: 'u1', guildId: 'g1' }));
  check('size=1 after clear', t.size() === 1);
  check(
    'clear returns false when absent',
    t.clear({ discordUserId: 'nonexistent', guildId: 'g1' }) === false,
  );

  // Dispose
  const cleared = t.dispose();
  check('dispose returns count cleared', cleared === 1);
  check('size=0 after dispose', t.size() === 0);
}

async function main() {
  await connectDatabase();
  try {
    await testSessionTrackerUnit();
    await testRepeatLoop();
    await testResetOnReturn();
    await testDedupAndSessionScoping();
    await testNoRepeatWhenIntervalIsZero();
    await testNoFireWhenSessionClearedBeforeFire();
  } finally {
    try {
      await clearTestData();
    } catch (cleanupError) {
      logger.warn('Cleanup failed (non-fatal)', cleanupError);
    }
    await mongoose.connection.close();
    await disconnectDatabase();
  }
  logger.info(`\n--- Reminder Cooldown Tests Summary ---`);
  logger.info(`  passed: ${passed}`);
  logger.info(`  failed: ${failed}`);
  if (failed > 0) process.exit(1);
}

main().catch(async (error) => {
  logger.error('test-reminder-cooldown crashed', error);
  try {
    await disconnectDatabase();
  } catch {
    // ignore
  }
  process.exit(1);
});
