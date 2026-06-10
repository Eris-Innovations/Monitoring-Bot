import { ActivityType } from 'discord.js';
import { connectDatabase, disconnectDatabase, mongoose } from '../src/database/index.js';
import {
  ActivityLog,
  AppActivityRecord,
  AppSession,
  UserMonitoring,
} from '../src/database/models/index.js';
import {
  AppSessionTracker,
  buildAggregateCloseOps,
  buildAggregateOpenOps,
  isSessionTypeEnabled,
  resolveSessionStartedAt,
} from '../src/services/appSessionTracker.js';
import { ActivityTracker } from '../src/services/activityTracker.js';
import { PresenceTracker } from '../src/services/presenceTracker.js';
import { logger } from '../src/utils/logger.js';

const GUILD = '777777777777777777';
const USER_A = 'd00000000000000001';
const USER_B = 'd00000000000000002';
const UNMONITORED = 'd00000000000000004';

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

const DEFAULT_ACTIVITY_OPTIONS = {
  enabled: true,
  trackPlaying: true,
  trackStreaming: true,
  trackListening: true,
  trackWatching: true,
  trackCompeting: true,
  trackCustom: false,
  includeBots: false,
  maxStringLength: 256,
  maxConcurrent: 10,
};

const DEFAULT_SESSION_OPTIONS = {
  enabled: true,
  trackTypes: ['playing'],
  dedupOpen: true,
  autocloseStaleMs: 0,
};

function fakeActivity({
  type,
  name,
  applicationId = null,
  details = null,
  state = null,
  url = null,
  startedAt = null,
}) {
  return {
    type,
    name,
    applicationId,
    details,
    state,
    url,
    timestamps: startedAt ? { start: startedAt } : null,
    createdTimestamp: startedAt ? startedAt.getTime() : Date.now(),
  };
}

function presenceFor({ userId, guildId, status = 'online', activities = [], isBot = false }) {
  return {
    userId,
    guild: { id: guildId },
    status,
    activities,
    clientStatus: status === 'offline' ? {} : { desktop: status },
    user: { id: userId, username: `u_${userId.slice(-4)}`, bot: isBot },
  };
}

// Compact summary matching what ActivityTracker emits to AppSessionTracker.
// Lets us unit-test AppSessionTracker directly without spinning up ActivityTracker.
function summaryFor({
  type = 'playing',
  name,
  applicationId = null,
  details = null,
  state = null,
  url = null,
  startedAt = null,
}) {
  return {
    type,
    key: applicationId ? `app:${applicationId}` : `${type}:${name}`,
    name,
    applicationId,
    details,
    state,
    url,
    startedAt,
    seenAt: new Date(),
  };
}

async function seedMonitoringRow(discordUserId, isBot = false) {
  await UserMonitoring.updateOne(
    { discordUserId, guildId: GUILD },
    {
      $set: {
        discordUserId,
        guildId: GUILD,
        monitoringEnabled: true,
        monitoringLevel: 'medium',
        isBot,
      },
    },
    { upsert: true },
  );
}

async function clearTestData() {
  await ActivityLog.deleteMany({ guildId: GUILD });
  await UserMonitoring.deleteMany({ guildId: GUILD });
  await AppSession.deleteMany({ guildId: GUILD });
  await AppActivityRecord.deleteMany({ guildId: GUILD });
}

// ─── Pure helper tests ───────────────────────────────────────────────────────

