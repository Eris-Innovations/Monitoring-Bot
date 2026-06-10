import { ActivityType } from 'discord.js';
import { connectDatabase, disconnectDatabase, mongoose } from '../src/database/index.js';
import { ActivityLog, UserMonitoring } from '../src/database/models/index.js';
import {
  ACTIVITY_TYPE_NAMES,
  ActivityTracker,
  classifyActivityType,
  diffActivities,
  makeActivityKey,
  summarizeActivity,
} from '../src/services/activityTracker.js';
import { PresenceTracker } from '../src/services/presenceTracker.js';
import { logger } from '../src/utils/logger.js';

const GUILD = '666666666666666666';
const USER_A = 'c00000000000000001';
const USER_B = 'c00000000000000002';
const BOT_USER = 'c00000000000000003';
const UNMONITORED = 'c00000000000000004';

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

const DEFAULT_OPTIONS = {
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

// Build a fake discord.js Activity object for fixtures.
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

// A presence object — only the fields PresenceTracker / ActivityTracker care about.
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
}

// ─── Pure helper tests ───────────────────────────────────────────────────────

async function unitTests() {
  logger.info('--- classifyActivityType / ACTIVITY_TYPE_NAMES ---');
  check('Playing -> "playing"', classifyActivityType(ActivityType.Playing) === 'playing');
  check('Streaming -> "streaming"', classifyActivityType(ActivityType.Streaming) === 'streaming');
  check('Listening -> "listening"', classifyActivityType(ActivityType.Listening) === 'listening');
  check('Watching -> "watching"', classifyActivityType(ActivityType.Watching) === 'watching');
  check('Custom -> "custom"', classifyActivityType(ActivityType.Custom) === 'custom');
  check('Competing -> "competing"', classifyActivityType(ActivityType.Competing) === 'competing');
  check('unknown int -> null', classifyActivityType(999) === null);
  check('undefined -> null', classifyActivityType(undefined) === null);

  // ACTIVITY_TYPE_NAMES is exported for downstream tooling — sanity check it's frozen.
  check(
    'ACTIVITY_TYPE_NAMES is immutable',
    (() => {
      try {
        ACTIVITY_TYPE_NAMES[ActivityType.Playing] = 'pwned';
      } catch {
        return true;
      }
      return ACTIVITY_TYPE_NAMES[ActivityType.Playing] === 'playing';
    })(),
  );

  logger.info('--- makeActivityKey ---');
  check(
    'applicationId wins over name',
    makeActivityKey({
      type: ActivityType.Playing,
      name: 'LoL',
      applicationId: '401518684763586560',
    }) === 'app:401518684763586560',
  );
  check(
    'falls back to type:name when no applicationId',
    makeActivityKey({ type: ActivityType.Playing, name: 'VS Code' }) === 'playing:VS Code',
  );
  check('null returns null', makeActivityKey(null) === null);

  logger.info('--- summarizeActivity ---');
  const seenAt = new Date('2026-06-10T10:00:00Z');
  const s = summarizeActivity(
    fakeActivity({
      type: ActivityType.Streaming,
      name: 'Twitch Stream',
      applicationId: '123',
      details: 'Speedrunning Hollow Knight',
      state: 'Any% No Major Glitches',
      url: 'https://twitch.tv/example',
      startedAt: new Date('2026-06-10T09:30:00Z'),
    }),
    { maxStringLength: 256, seenAt },
  );
  check('summarize: type=streaming', s?.type === 'streaming');
  check('summarize: key uses applicationId', s?.key === 'app:123');
  check('summarize: name preserved', s?.name === 'Twitch Stream');
  check('summarize: details preserved', s?.details === 'Speedrunning Hollow Knight');
  check('summarize: url preserved', s?.url === 'https://twitch.tv/example');
  check('summarize: startedAt is a Date', s?.startedAt instanceof Date);
  check('summarize: seenAt = passed value', s?.seenAt === seenAt);

  // Truncation — name exceeds max
  const long = summarizeActivity(
    fakeActivity({ type: ActivityType.Playing, name: 'x'.repeat(500) }),
    { maxStringLength: 50, seenAt },
  );
  check('summarize: long name truncated to maxStringLength', long?.name?.length === 50);

  // Unknown activity type
  const weird = summarizeActivity(fakeActivity({ type: 99, name: 'mystery' }), { seenAt });
  check('summarize: unknown type returns null', weird === null);

  logger.info('--- diffActivities ---');
  const old = [
    fakeActivity({ type: ActivityType.Playing, name: 'LoL', applicationId: 'lol-id' }),
    fakeActivity({ type: ActivityType.Listening, name: 'Spotify', applicationId: 'spotify-id' }),
  ];
  const next = [
    fakeActivity({ type: ActivityType.Listening, name: 'Spotify', applicationId: 'spotify-id' }),
    fakeActivity({ type: ActivityType.Watching, name: 'Netflix' }),
  ];
  const d = diffActivities(old, next);
  check(
    'diff: started has Watching',
    d.started.length === 1 && d.started[0].type === 'watching' && d.started[0].name === 'Netflix',
  );
  check(
    'diff: ended has LoL',
    d.ended.length === 1 && d.ended[0].type === 'playing' && d.ended[0].name === 'LoL',
  );
  check(
    'diff: unchanged Spotify not in started or ended',
    !d.started.some((x) => x.name === 'Spotify') && !d.ended.some((x) => x.name === 'Spotify'),
  );
  check(
    'diff: current snapshot reflects new state (Spotify + Netflix)',
    d.current.length === 2 &&
      d.current.some((x) => x.name === 'Spotify') &&
      d.current.some((x) => x.name === 'Netflix'),
  );

  // Edge cases
  const allStarted = diffActivities([], next);
  check(
    'diff: empty old -> all started',
    allStarted.started.length === 2 && allStarted.ended.length === 0,
  );
  const allEnded = diffActivities(old, []);
  check(
    'diff: empty new -> all ended',
    allEnded.ended.length === 2 && allEnded.started.length === 0,
  );
  const noChange = diffActivities(old, old);
  check(
    'diff: identical -> empty diffs',
    noChange.started.length === 0 && noChange.ended.length === 0,
  );
  const fromNothing = diffActivities(null, undefined);
  check(
    'diff: null/undefined inputs -> all empty',
    fromNothing.started.length === 0 && fromNothing.ended.length === 0,
  );
}

