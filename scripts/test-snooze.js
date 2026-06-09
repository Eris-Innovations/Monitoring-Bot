import { connectDatabase, disconnectDatabase, mongoose } from '../src/database/index.js';
import { ActivityLog, UserMonitoring } from '../src/database/models/index.js';
import { IdleTimerManager } from '../src/services/idleTimerManager.js';
import { PresenceTracker, makeDefaultIdleTimeoutHandler } from '../src/services/presenceTracker.js';
import { ReminderService } from '../src/services/reminderService.js';
import { ReminderSessionTracker } from '../src/services/reminderSessionTracker.js';
import { SnoozeService, clampSnoozeDuration, isSnoozedAt } from '../src/services/snoozeService.js';
import { logger } from '../src/utils/logger.js';

const GUILD = '555555555555555555';
const USER_A = 'b00000000000000001';
const USER_B = 'b00000000000000002';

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

const SNOOZE_OPTIONS = {
  enabled: true,
  reactEnabled: true,
  emoji: '🔕',
  defaultDurationMs: 30 * 60 * 1000,
  minDurationMs: 60 * 1000,
  maxDurationMs: 24 * 60 * 60 * 1000,
};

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
    fireNext: async () => {
      const [id] = scheduled.keys();
      if (id === undefined) throw new Error('no pending timers');
      const entry = scheduled.get(id);
      scheduled.delete(id);
      await entry.fn();
      return { id, ms: entry.ms };
    },
    peekNext: () => {
      const [id] = scheduled.keys();
      return id === undefined ? null : { id, ms: scheduled.get(id).ms };
    },
    pending: () => scheduled.size,
  };
}