async function unitTests() {
  logger.info('--- isSessionTypeEnabled ---');
  check('playing enabled by default', isSessionTypeEnabled('playing', DEFAULT_SESSION_OPTIONS));
  check(
    'streaming NOT enabled by default',
    !isSessionTypeEnabled('streaming', DEFAULT_SESSION_OPTIONS),
  );
  check(
    'streaming enabled when opted in',
    isSessionTypeEnabled('streaming', { trackTypes: ['playing', 'streaming'] }),
  );
  check('null type returns false', !isSessionTypeEnabled(null, DEFAULT_SESSION_OPTIONS));
  check('empty trackTypes returns false', !isSessionTypeEnabled('playing', { trackTypes: [] }));

  logger.info('--- resolveSessionStartedAt ---');
  const fallback = new Date('2026-06-10T10:00:00Z');
  const discordStart = new Date('2026-06-10T09:30:00Z');
  check(
    'uses summary.startedAt when present',
    resolveSessionStartedAt({ startedAt: discordStart }, fallback) === discordStart,
  );
  check(
    'falls back when summary.startedAt is null',
    resolveSessionStartedAt({ startedAt: null }, fallback) === fallback,
  );
  check(
    'falls back when summary.startedAt is invalid',
    resolveSessionStartedAt({ startedAt: new Date('not-a-date') }, fallback) === fallback,
  );

  logger.info('--- buildAggregateOpenOps ---');
  const openOps = buildAggregateOpenOps({
    summary: summaryFor({ name: 'LoL', applicationId: 'lol-id' }),
    timestamp: fallback,
  });
  check('openOps: $inc.sessionCount = 1', openOps?.$inc?.sessionCount === 1);
  check('openOps: $set.isCurrentlyActive = true', openOps?.$set?.isCurrentlyActive === true);
  check('openOps: $setOnInsert.totalDurationMs = 0', openOps?.$setOnInsert?.totalDurationMs === 0);
  check('openOps: $set.applicationName = LoL', openOps?.$set?.applicationName === 'LoL');
  check('openOps: $set.activityType = playing', openOps?.$set?.activityType === 'playing');
  check(
    'openOps: null summary returns null',
    buildAggregateOpenOps({ summary: null, timestamp: fallback }) === null,
  );

  logger.info('--- buildAggregateCloseOps ---');
  const closeOps = buildAggregateCloseOps({ durationMs: 60_000, timestamp: fallback });
  check('closeOps: $inc.totalDurationMs = 60000', closeOps?.$inc?.totalDurationMs === 60_000);
  check('closeOps: $max.longestSessionMs = 60000', closeOps?.$max?.longestSessionMs === 60_000);
  check('closeOps: $set.isCurrentlyActive = false', closeOps?.$set?.isCurrentlyActive === false);
  const negative = buildAggregateCloseOps({ durationMs: -100, timestamp: fallback });
  check('closeOps: negative duration coerced to 0', negative?.$inc?.totalDurationMs === 0);
  const nonFinite = buildAggregateCloseOps({ durationMs: NaN, timestamp: fallback });
  check('closeOps: NaN duration coerced to 0', nonFinite?.$inc?.totalDurationMs === 0);
}

// ─── Direct tracker tests (against MongoDB) ──────────────────────────────────