// ─── ActivityTracker direct tests (against MongoDB) ──────────────────────────

async function trackerDirectTests() {
  logger.info('--- ActivityTracker against MongoDB (no PresenceTracker shell) ---');
  await clearTestData();
  await seedMonitoringRow(USER_A);

  const tracker = new ActivityTracker({ options: DEFAULT_OPTIONS });

  // 1. Start a single PLAYING activity
  const t1 = new Date();
  const r1 = await tracker.handle({
    discordUserId: USER_A,
    guildId: GUILD,
    isBot: false,
    oldPresence: { activities: [] },
    newPresence: {
      activities: [
        fakeActivity({
          type: ActivityType.Playing,
          name: 'League of Legends',
          applicationId: 'lol-app-id',
          details: 'In Game',
          startedAt: new Date(t1.getTime() - 60_000),
        }),
      ],
    },
    timestamp: t1,
  });
  check('handle #1: returned started/ended/current', !!r1);
  check('handle #1: 1 started, 0 ended', r1.started.length === 1 && r1.ended.length === 0);

  const startedRow = await ActivityLog.findOne({
    discordUserId: USER_A,
    activityType: 'activity_started',
  })
    .sort({ createdAt: -1 })
    .lean();
  check('row: activity_started written', !!startedRow);
  check('row: metadata.activityKind=playing', startedRow?.metadata?.activityKind === 'playing');
  check('row: metadata.name=LoL', startedRow?.metadata?.name === 'League of Legends');
  check('row: metadata.applicationId set', startedRow?.metadata?.applicationId === 'lol-app-id');

  const monitoring1 = await UserMonitoring.findOne({
    discordUserId: USER_A,
    guildId: GUILD,
  }).lean();
  check('monitoring: currentActivities has 1 entry', monitoring1?.currentActivities?.length === 1);
  check(
    'monitoring: currentActivities[0].type=playing',
    monitoring1?.currentActivities?.[0]?.type === 'playing',
  );
  check('monitoring: activityCounts.playing === 1', monitoring1?.activityCounts?.playing === 1);
  check('monitoring: lastActivityType=playing', monitoring1?.lastActivityType === 'playing');
  check(
    'monitoring: lastActivityName=League of Legends',
    monitoring1?.lastActivityName === 'League of Legends',
  );
  check(
    'monitoring: lastActivityStartedAt is a Date',
    monitoring1?.lastActivityStartedAt instanceof Date,
  );

  // 2. Add a STREAMING activity (keep LoL) — should only start streaming
  const t2 = new Date(t1.getTime() + 1000);
  await tracker.handle({
    discordUserId: USER_A,
    guildId: GUILD,
    isBot: false,
    oldPresence: {
      activities: [
        fakeActivity({
          type: ActivityType.Playing,
          name: 'League of Legends',
          applicationId: 'lol-app-id',
        }),
      ],
    },
    newPresence: {
      activities: [
        fakeActivity({
          type: ActivityType.Playing,
          name: 'League of Legends',
          applicationId: 'lol-app-id',
        }),
        fakeActivity({
          type: ActivityType.Streaming,
          name: 'Twitch',
          url: 'https://twitch.tv/me',
          startedAt: t2,
        }),
      ],
    },
    timestamp: t2,
  });
  const monitoring2 = await UserMonitoring.findOne({
    discordUserId: USER_A,
    guildId: GUILD,
  }).lean();
  check(
    'after streaming start: 2 current activities',
    monitoring2?.currentActivities?.length === 2,
  );
  check(
    'after streaming start: activityCounts.streaming === 1',
    monitoring2?.activityCounts?.streaming === 1,
  );
  check(
    'after streaming start: activityCounts.playing STILL 1 (not re-incremented)',
    monitoring2?.activityCounts?.playing === 1,
  );

  const streamingRows = await ActivityLog.countDocuments({
    discordUserId: USER_A,
    activityType: 'activity_started',
    'metadata.activityKind': 'streaming',
  });
  check('row: 1 streaming activity_started row', streamingRows === 1);

  // 3. End the LoL activity (keep streaming)
  const t3 = new Date(t2.getTime() + 30_000);
  await tracker.handle({
    discordUserId: USER_A,
    guildId: GUILD,
    isBot: false,
    oldPresence: {
      activities: [
        fakeActivity({
          type: ActivityType.Playing,
          name: 'League of Legends',
          applicationId: 'lol-app-id',
          startedAt: new Date(t1.getTime() - 60_000),
        }),
        fakeActivity({ type: ActivityType.Streaming, name: 'Twitch', url: 'https://twitch.tv/me' }),
      ],
    },
    newPresence: {
      activities: [
        fakeActivity({ type: ActivityType.Streaming, name: 'Twitch', url: 'https://twitch.tv/me' }),
      ],
    },
    timestamp: t3,
  });
  const endedRow = await ActivityLog.findOne({
    discordUserId: USER_A,
    activityType: 'activity_ended',
  })
    .sort({ createdAt: -1 })
    .lean();
  check('row: activity_ended written for LoL', endedRow?.metadata?.name === 'League of Legends');
  check(
    'row: ended metadata.durationMs > 0',
    typeof endedRow?.metadata?.durationMs === 'number' && endedRow.metadata.durationMs > 0,
  );

  const monitoring3 = await UserMonitoring.findOne({
    discordUserId: USER_A,
    guildId: GUILD,
  }).lean();
  check(
    'after LoL end: currentActivities now just Twitch',
    monitoring3?.currentActivities?.length === 1 &&
      monitoring3.currentActivities[0].type === 'streaming',
  );
  check('after LoL end: lastActivityEndedAt set', monitoring3?.lastActivityEndedAt instanceof Date);
}