function makeMockClient({ reactImpl } = {}) {
  const sends = [];
  const reacts = [];
  const makeUser = (id) => ({
    id,
    bot: false,
    username: `snooze_${id.slice(-4)}`,
    globalName: null,
    send: async (payload) => {
      sends.push({ userId: id, payload });
      const message = {
        id: `msg_${id}_${sends.length}`,
        channelId: `dm_${id}`,
        channel: { id: `dm_${id}` },
        react: async (emoji) => {
          reacts.push({ messageId: message.id, emoji });
          if (typeof reactImpl === 'function') return await reactImpl(message.id, emoji);
          return { emoji: { name: emoji } };
        },
      };
      return message;
    },
  });
  const guild = {
    id: GUILD,
    name: 'Snooze Guild',
    members: {
      fetch: async (uid) => ({ user: makeUser(uid), displayName: `Member ${uid.slice(-4)}` }),
    },
  };
  return {
    user: { username: 'SnoozeBot', id: 'bot' },
    guilds: {
      cache: { get: (id) => (id === GUILD ? guild : null) },
      fetch: async (id) => (id === GUILD ? guild : null),
    },
    users: { cache: { get: () => null }, fetch: async (uid) => makeUser(uid) },
    _sends: sends,
    _reacts: reacts,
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

async function seedMonitoringRow(discordUserId) {
  await UserMonitoring.updateOne(
    { discordUserId, guildId: GUILD },
    {
      $set: {
        discordUserId,
        guildId: GUILD,
        monitoringEnabled: true,
        monitoringLevel: 'medium',
      },
    },
    { upsert: true },
  );
}

async function clearTestData() {
  await ActivityLog.deleteMany({ guildId: GUILD });
  await UserMonitoring.deleteMany({ guildId: GUILD });
}

// ─── Unit tests ──────────────────────────────────────────────────────────────

async function unitTests() {
  logger.info('--- Pure helpers ---');

  // clampSnoozeDuration
  check(
    'clampSnoozeDuration returns fallback for non-finite',
    clampSnoozeDuration(NaN, { min: 1000, max: 5000, fallback: 2000 }) === 2000,
  );
  check(
    'clampSnoozeDuration clamps below min',
    clampSnoozeDuration(50, { min: 1000, max: 5000, fallback: 2000 }) === 1000,
  );
  check(
    'clampSnoozeDuration clamps above max',
    clampSnoozeDuration(100000, { min: 1000, max: 5000, fallback: 2000 }) === 5000,
  );
  check(
    'clampSnoozeDuration passes through valid value',
    clampSnoozeDuration(3000, { min: 1000, max: 5000, fallback: 2000 }) === 3000,
  );

  // isSnoozedAt
  const now = Date.now();
  check('isSnoozedAt(null) === false', isSnoozedAt(null) === false);
  check('isSnoozedAt(undefined) === false', isSnoozedAt(undefined) === false);
  check('isSnoozedAt(future Date) === true', isSnoozedAt(new Date(now + 60_000)) === true);
  check('isSnoozedAt(past Date) === false', isSnoozedAt(new Date(now - 60_000)) === false);
  check(
    'isSnoozedAt accepts ISO string',
    isSnoozedAt(new Date(now + 60_000).toISOString()) === true,
  );
  check('isSnoozedAt(now) === false (strict >)', isSnoozedAt(new Date(now), now) === false);
}

// ─── SnoozeService integration tests ─────────────────────────────────────────

async function snoozeServiceTests() {
  logger.info('--- SnoozeService against MongoDB ---');
  await clearTestData();
  await seedMonitoringRow(USER_A);

  const svc = new SnoozeService({ options: SNOOZE_OPTIONS });

  // Initial state: not snoozed
  const initialState = await svc.getSnoozeState({ discordUserId: USER_A, guildId: GUILD });
  check('initial: isSnoozed=false', initialState.isSnoozed === false);
  check('initial: snoozedUntil=null', initialState.snoozedUntil === null);

  // Apply a 5-minute snooze
  const applyResult = await svc.applySnooze({
    discordUserId: USER_A,
    guildId: GUILD,
    durationMs: 5 * 60_000,
    reason: 'manual',
  });
  check('apply: returned snoozedUntil is a Date', applyResult?.snoozedUntil instanceof Date);
  check('apply: durationMs preserved (within min/max)', applyResult?.durationMs === 5 * 60_000);
  check('apply: reason returned', applyResult?.reason === 'manual');

  const afterApply = await svc.getSnoozeState({ discordUserId: USER_A, guildId: GUILD });
  check('after apply: isSnoozed=true', afterApply.isSnoozed === true);
  check(
    'after apply: snoozedUntil > now',
    afterApply.snoozedUntil instanceof Date && afterApply.snoozedUntil.getTime() > Date.now(),
  );

  // users_monitoring row reflects all fields
  const row = await UserMonitoring.findOne({ discordUserId: USER_A, guildId: GUILD }).lean();
  check('users_monitoring.snoozeCount === 1', row?.snoozeCount === 1);
  check('users_monitoring.lastSnoozeDurationMs === 5min', row?.lastSnoozeDurationMs === 300_000);
  check('users_monitoring.snoozeReason === manual', row?.snoozeReason === 'manual');
  check('users_monitoring.snoozedAt is a Date', row?.snoozedAt instanceof Date);

  // Audit row was written
  const auditRow = await ActivityLog.findOne({
    discordUserId: USER_A,
    activityType: 'reminder_snoozed',
  })
    .sort({ createdAt: -1 })
    .lean();
  check('audit: reminder_snoozed row exists', !!auditRow);
  check('audit: metadata.durationMs == 5min', auditRow?.metadata?.durationMs === 300_000);
  check('audit: metadata.reason == manual', auditRow?.metadata?.reason === 'manual');

  // Clamping: ask for 1 hour with max=24h → unchanged; ask for 1ms → clamped to min
  const clampedHigh = await svc.applySnooze({
    discordUserId: USER_A,
    guildId: GUILD,
    durationMs: 999 * 24 * 60 * 60 * 1000, // 999 days
  });
  check(
    'apply: clamped above max == maxDurationMs',
    clampedHigh?.durationMs === SNOOZE_OPTIONS.maxDurationMs,
  );
  const clampedLow = await svc.applySnooze({
    discordUserId: USER_A,
    guildId: GUILD,
    durationMs: 1,
  });
  check(
    'apply: clamped below min == minDurationMs',
    clampedLow?.durationMs === SNOOZE_OPTIONS.minDurationMs,
  );

  // snoozeCount incremented to 3 across the 3 applies
  const finalRow = await UserMonitoring.findOne({ discordUserId: USER_A, guildId: GUILD }).lean();
  check('users_monitoring.snoozeCount accumulated to 3', finalRow?.snoozeCount === 3);

  // clearSnooze
  await svc.clearSnooze({ discordUserId: USER_A, guildId: GUILD });
  const cleared = await svc.getSnoozeState({ discordUserId: USER_A, guildId: GUILD });
  check('clearSnooze: isSnoozed=false', cleared.isSnoozed === false);
  check('clearSnooze: snoozedUntil=null', cleared.snoozedUntil === null);

  // applySnooze on a missing user → null
  const missing = await svc.applySnooze({
    discordUserId: 'ffffffffffffffffff',
    guildId: GUILD,
    durationMs: 60_000,
  });
  check('apply on missing user: returns null', missing === null);
}

// ─── React → snooze flow ─────────────────────────────────────────────────────

async function reactionSnoozeTests() {
  logger.info('--- Reaction-based snooze (DAM-10) ---');
  await clearTestData();
  await seedMonitoringRow(USER_A);

  // Seed a dm_reminder_sent activity_log row representing a DM we sent earlier.
  const messageId = 'msg_reactable_001';
  await ActivityLog.create({
    discordUserId: USER_A,
    guildId: GUILD,
    activityType: 'dm_reminder_sent',
    channelId: `dm_${USER_A}`,
    content: 'Idle reminder',
    metadata: { template: 'idleReminder', messageId, reminderCount: 1, maxReminders: 3 },
    timestamp: new Date(),
  });

  const svc = new SnoozeService({ options: SNOOZE_OPTIONS });

  // Happy path: the right user reacts to the right message
  const result = await svc.handleReactionSnooze({
    reactorUserId: USER_A,
    messageId,
    durationMs: null, // use default
  });
  check('react: returned a result', result !== null);
  check(
    'react: durationMs == default (30 min)',
    result?.durationMs === SNOOZE_OPTIONS.defaultDurationMs,
  );
  check('react: reason == "react"', result?.reason === 'react');

  const state = await svc.getSnoozeState({ discordUserId: USER_A, guildId: GUILD });
  check('react: user is snoozed', state.isSnoozed === true);

  const auditRow = await ActivityLog.findOne({
    discordUserId: USER_A,
    activityType: 'reminder_snoozed',
  })
    .sort({ createdAt: -1 })
    .lean();
  check('react: audit row written with reason=react', auditRow?.metadata?.reason === 'react');
  check(
    'react: audit row references sourceMessageId',
    auditRow?.metadata?.sourceMessageId === messageId,
  );

  // Mismatched reactor: different user reacts to the message → ignored
  await UserMonitoring.deleteMany({ guildId: GUILD });
  await seedMonitoringRow(USER_A);
  await seedMonitoringRow(USER_B);
  await ActivityLog.deleteMany({ guildId: GUILD, activityType: 'reminder_snoozed' });

  const wrongReactor = await svc.handleReactionSnooze({
    reactorUserId: USER_B, // wrong user — DM was for USER_A
    messageId,
  });
  check('react: wrong reactor → returns null', wrongReactor === null);
  const wrongState = await svc.getSnoozeState({ discordUserId: USER_B, guildId: GUILD });
  check('react: wrong reactor → USER_B not snoozed', wrongState.isSnoozed === false);
  const wrongRows = await ActivityLog.countDocuments({
    activityType: 'reminder_snoozed',
    discordUserId: USER_B,
  });
  check('react: no audit row for wrong reactor', wrongRows === 0);

  // Unknown message: reaction on a message we have no record of → ignored
  const unknown = await svc.handleReactionSnooze({
    reactorUserId: USER_A,
    messageId: 'msg_nonexistent_xxx',
  });
  check('react: unknown message → returns null', unknown === null);

  // Disabled by config → returns null
  const disabledSvc = new SnoozeService({
    options: { ...SNOOZE_OPTIONS, reactEnabled: false },
  });
  const disabled = await disabledSvc.handleReactionSnooze({
    reactorUserId: USER_A,
    messageId,
  });
  check('react: reactEnabled=false → returns null', disabled === null);
}

// ─── ReminderService gate during snooze ──────────────────────────────────────

async function reminderServiceSnoozeGateTests() {
  logger.info('--- ReminderService skips DM during snooze ---');
  await clearTestData();
  await seedMonitoringRow(USER_A);

  const client = makeMockClient();
  const snoozeSvc = new SnoozeService({ options: SNOOZE_OPTIONS });

  const reminderSvc = new ReminderService({
    client,
    activityLogModel: ActivityLog,
    snoozeService: snoozeSvc,
    snoozeOptions: SNOOZE_OPTIONS,
    options: {
      enabled: true,
      dryRun: false,
      repeatIntervalMs: 0,
      maxPerSession: 1,
    },
  });

  // Pre-snooze the user for 1 hour
  await snoozeSvc.applySnooze({
    discordUserId: USER_A,
    guildId: GUILD,
    durationMs: 60 * 60 * 1000,
    reason: 'manual',
  });

  // Try to send a reminder → should be gated
  const result = await reminderSvc.sendIdleReminder({
    discordUserId: USER_A,
    guildId: GUILD,
    timeoutMs: 15 * 60_000,
    idleSince: new Date(Date.now() - 16 * 60_000),
    firedAt: new Date(),
    reminderCount: 1,
    maxReminders: 3,
  });
  check('snooze gate: delivered=false', result.delivered === false);
  check('snooze gate: reason=snoozed', result.reason === 'snoozed');
  check(
    'snooze gate: snoozedUntil is a Date in the future',
    result.snoozedUntil instanceof Date && result.snoozedUntil.getTime() > Date.now(),
  );
  check('snooze gate: NO user.send call', client._sends.length === 0);
  check('snooze gate: NO react call', client._reacts.length === 0);

  const skipLog = await ActivityLog.findOne({
    discordUserId: USER_A,
    activityType: 'dm_reminder_snoozed',
  })
    .sort({ createdAt: -1 })
    .lean();
  check('snooze gate: dm_reminder_snoozed row written', !!skipLog);
  check('snooze gate: skip log reason=snoozed', skipLog?.metadata?.reason === 'snoozed');
  check(
    'snooze gate: skip log includes msRemaining',
    typeof skipLog?.metadata?.msRemaining === 'number' && skipLog.metadata.msRemaining > 0,
  );
  check(
    'snooze gate: skip log includes attempted reminderCount=1',
    skipLog?.metadata?.reminderCount === 1,
  );

  // After clearing snooze, a fresh send should succeed
  await snoozeSvc.clearSnooze({ discordUserId: USER_A, guildId: GUILD });
  const okResult = await reminderSvc.sendIdleReminder({
    discordUserId: USER_A,
    guildId: GUILD,
    timeoutMs: 15 * 60_000,
    idleSince: new Date(Date.now() - 16 * 60_000),
    firedAt: new Date(),
    reminderCount: 1,
    maxReminders: 3,
  });
  check('after clear: delivered=true', okResult.delivered === true);
  check('after clear: user.send was called', client._sends.length === 1);

  // The reaction should have been added (snooze emoji clickable on the DM)
  check('after clear: react was called once', client._reacts.length === 1);
  check(
    'after clear: react used configured snooze emoji',
    client._reacts[0]?.emoji === SNOOZE_OPTIONS.emoji,
  );

  // Confirm the sent activity_log row carries metadata.snoozeEmoji
  const sentLog = await ActivityLog.findOne({
    discordUserId: USER_A,
    activityType: 'dm_reminder_sent',
  })
    .sort({ createdAt: -1 })
    .lean();
  check(
    'after clear: dm_reminder_sent.metadata.snoozeEmoji matches config',
    sentLog?.metadata?.snoozeEmoji === SNOOZE_OPTIONS.emoji,
  );
}

// ─── Full cooldown loop interacts with snooze ────────────────────────────────

async function cooldownSnoozeIntegrationTests() {
  logger.info('--- Cooldown loop honours mid-session snooze ---');
  await clearTestData();
  await seedMonitoringRow(USER_A);

  const clock = fakeClock();
  const client = makeMockClient();
  const snoozeSvc = new SnoozeService({ options: SNOOZE_OPTIONS });
  const reminderSvc = new ReminderService({
    client,
    activityLogModel: ActivityLog,
    snoozeService: snoozeSvc,
    snoozeOptions: SNOOZE_OPTIONS,
    options: { enabled: true, dryRun: false, repeatIntervalMs: 30, maxPerSession: 3 },
  });
  const sessions = new ReminderSessionTracker();
  const idleTimerOptions = {
    enabled: true,
    defaultTimeoutMs: 100,
    minTimeoutMs: 1,
    maxTimeoutMs: 10_000_000, // wide ceiling so 1h snooze fits
  };
  const idleTimers = new IdleTimerManager({
    options: idleTimerOptions,
    onTimeout: () => {},
    setTimeoutFn: clock.setTimeout,
    clearTimeoutFn: clock.clearTimeout,
  });
  idleTimers.onTimeout = makeDefaultIdleTimeoutHandler({
    activityLogModel: ActivityLog,
    userMonitoringModel: UserMonitoring,
    reminderService: reminderSvc,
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

  // User goes idle → fire #1 sends DM
  await tracker.handle(
    presenceFor({ userId: USER_A, guildId: GUILD, status: 'online' }),
    presenceFor({ userId: USER_A, guildId: GUILD, status: 'idle' }),
  );
  await clock.fireNext();
  check(
    'fire #1: reminderCount=1',
    sessions.get({ discordUserId: USER_A, guildId: GUILD })?.reminderCount === 1,
  );
  check('fire #1: 1 send', client._sends.length === 1);
  check('fire #1: 1 react (snooze emoji added)', client._reacts.length === 1);

  // User snoozes for 1 hour (simulating a reaction)
  await snoozeSvc.applySnooze({
    discordUserId: USER_A,
    guildId: GUILD,
    durationMs: 60 * 60 * 1000,
    reason: 'react',
    sourceMessageId: 'msg_react_001',
  });

  // Now fire #2 (was scheduled as repeat). Should be SKIPPED due to snooze.
  // The next timer should be scheduled far in the future (~snoozedUntil delay).
  await clock.fireNext();
  const sessionAfterSnoozeFire = sessions.get({ discordUserId: USER_A, guildId: GUILD });
  check(
    'fire #2 (snoozed): reminderCount STILL = 1 (quota preserved)',
    sessionAfterSnoozeFire?.reminderCount === 1,
    { count: sessionAfterSnoozeFire?.reminderCount },
  );
  check('fire #2 (snoozed): NO additional DM sent', client._sends.length === 1);
  check('fire #2 (snoozed): NO additional react', client._reacts.length === 1);

  const snoozeSkipRow = await ActivityLog.findOne({
    discordUserId: USER_A,
    activityType: 'dm_reminder_snoozed',
  })
    .sort({ createdAt: -1 })
    .lean();
  check('fire #2 (snoozed): dm_reminder_snoozed row written', !!snoozeSkipRow);

  // The newly-scheduled timer should be at a delay >> normal repeat interval
  // (~snoozedUntil distance, which is ~1 hour minus a tiny bit).
  const next = clock.peekNext();
  check('fire #2 (snoozed): next timer scheduled', next !== null);
  check(
    'fire #2 (snoozed): next timer ms > repeatIntervalMs (30) — smart reschedule',
    (next?.ms ?? 0) > 30,
    { ms: next?.ms },
  );
  check(
    'fire #2 (snoozed): next timer ms close to ~1h (within 5s tolerance)',
    Math.abs((next?.ms ?? 0) - 60 * 60 * 1000) < 5_000,
    { ms: next?.ms },
  );

  // Clear the snooze (simulating: snooze expired naturally OR user un-snoozed)
  // and fire the next timer. This time the DM goes out, and count becomes 2.
  await snoozeSvc.clearSnooze({ discordUserId: USER_A, guildId: GUILD });
  await clock.fireNext();
  const sessionAfterResume = sessions.get({ discordUserId: USER_A, guildId: GUILD });
  check('post-snooze fire: reminderCount=2', sessionAfterResume?.reminderCount === 2, {
    count: sessionAfterResume?.reminderCount,
  });
  check('post-snooze fire: 2 total sends', client._sends.length === 2);
  check('post-snooze fire: 2 total reacts', client._reacts.length === 2);

  // User returns to online → session cleared
  await tracker.handle(
    presenceFor({ userId: USER_A, guildId: GUILD, status: 'idle' }),
    presenceFor({ userId: USER_A, guildId: GUILD, status: 'online' }),
  );
  check(
    'on return: session cleared',
    sessions.get({ discordUserId: USER_A, guildId: GUILD }) === null,
  );
  check('on return: no pending timers', clock.pending() === 0);

  // The snooze data still lives on users_monitoring (not cleared on online).
  // It's already cleared above, but the snoozeCount lifetime stat persists.
  const finalRow = await UserMonitoring.findOne({
    discordUserId: USER_A,
    guildId: GUILD,
  }).lean();
  check('lifetime: users_monitoring.snoozeCount === 1', finalRow?.snoozeCount === 1, {
    snoozeCount: finalRow?.snoozeCount,
  });

  tracker.dispose();
}

async function main() {
  await connectDatabase();
  try {
    await unitTests();
    await snoozeServiceTests();
    await reactionSnoozeTests();
    await reminderServiceSnoozeGateTests();
    await cooldownSnoozeIntegrationTests();
  } finally {
    try {
      await clearTestData();
    } catch (cleanupError) {
      logger.warn('Cleanup failed (non-fatal)', cleanupError);
    }
    await mongoose.connection.close();
    await disconnectDatabase();
  }
  logger.info(`\n--- Snooze Tests Summary ---`);
  logger.info(`  passed: ${passed}`);
  logger.info(`  failed: ${failed}`);
  if (failed > 0) process.exit(1);
}

main().catch(async (error) => {
  logger.error('test-snooze crashed', error);
  try {
    await disconnectDatabase();
  } catch {
    // ignore
  }
  process.exit(1);
});