async function lifecycleTests() {
  logger.info('--- Session lifecycle: open → close, single user, single app ---');
  await clearTestData();
  await seedMonitoringRow(USER_A);

  const tracker = new AppSessionTracker({ options: DEFAULT_SESSION_OPTIONS });

  const discordLaunchedAt = new Date('2026-06-10T09:00:00Z');
  const seenAt = new Date('2026-06-10T09:05:00Z');

  // App launch
  const openResult = await tracker.handleDiff({
    discordUserId: USER_A,
    guildId: GUILD,
    started: [
      summaryFor({
        name: 'League of Legends',
        applicationId: 'lol-app-id',
        details: 'In Game',
        startedAt: discordLaunchedAt,
      }),
    ],
    ended: [],
    timestamp: seenAt,
  });
  check('open: returned opened=1', openResult?.opened === 1);
  check('open: 0 closed', openResult?.closed === 0);

  const sessionAfterOpen = await AppSession.findOne({
    discordUserId: USER_A,
    applicationKey: 'app:lol-app-id',
  }).lean();
  check('open: app_sessions row created', !!sessionAfterOpen);
  check('open: endedAt is null (still open)', sessionAfterOpen?.endedAt === null);
  check('open: durationMs is null (still open)', sessionAfterOpen?.durationMs === null);
  check(
    'open: startedAt = Discord launch time (not seenAt)',
    sessionAfterOpen?.startedAt instanceof Date &&
      sessionAfterOpen.startedAt.getTime() === discordLaunchedAt.getTime(),
  );
  check(
    'open: firstSeenAt = our seen-at',
    sessionAfterOpen?.firstSeenAt instanceof Date &&
      sessionAfterOpen.firstSeenAt.getTime() === seenAt.getTime(),
  );
  check(
    'open: applicationName = League of Legends',
    sessionAfterOpen?.applicationName === 'League of Legends',
  );
  check('open: activityType = playing', sessionAfterOpen?.activityType === 'playing');
  check(
    'open: startedBySource = presence_update',
    sessionAfterOpen?.startedBySource === 'presence_update',
  );
  check('open: details set', sessionAfterOpen?.details === 'In Game');

  const recordAfterOpen = await AppActivityRecord.findOne({
    discordUserId: USER_A,
    applicationKey: 'app:lol-app-id',
  }).lean();
  check('open: app_activity_records row upserted', !!recordAfterOpen);
  check('open: aggregate.sessionCount = 1', recordAfterOpen?.sessionCount === 1);
  check('open: aggregate.totalDurationMs = 0', recordAfterOpen?.totalDurationMs === 0);
  check('open: aggregate.longestSessionMs = 0', recordAfterOpen?.longestSessionMs === 0);
  check('open: aggregate.isCurrentlyActive = true', recordAfterOpen?.isCurrentlyActive === true);
  check(
    'open: aggregate.lastSessionStartedAt set',
    recordAfterOpen?.lastSessionStartedAt instanceof Date,
  );
  check('open: aggregate.firstSeenAt set', recordAfterOpen?.firstSeenAt instanceof Date);

  // App close — 10 mins after Discord-launched-at
  const closeAt = new Date(discordLaunchedAt.getTime() + 10 * 60 * 1000);
  const closeResult = await tracker.handleDiff({
    discordUserId: USER_A,
    guildId: GUILD,
    started: [],
    ended: [
      summaryFor({
        name: 'League of Legends',
        applicationId: 'lol-app-id',
        startedAt: discordLaunchedAt,
      }),
    ],
    timestamp: closeAt,
  });
  check('close: returned closed=1', closeResult?.closed === 1);

  const sessionAfterClose = await AppSession.findOne({
    discordUserId: USER_A,
    applicationKey: 'app:lol-app-id',
  }).lean();
  check(
    'close: app_sessions.endedAt set',
    sessionAfterClose?.endedAt instanceof Date &&
      sessionAfterClose.endedAt.getTime() === closeAt.getTime(),
  );
  check(
    'close: app_sessions.durationMs = 10 * 60_000',
    sessionAfterClose?.durationMs === 10 * 60_000,
  );
  check('close: endedReason = closed', sessionAfterClose?.endedReason === 'closed');

  const recordAfterClose = await AppActivityRecord.findOne({
    discordUserId: USER_A,
    applicationKey: 'app:lol-app-id',
  }).lean();
  check(
    'close: aggregate.totalDurationMs = 10 * 60_000',
    recordAfterClose?.totalDurationMs === 10 * 60_000,
  );
  check(
    'close: aggregate.longestSessionMs = 10 * 60_000',
    recordAfterClose?.longestSessionMs === 10 * 60_000,
  );
  check(
    'close: aggregate.isCurrentlyActive = false',
    recordAfterClose?.isCurrentlyActive === false,
  );
  check(
    'close: aggregate.lastSessionEndedAt set',
    recordAfterClose?.lastSessionEndedAt instanceof Date,
  );
  check(
    'close: aggregate.sessionCount still 1 (not re-incremented)',
    recordAfterClose?.sessionCount === 1,
  );
}

// ─── Multi-session: same app launched twice ──────────────────────────────────