// ─── All 5 AC types: each must be detected ───────────────────────────────────

async function allFiveTypesTests() {
  logger.info('--- AC coverage: each of the 5 activity types is detected ---');
  await clearTestData();
  await seedMonitoringRow(USER_B);

  const tracker = new ActivityTracker({ options: DEFAULT_OPTIONS });

  const testCases = [
    {
      type: ActivityType.Playing,
      kind: 'playing',
      name: 'Counter-Strike 2',
      applicationId: 'cs2-id',
    },
    {
      type: ActivityType.Streaming,
      kind: 'streaming',
      name: 'YouTube Live',
      url: 'https://youtube.com/live/x',
    },
    {
      type: ActivityType.Listening,
      kind: 'listening',
      name: 'Spotify',
      applicationId: 'spotify-id',
    },
    { type: ActivityType.Watching, kind: 'watching', name: 'Netflix' },
    { type: ActivityType.Competing, kind: 'competing', name: 'Chess Tournament' },
  ];

  let prevActs = [];
  for (const tc of testCases) {
    const newAct = fakeActivity({
      type: tc.type,
      name: tc.name,
      applicationId: tc.applicationId,
      url: tc.url,
    });
    const newActs = [...prevActs, newAct];
    await tracker.handle({
      discordUserId: USER_B,
      guildId: GUILD,
      isBot: false,
      oldPresence: { activities: prevActs },
      newPresence: { activities: newActs },
      timestamp: new Date(),
    });
    prevActs = newActs;

    const row = await ActivityLog.findOne({
      discordUserId: USER_B,
      activityType: 'activity_started',
      'metadata.activityKind': tc.kind,
    }).lean();
    check(`${tc.kind.toUpperCase()}: activity_started row written`, !!row);
    check(`${tc.kind.toUpperCase()}: metadata.name="${tc.name}"`, row?.metadata?.name === tc.name);
  }

  const monitoring = await UserMonitoring.findOne({ discordUserId: USER_B, guildId: GUILD }).lean();
  for (const tc of testCases) {
    check(`activityCounts.${tc.kind} === 1`, monitoring?.activityCounts?.[tc.kind] === 1, {
      activityCounts: monitoring?.activityCounts,
    });
  }
  check(`currentActivities has all 5 types`, monitoring?.currentActivities?.length === 5, {
    currentActivities: monitoring?.currentActivities?.map((c) => c.type),
  });
}