async function multiSessionTests() {
  logger.info('--- Multi-session: same app, two complete launches ---');
  await clearTestData();
  await seedMonitoringRow(USER_A);

  const tracker = new AppSessionTracker({ options: DEFAULT_SESSION_OPTIONS });

  const SESSION1_START = new Date('2026-06-10T08:00:00Z');
  const SESSION1_END = new Date('2026-06-10T08:20:00Z'); // 20 min
  const SESSION2_START = new Date('2026-06-10T10:00:00Z');
  const SESSION2_END = new Date('2026-06-10T11:30:00Z'); // 90 min — should become longest

  // First launch + close
  await tracker.handleDiff({
    discordUserId: USER_A,
    guildId: GUILD,
    started: [summaryFor({ name: 'Minecraft', applicationId: 'mc-id', startedAt: SESSION1_START })],
    ended: [],
    timestamp: SESSION1_START,
  });
  await tracker.handleDiff({
    discordUserId: USER_A,
    guildId: GUILD,
    started: [],
    ended: [summaryFor({ name: 'Minecraft', applicationId: 'mc-id', startedAt: SESSION1_START })],
    timestamp: SESSION1_END,
  });

  // Second launch + close
  await tracker.handleDiff({
    discordUserId: USER_A,
    guildId: GUILD,
    started: [summaryFor({ name: 'Minecraft', applicationId: 'mc-id', startedAt: SESSION2_START })],
    ended: [],
    timestamp: SESSION2_START,
  });
  await tracker.handleDiff({
    discordUserId: USER_A,
    guildId: GUILD,
    started: [],
    ended: [summaryFor({ name: 'Minecraft', applicationId: 'mc-id', startedAt: SESSION2_START })],
    timestamp: SESSION2_END,
  });

  const sessions = await AppSession.find({
    discordUserId: USER_A,
    applicationKey: 'app:mc-id',
  })
    .sort({ startedAt: 1 })
    .lean();
  check('multi: 2 session rows exist', sessions.length === 2);
  check('multi: session 1 duration = 20 min', sessions[0]?.durationMs === 20 * 60 * 1000);
  check('multi: session 2 duration = 90 min', sessions[1]?.durationMs === 90 * 60 * 1000);
  check(
    'multi: both closed',
    sessions.every((s) => s.endedAt !== null),
  );

  const record = await AppActivityRecord.findOne({
    discordUserId: USER_A,
    applicationKey: 'app:mc-id',
  }).lean();
  check('multi: aggregate.sessionCount = 2', record?.sessionCount === 2);
  check(
    'multi: aggregate.totalDurationMs = 110 min',
    record?.totalDurationMs === (20 + 90) * 60 * 1000,
  );
  check(
    'multi: aggregate.longestSessionMs = 90 min (max of 20, 90)',
    record?.longestSessionMs === 90 * 60 * 1000,
  );
  check('multi: aggregate.isCurrentlyActive = false', record?.isCurrentlyActive === false);
}

// ─── Concurrent apps ─────────────────────────────────────────────────────────

async function concurrentAppsTests() {
  logger.info('--- Concurrent apps: 2 apps open at once, close one independently ---');
  await clearTestData();
  await seedMonitoringRow(USER_A);

  const tracker = new AppSessionTracker({ options: DEFAULT_SESSION_OPTIONS });
  const t0 = new Date('2026-06-10T12:00:00Z');

  // Open both apps simultaneously
  await tracker.handleDiff({
    discordUserId: USER_A,
    guildId: GUILD,
    started: [
      summaryFor({ name: 'Visual Studio Code', applicationId: 'vsc-id', startedAt: t0 }),
      summaryFor({ name: 'Spotify', applicationId: 'spotify-id', startedAt: t0 }),
    ],
    ended: [],
    timestamp: t0,
  });

  // But wait — only PLAYING is tracked by default. Both summaries default
  // to type=playing in our test helper, so both should produce sessions.
  const open = await AppSession.find({
    discordUserId: USER_A,
    endedAt: null,
  }).lean();
  check('concurrent: 2 open sessions', open.length === 2);

  // Close just VSC
  const t1 = new Date(t0.getTime() + 30 * 60 * 1000);
  await tracker.handleDiff({
    discordUserId: USER_A,
    guildId: GUILD,
    started: [],
    ended: [summaryFor({ name: 'Visual Studio Code', applicationId: 'vsc-id', startedAt: t0 })],
    timestamp: t1,
  });

  const vsc = await AppSession.findOne({
    discordUserId: USER_A,
    applicationKey: 'app:vsc-id',
  }).lean();
  check('concurrent: VSC closed', vsc?.endedAt instanceof Date);
  check('concurrent: VSC duration = 30 min', vsc?.durationMs === 30 * 60 * 1000);

  const spotify = await AppSession.findOne({
    discordUserId: USER_A,
    applicationKey: 'app:spotify-id',
  }).lean();
  check('concurrent: Spotify STILL open', spotify?.endedAt === null);

  const vscRecord = await AppActivityRecord.findOne({
    discordUserId: USER_A,
    applicationKey: 'app:vsc-id',
  }).lean();
  const spotifyRecord = await AppActivityRecord.findOne({
    discordUserId: USER_A,
    applicationKey: 'app:spotify-id',
  }).lean();
  check('concurrent: VSC isCurrentlyActive=false', vscRecord?.isCurrentlyActive === false);
  check(
    'concurrent: Spotify isCurrentlyActive=true (still open)',
    spotifyRecord?.isCurrentlyActive === true,
  );
}

// ─── Dedup on restart: same start event twice should not duplicate ───────────

async function dedupTests() {
  logger.info('--- Dedup on restart: same `started` event twice ---');
  await clearTestData();
  await seedMonitoringRow(USER_A);

  const tracker = new AppSessionTracker({ options: DEFAULT_SESSION_OPTIONS });
  const t0 = new Date('2026-06-10T13:00:00Z');
  const t1 = new Date(t0.getTime() + 10 * 60 * 1000); // bot restart 10 min later

  // Initial launch
  await tracker.handleDiff({
    discordUserId: USER_A,
    guildId: GUILD,
    started: [summaryFor({ name: 'Genshin Impact', applicationId: 'gi-id', startedAt: t0 })],
    ended: [],
    timestamp: t0,
  });

  // Simulated bot restart — re-emits "started" without an intervening close
  await tracker.handleDiff({
    discordUserId: USER_A,
    guildId: GUILD,
    started: [summaryFor({ name: 'Genshin Impact', applicationId: 'gi-id', startedAt: t0 })],
    ended: [],
    timestamp: t1,
  });

  const sessions = await AppSession.find({
    discordUserId: USER_A,
    applicationKey: 'app:gi-id',
  }).lean();
  check('dedup: only 1 session row exists', sessions.length === 1);
  check('dedup: session is still open', sessions[0]?.endedAt === null);
  check(
    'dedup: lastSeenAt was refreshed to t1',
    sessions[0]?.lastSeenAt instanceof Date && sessions[0].lastSeenAt.getTime() === t1.getTime(),
  );

  const record = await AppActivityRecord.findOne({
    discordUserId: USER_A,
    applicationKey: 'app:gi-id',
  }).lean();
  check('dedup: aggregate.sessionCount STILL = 1 (not re-incremented)', record?.sessionCount === 1);

  // dedupOpen=false should produce a duplicate row instead
  await clearTestData();
  await seedMonitoringRow(USER_A);
  const noDedup = new AppSessionTracker({
    options: { ...DEFAULT_SESSION_OPTIONS, dedupOpen: false },
  });
  await noDedup.handleDiff({
    discordUserId: USER_A,
    guildId: GUILD,
    started: [summaryFor({ name: 'X', applicationId: 'x-id', startedAt: t0 })],
    ended: [],
    timestamp: t0,
  });
  await noDedup.handleDiff({
    discordUserId: USER_A,
    guildId: GUILD,
    started: [summaryFor({ name: 'X', applicationId: 'x-id', startedAt: t0 })],
    ended: [],
    timestamp: t1,
  });
  const noDedupSessions = await AppSession.find({
    discordUserId: USER_A,
    applicationKey: 'app:x-id',
  }).lean();
  check('dedupOpen=false: 2 separate sessions created', noDedupSessions.length === 2);
}

// ─── Type filter: STREAMING / LISTENING / WATCHING / COMPETING ignored by default ─

async function typeFilterTests() {
  logger.info('--- Type filter: non-PLAYING ignored by default ---');
  await clearTestData();
  await seedMonitoringRow(USER_A);

  const tracker = new AppSessionTracker({ options: DEFAULT_SESSION_OPTIONS });

  await tracker.handleDiff({
    discordUserId: USER_A,
    guildId: GUILD,
    started: [
      summaryFor({ type: 'streaming', name: 'Twitch', applicationId: 'twitch-id' }),
      summaryFor({ type: 'listening', name: 'Spotify', applicationId: 'spotify-id' }),
      summaryFor({ type: 'watching', name: 'Netflix' }),
      summaryFor({ type: 'competing', name: 'Chess Tournament' }),
    ],
    ended: [],
    timestamp: new Date(),
  });

  const count = await AppSession.countDocuments({ discordUserId: USER_A });
  check('filter: 0 sessions created for non-PLAYING types', count === 0);

  // Opt in to streaming + listening
  const optedIn = new AppSessionTracker({
    options: { ...DEFAULT_SESSION_OPTIONS, trackTypes: ['playing', 'streaming', 'listening'] },
  });
  await optedIn.handleDiff({
    discordUserId: USER_A,
    guildId: GUILD,
    started: [
      summaryFor({ type: 'streaming', name: 'Twitch', applicationId: 'twitch-id' }),
      summaryFor({ type: 'listening', name: 'Spotify', applicationId: 'spotify-id' }),
      summaryFor({ type: 'watching', name: 'Netflix' }), // still off
    ],
    ended: [],
    timestamp: new Date(),
  });
  const after = await AppSession.find({ discordUserId: USER_A }).lean();
  check('filter: opted-in types create sessions', after.length === 2);
  const types = new Set(after.map((s) => s.activityType));
  check(
    'filter: only streaming+listening (not watching)',
    types.has('streaming') && types.has('listening') && !types.has('watching'),
  );

  // Disabled wholesale
  await clearTestData();
  await seedMonitoringRow(USER_A);
  const disabled = new AppSessionTracker({
    options: { ...DEFAULT_SESSION_OPTIONS, enabled: false },
  });
  const disabledResult = await disabled.handleDiff({
    discordUserId: USER_A,
    guildId: GUILD,
    started: [summaryFor({ name: 'X', applicationId: 'x-id' })],
    ended: [],
    timestamp: new Date(),
  });
  check('filter: enabled=false returns null', disabledResult === null);
  const noRows = await AppSession.countDocuments({ discordUserId: USER_A });
  check('filter: enabled=false writes nothing', noRows === 0);
}