// ─── Filter behavior tests ───────────────────────────────────────────────────

async function filterTests() {
  logger.info('--- Filters: CUSTOM ignored, per-type disable, bot skip ---');
  await clearTestData();
  await seedMonitoringRow(USER_A);
  await seedMonitoringRow(BOT_USER, true);

  // CUSTOM is OFF by default — should not produce an activity_started
  const tracker = new ActivityTracker({ options: DEFAULT_OPTIONS });
  await tracker.handle({
    discordUserId: USER_A,
    guildId: GUILD,
    isBot: false,
    oldPresence: { activities: [] },
    newPresence: {
      activities: [fakeActivity({ type: ActivityType.Custom, name: 'Just chilling :)' })],
    },
  });
  const customCount = await ActivityLog.countDocuments({
    discordUserId: USER_A,
    activityType: 'activity_started',
  });
  check('CUSTOM activity NOT logged when trackCustom=false', customCount === 0);

  // Per-type disable: trackPlaying=false drops PLAYING events
  await ActivityLog.deleteMany({ guildId: GUILD });
  const noPlaying = new ActivityTracker({
    options: { ...DEFAULT_OPTIONS, trackPlaying: false },
  });
  await noPlaying.handle({
    discordUserId: USER_A,
    guildId: GUILD,
    isBot: false,
    oldPresence: { activities: [] },
    newPresence: {
      activities: [
        fakeActivity({ type: ActivityType.Playing, name: 'Minecraft' }),
        fakeActivity({
          type: ActivityType.Listening,
          name: 'Spotify',
          applicationId: 'spotify-id',
        }),
      ],
    },
  });
  const playingRows = await ActivityLog.countDocuments({
    discordUserId: USER_A,
    activityType: 'activity_started',
    'metadata.activityKind': 'playing',
  });
  const listeningRows = await ActivityLog.countDocuments({
    discordUserId: USER_A,
    activityType: 'activity_started',
    'metadata.activityKind': 'listening',
  });
  check('trackPlaying=false drops PLAYING rows', playingRows === 0);
  check('trackPlaying=false still admits LISTENING rows', listeningRows === 1);

  // Bot user with includeBots=false → entirely skipped
  await ActivityLog.deleteMany({ guildId: GUILD });
  await tracker.handle({
    discordUserId: BOT_USER,
    guildId: GUILD,
    isBot: true,
    oldPresence: { activities: [] },
    newPresence: {
      activities: [fakeActivity({ type: ActivityType.Playing, name: 'BotGame' })],
    },
  });
  const botRows = await ActivityLog.countDocuments({ discordUserId: BOT_USER });
  check('bot user with includeBots=false → no rows', botRows === 0);

  // Bot user with includeBots=true → tracked
  const botTracker = new ActivityTracker({
    options: { ...DEFAULT_OPTIONS, includeBots: true },
  });
  // Seed the bot's monitoring row too (filter is on the tracker, not the DB).
  await botTracker.handle({
    discordUserId: BOT_USER,
    guildId: GUILD,
    isBot: true,
    oldPresence: { activities: [] },
    newPresence: {
      activities: [fakeActivity({ type: ActivityType.Playing, name: 'BotGame' })],
    },
  });
  const botRowsWithFlag = await ActivityLog.countDocuments({
    discordUserId: BOT_USER,
    activityType: 'activity_started',
  });
  check('bot user with includeBots=true → row written', botRowsWithFlag === 1);

  // Tracker disabled
  await ActivityLog.deleteMany({ guildId: GUILD });
  const disabled = new ActivityTracker({ options: { ...DEFAULT_OPTIONS, enabled: false } });
  const result = await disabled.handle({
    discordUserId: USER_A,
    guildId: GUILD,
    isBot: false,
    oldPresence: { activities: [] },
    newPresence: {
      activities: [fakeActivity({ type: ActivityType.Playing, name: 'X' })],
    },
  });
  check('tracker enabled=false → returns null', result === null);
  const noRows = await ActivityLog.countDocuments({ discordUserId: USER_A });
  check('tracker enabled=false → no rows written', noRows === 0);
}

// ─── Integration with PresenceTracker (activity-only changes propagate) ──────

async function presenceIntegrationTests() {
  logger.info('--- PresenceTracker integration: activity-only changes propagate ---');
  await clearTestData();
  await seedMonitoringRow(USER_A);

  const tracker = new PresenceTracker({
    options: {
      enabled: true,
      trackAllUsers: false,
      includeBots: false,
      monitoredCacheTtlMs: 0,
    },
    idleTimerOptions: { enabled: false },
    reminderOptions: { enabled: false, repeatIntervalMs: 0, maxPerSession: 1 },
    activityOptions: DEFAULT_OPTIONS,
  });

  // 1. Activity-only change: status stays online, user starts a game.
  // This is the regression that buildTransition would have skipped.
  await tracker.handle(
    presenceFor({ userId: USER_A, guildId: GUILD, status: 'online', activities: [] }),
    presenceFor({
      userId: USER_A,
      guildId: GUILD,
      status: 'online',
      activities: [
        fakeActivity({ type: ActivityType.Playing, name: 'Hollow Knight', applicationId: 'hk-id' }),
      ],
    }),
  );
  const started = await ActivityLog.findOne({
    discordUserId: USER_A,
    activityType: 'activity_started',
  }).lean();
  check('activity-only change (status unchanged): activity_started WAS written', !!started, {
    found: !!started,
  });
  check(
    "no presence_update row written (status didn't change)",
    (await ActivityLog.countDocuments({
      discordUserId: USER_A,
      activityType: 'presence_update',
    })) === 0,
  );

  // 2. Combined change: status online -> idle AND new activity. Both paths fire.
  await tracker.handle(
    presenceFor({
      userId: USER_A,
      guildId: GUILD,
      status: 'online',
      activities: [
        fakeActivity({ type: ActivityType.Playing, name: 'Hollow Knight', applicationId: 'hk-id' }),
      ],
    }),
    presenceFor({
      userId: USER_A,
      guildId: GUILD,
      status: 'idle',
      activities: [
        fakeActivity({ type: ActivityType.Playing, name: 'Hollow Knight', applicationId: 'hk-id' }),
        fakeActivity({
          type: ActivityType.Listening,
          name: 'Spotify',
          applicationId: 'spotify-id',
        }),
      ],
    }),
  );
  const presenceRows = await ActivityLog.countDocuments({
    discordUserId: USER_A,
    activityType: 'presence_update',
  });
  const startedRows = await ActivityLog.countDocuments({
    discordUserId: USER_A,
    activityType: 'activity_started',
  });
  check('combined: presence_update row written', presenceRows === 1);
  check('combined: 2 activity_started rows total (HK then Spotify)', startedRows === 2);

  // monitoring row reflects both updates
  const monitoring = await UserMonitoring.findOne({
    discordUserId: USER_A,
    guildId: GUILD,
  }).lean();
  check('monitoring: currentStatus=idle', monitoring?.currentStatus === 'idle');
  check(
    'monitoring: currentActivities has both HK + Spotify',
    monitoring?.currentActivities?.length === 2,
  );

  // 3. Unmonitored user: full skip (no activity, no presence)
  await tracker.handle(
    presenceFor({ userId: UNMONITORED, guildId: GUILD, status: 'online', activities: [] }),
    presenceFor({
      userId: UNMONITORED,
      guildId: GUILD,
      status: 'online',
      activities: [fakeActivity({ type: ActivityType.Playing, name: 'Anything' })],
    }),
  );
  const unmonitoredCount = await ActivityLog.countDocuments({ discordUserId: UNMONITORED });
  check('unmonitored user: 0 rows written', unmonitoredCount === 0);

  tracker.dispose();
}

async function main() {
  await connectDatabase();
  try {
    await unitTests();
    await trackerDirectTests();
    await allFiveTypesTests();
    await filterTests();
    await presenceIntegrationTests();
  } finally {
    try {
      await clearTestData();
    } catch (cleanupError) {
      logger.warn('Cleanup failed (non-fatal)', cleanupError);
    }
    await mongoose.connection.close();
    await disconnectDatabase();
  }
  logger.info(`\n--- Activity Tracker Tests Summary ---`);
  logger.info(`  passed: ${passed}`);
  logger.info(`  failed: ${failed}`);
  if (failed > 0) process.exit(1);
}

main().catch(async (error) => {
  logger.error('test-activity-tracker crashed', error);
  try {
    await disconnectDatabase();
  } catch {
    // ignore
  }
  process.exit(1);
});