// ─── Close without matching open: graceful no-op ─────────────────────────────

async function orphanCloseTests() {
  logger.info('--- Close without matching open is a graceful no-op ---');
  await clearTestData();
  await seedMonitoringRow(USER_A);

  const tracker = new AppSessionTracker({ options: DEFAULT_SESSION_OPTIONS });
  await tracker.handleDiff({
    discordUserId: USER_A,
    guildId: GUILD,
    started: [],
    ended: [summaryFor({ name: 'Ghost', applicationId: 'ghost-id' })],
    timestamp: new Date(),
  });
  const sessions = await AppSession.countDocuments({ discordUserId: USER_A });
  const records = await AppActivityRecord.countDocuments({ discordUserId: USER_A });
  check('orphan close: 0 session rows created', sessions === 0);
  check('orphan close: 0 aggregate rows created', records === 0);
}

// ─── Integration: full pipeline via PresenceTracker.handle ──────────────────

async function integrationTests() {
  logger.info('--- Full pipeline: PresenceTracker.handle → activity → app sessions ---');
  await clearTestData();
  await seedMonitoringRow(USER_A);
  await seedMonitoringRow(USER_B);

  const tracker = new PresenceTracker({
    options: { enabled: true, trackAllUsers: false, includeBots: false, monitoredCacheTtlMs: 0 },
    idleTimerOptions: { enabled: false },
    reminderOptions: { enabled: false, repeatIntervalMs: 0, maxPerSession: 1 },
    activityOptions: DEFAULT_ACTIVITY_OPTIONS,
    activityTracker: new ActivityTracker({
      options: DEFAULT_ACTIVITY_OPTIONS,
      appSessionOptions: DEFAULT_SESSION_OPTIONS,
    }),
  });

  // launchAt is set in the past so the close (which uses real Date.now())
  // produces a positive, predictable durationMs. PresenceTracker.handle()
  // does NOT accept an injected clock, so we anchor the duration via the
  // Discord-side timestamp instead.
  const APPROX_SESSION_MS = 45 * 60 * 1000;
  const launchAt = new Date(Date.now() - APPROX_SESSION_MS);

  // User A launches Hollow Knight
  await tracker.handle(
    presenceFor({ userId: USER_A, guildId: GUILD, activities: [] }),
    presenceFor({
      userId: USER_A,
      guildId: GUILD,
      activities: [
        fakeActivity({
          type: ActivityType.Playing,
          name: 'Hollow Knight',
          applicationId: 'hk-id',
          startedAt: launchAt,
        }),
      ],
    }),
  );
  const sessionA = await AppSession.findOne({
    discordUserId: USER_A,
    applicationKey: 'app:hk-id',
  }).lean();
  check('integration: USER_A session row created via pipeline', !!sessionA);
  check(
    'integration: session.startedAt = Discord-launched-at',
    sessionA?.startedAt instanceof Date && sessionA.startedAt.getTime() === launchAt.getTime(),
  );

  // User A close: presence goes from playing-HK to empty activities
  await tracker.handle(
    presenceFor({
      userId: USER_A,
      guildId: GUILD,
      activities: [
        fakeActivity({
          type: ActivityType.Playing,
          name: 'Hollow Knight',
          applicationId: 'hk-id',
          startedAt: launchAt,
        }),
      ],
    }),
    presenceFor({ userId: USER_A, guildId: GUILD, activities: [] }),
  );
  // Allow the writes batched in allSettled to settle.
  await new Promise((r) => setTimeout(r, 50));
  const sessionAClosed = await AppSession.findOne({
    discordUserId: USER_A,
    applicationKey: 'app:hk-id',
  }).lean();
  check(
    'integration: session closed by pipeline (endedAt set)',
    sessionAClosed?.endedAt instanceof Date,
  );
  // Tolerance window: we use real Date.now() so we can't assert exact
  // equality with 45min. Anything within 30s of the target is correct
  // — anything outside means the duration calculation is broken.
  const TOLERANCE_MS = 30_000;
  check(
    `integration: session.durationMs ≈ 45 min (±${TOLERANCE_MS / 1000}s)`,
    typeof sessionAClosed?.durationMs === 'number' &&
      Math.abs(sessionAClosed.durationMs - APPROX_SESSION_MS) < TOLERANCE_MS,
    { actual: sessionAClosed?.durationMs, expected: APPROX_SESSION_MS },
  );

  const recordA = await AppActivityRecord.findOne({
    discordUserId: USER_A,
    applicationKey: 'app:hk-id',
  }).lean();
  check('integration: aggregate.sessionCount=1', recordA?.sessionCount === 1);
  check(
    `integration: aggregate.totalDurationMs ≈ 45 min (±${TOLERANCE_MS / 1000}s)`,
    typeof recordA?.totalDurationMs === 'number' &&
      Math.abs(recordA.totalDurationMs - APPROX_SESSION_MS) < TOLERANCE_MS,
  );
  check(
    'integration: aggregate.isCurrentlyActive=false after close',
    recordA?.isCurrentlyActive === false,
  );

  // User B opens Streaming (not in default trackTypes) → activity row but NO session row
  await tracker.handle(
    presenceFor({ userId: USER_B, guildId: GUILD, activities: [] }),
    presenceFor({
      userId: USER_B,
      guildId: GUILD,
      activities: [
        fakeActivity({
          type: ActivityType.Streaming,
          name: 'Twitch',
          url: 'https://twitch.tv/user_b',
        }),
      ],
    }),
  );
  await new Promise((r) => setTimeout(r, 50));
  const activityRowB = await ActivityLog.findOne({
    discordUserId: USER_B,
    activityType: 'activity_started',
  }).lean();
  check('integration: USER_B activity_started row IS written', !!activityRowB);
  const sessionRowB = await AppSession.countDocuments({ discordUserId: USER_B });
  check(
    'integration: USER_B has 0 app_sessions (streaming filtered out by default)',
    sessionRowB === 0,
  );

  // Unmonitored user: no activity rows, no sessions
  await tracker.handle(
    presenceFor({ userId: UNMONITORED, guildId: GUILD, activities: [] }),
    presenceFor({
      userId: UNMONITORED,
      guildId: GUILD,
      activities: [
        fakeActivity({ type: ActivityType.Playing, name: 'Anything', applicationId: 'any-id' }),
      ],
    }),
  );
  await new Promise((r) => setTimeout(r, 50));
  const orphanSessions = await AppSession.countDocuments({ discordUserId: UNMONITORED });
  check('integration: unmonitored user has 0 sessions', orphanSessions === 0);

  tracker.dispose();
}

async function main() {
  await connectDatabase();
  try {
    await unitTests();
    await lifecycleTests();
    await multiSessionTests();
    await concurrentAppsTests();
    await dedupTests();
    await typeFilterTests();
    await orphanCloseTests();
    await integrationTests();
  } finally {
    try {
      await clearTestData();
    } catch (cleanupError) {
      logger.warn('Cleanup failed (non-fatal)', cleanupError);
    }
    await mongoose.connection.close();
    await disconnectDatabase();
  }
  logger.info(`\n--- App Session Tracker Tests Summary ---`);
  logger.info(`  passed: ${passed}`);
  logger.info(`  failed: ${failed}`);
  if (failed > 0) process.exit(1);
}

main().catch(async (error) => {
  logger.error('test-app-session-tracker crashed', error);
  try {
    await disconnectDatabase();
  } catch {
    // ignore
  }
  process.exit(1);
});
