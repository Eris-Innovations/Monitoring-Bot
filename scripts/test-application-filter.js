import { ActivityType } from 'discord.js';
import { connectDatabase, disconnectDatabase, mongoose } from '../src/database/index.js';
import {
  ActivityLog,
  AppActivityRecord,
  AppSession,
  UserMonitoring,
} from '../src/database/models/index.js';
import { ActivityTracker } from '../src/services/activityTracker.js';
import {
  APP_FILTER_MODES,
  isApplicationAllowed,
  loadFilterFromOptions,
  normalizeFilterEntry,
} from '../src/services/applicationFilter.js';
import { logger } from '../src/utils/logger.js';

const GUILD = '888888888888888888';
const USER = 'e00000000000000001';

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

const ACTIVITY_OPTIONS = {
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

const SESSION_OPTIONS = {
  enabled: true,
  trackTypes: ['playing'],
  dedupOpen: true,
  autocloseStaleMs: 0,
};

// A compact summary matching what `summarizeActivity` produces in DAM-11.
function summaryFor({ type = 'playing', name, applicationId = null }) {
  return {
    type,
    key: applicationId ? `app:${applicationId}` : `${type}:${name}`,
    name,
    applicationId,
    details: null,
    state: null,
    url: null,
    startedAt: null,
    seenAt: new Date(),
  };
}

function fakeActivity({ type, name, applicationId = null }) {
  return {
    type,
    name,
    applicationId,
    details: null,
    state: null,
    url: null,
    timestamps: null,
    createdTimestamp: Date.now(),
  };
}

async function seedMonitoringRow() {
  await UserMonitoring.updateOne(
    { discordUserId: USER, guildId: GUILD },
    {
      $set: {
        discordUserId: USER,
        guildId: GUILD,
        monitoringEnabled: true,
        monitoringLevel: 'medium',
        isBot: false,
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
  logger.info('--- APP_FILTER_MODES + normalizeFilterEntry ---');
  check(
    'APP_FILTER_MODES has exactly the 4 modes',
    APP_FILTER_MODES.length === 4 &&
      APP_FILTER_MODES.includes('all') &&
      APP_FILTER_MODES.includes('game-only') &&
      APP_FILTER_MODES.includes('allowlist') &&
      APP_FILTER_MODES.includes('blocklist'),
  );
  check('APP_FILTER_MODES is immutable (frozen)', Object.isFrozen(APP_FILTER_MODES));
  check(
    'normalizeFilterEntry trims + lowercases',
    normalizeFilterEntry('  Spotify  ') === 'spotify',
  );
  check('normalizeFilterEntry null → null', normalizeFilterEntry(null) === null);
  check('normalizeFilterEntry "" → null', normalizeFilterEntry('') === null);
  check('normalizeFilterEntry "  " → null', normalizeFilterEntry('   ') === null);

  logger.info('--- loadFilterFromOptions ---');
  const filterAll = loadFilterFromOptions({ mode: 'all' });
  check('mode "all" preserved', filterAll.mode === 'all');
  check(
    'empty lists default to empty Sets',
    filterAll.allowlist.size === 0 && filterAll.blocklist.size === 0,
  );

  const filterAllow = loadFilterFromOptions({
    mode: 'allowlist',
    allowlist: ['LoL-id', 'Spotify', '  VS Code  ', '', 'lol-id'],
  });
  check(
    'allowlist Set is canonicalized (lowercased + trimmed)',
    filterAllow.allowlist.has('vs code'),
  );
  check('allowlist deduplicates (LoL-id ≡ lol-id)', filterAllow.allowlist.size === 3);
  check('allowlist drops empty strings', !filterAllow.allowlist.has(''));

  const filterInvalid = loadFilterFromOptions({ mode: 'whatever' });
  check('invalid mode falls back to "all"', filterInvalid.mode === 'all');

  logger.info('--- isApplicationAllowed: mode=all (monitor-all-apps) ---');
  const all = loadFilterFromOptions({ mode: 'all' });
  check(
    'all: playing+appId passes',
    isApplicationAllowed(summaryFor({ name: 'LoL', applicationId: 'lol-id' }), all),
  );
  check(
    'all: playing without appId passes',
    isApplicationAllowed(summaryFor({ name: 'CustomGame' }), all),
  );
  check(
    'all: listening passes',
    isApplicationAllowed(
      summaryFor({ type: 'listening', name: 'Spotify', applicationId: 'spotify-id' }),
      all,
    ),
  );
  check(
    'all: streaming passes',
    isApplicationAllowed(summaryFor({ type: 'streaming', name: 'Twitch' }), all),
  );
  check('all: null summary rejected', !isApplicationAllowed(null, all));

  logger.info('--- isApplicationAllowed: mode=game-only ---');
  const gameOnly = loadFilterFromOptions({ mode: 'game-only' });
  check(
    'game-only: PLAYING + applicationId → passes',
    isApplicationAllowed(
      summaryFor({ name: 'League of Legends', applicationId: 'lol-id' }),
      gameOnly,
    ),
  );
  check(
    'game-only: PLAYING WITHOUT applicationId → blocked',
    !isApplicationAllowed(summaryFor({ name: 'CustomGameNoRegistration' }), gameOnly),
  );
  check(
    'game-only: LISTENING with applicationId → blocked (not a game)',
    !isApplicationAllowed(
      summaryFor({ type: 'listening', name: 'Spotify', applicationId: 'spotify-id' }),
      gameOnly,
    ),
  );
  check(
    'game-only: STREAMING blocked',
    !isApplicationAllowed(summaryFor({ type: 'streaming', name: 'Twitch' }), gameOnly),
  );
  check(
    'game-only: WATCHING blocked',
    !isApplicationAllowed(summaryFor({ type: 'watching', name: 'Netflix' }), gameOnly),
  );
  check(
    'game-only: COMPETING blocked',
    !isApplicationAllowed(summaryFor({ type: 'competing', name: 'Tournament' }), gameOnly),
  );

  logger.info('--- isApplicationAllowed: mode=allowlist ---');
  const allow = loadFilterFromOptions({
    mode: 'allowlist',
    allowlist: ['lol-id', 'Spotify', 'app:hk-id'],
  });
  check(
    'allowlist: matches by applicationId',
    isApplicationAllowed(summaryFor({ name: 'LoL', applicationId: 'lol-id' }), allow),
  );
  check(
    'allowlist: matches by name (case-insensitive)',
    isApplicationAllowed(summaryFor({ type: 'listening', name: 'SPOTIFY' }), allow),
  );
  check(
    'allowlist: matches by key',
    isApplicationAllowed(summaryFor({ name: 'Hollow Knight', applicationId: 'hk-id' }), allow),
  );
  check(
    'allowlist: not in list → blocked',
    !isApplicationAllowed(summaryFor({ name: 'Random Game', applicationId: 'random-id' }), allow),
  );
  check(
    'empty allowlist → NOTHING passes (semantic correctness)',
    !isApplicationAllowed(
      summaryFor({ name: 'X', applicationId: 'x-id' }),
      loadFilterFromOptions({ mode: 'allowlist', allowlist: [] }),
    ),
  );

  logger.info('--- isApplicationAllowed: mode=blocklist ---');
  const block = loadFilterFromOptions({
    mode: 'blocklist',
    blocklist: ['spotify-id', 'Twitch'],
  });
  check(
    'blocklist: matched by applicationId → blocked',
    !isApplicationAllowed(
      summaryFor({ type: 'listening', name: 'Spotify', applicationId: 'spotify-id' }),
      block,
    ),
  );
  check(
    'blocklist: matched by name (case-insensitive) → blocked',
    !isApplicationAllowed(summaryFor({ type: 'streaming', name: 'twitch' }), block),
  );
  check(
    'blocklist: NOT in list → passes',
    isApplicationAllowed(summaryFor({ name: 'LoL', applicationId: 'lol-id' }), block),
  );
  check(
    'empty blocklist === all (everything passes)',
    isApplicationAllowed(
      summaryFor({ name: 'X', applicationId: 'x-id' }),
      loadFilterFromOptions({ mode: 'blocklist', blocklist: [] }),
    ),
  );
}

// ─── Integration through ActivityTracker (real MongoDB writes) ───────────────

function makeTracker(appFilterOptions) {
  return new ActivityTracker({
    options: ACTIVITY_OPTIONS,
    appSessionOptions: SESSION_OPTIONS,
    appFilterOptions,
  });
}

async function runDiff(tracker, { oldActivities = [], newActivities = [] }) {
  return tracker.handle({
    discordUserId: USER,
    guildId: GUILD,
    isBot: false,
    oldPresence: { activities: oldActivities },
    newPresence: { activities: newActivities },
    timestamp: new Date(),
  });
}

async function countActivityRows(activityKind) {
  return ActivityLog.countDocuments({
    discordUserId: USER,
    guildId: GUILD,
    activityType: 'activity_started',
    'metadata.activityKind': activityKind,
  });
}

async function getMonitoringRow() {
  return UserMonitoring.findOne({ discordUserId: USER, guildId: GUILD }).lean();
}

async function modeAllTest() {
  logger.info('--- mode=all (monitor-all-apps): everything passes ---');
  await clearTestData();
  await seedMonitoringRow();
  const tracker = makeTracker({ mode: 'all' });

  await runDiff(tracker, {
    newActivities: [
      fakeActivity({ type: ActivityType.Playing, name: 'LoL', applicationId: 'lol-id' }),
      fakeActivity({ type: ActivityType.Playing, name: 'CustomGame' }),
      fakeActivity({ type: ActivityType.Listening, name: 'Spotify', applicationId: 'spotify-id' }),
      fakeActivity({ type: ActivityType.Streaming, name: 'Twitch' }),
      fakeActivity({ type: ActivityType.Watching, name: 'Netflix' }),
      fakeActivity({ type: ActivityType.Competing, name: 'Tournament' }),
    ],
  });

  check('mode=all: 1 playing+appId row', (await countActivityRows('playing')) === 2);
  check('mode=all: 1 listening row', (await countActivityRows('listening')) === 1);
  check('mode=all: 1 streaming row', (await countActivityRows('streaming')) === 1);
  check('mode=all: 1 watching row', (await countActivityRows('watching')) === 1);
  check('mode=all: 1 competing row', (await countActivityRows('competing')) === 1);

  const mon = await getMonitoringRow();
  check('mode=all: currentActivities has all 6', mon?.currentActivities?.length === 6);
  check('mode=all: activityCounts.playing=2', mon?.activityCounts?.playing === 2);
  check('mode=all: activityCounts.listening=1', mon?.activityCounts?.listening === 1);
}

async function modeGameOnlyTest() {
  logger.info('--- mode=game-only: only Discord-registered games ---');
  await clearTestData();
  await seedMonitoringRow();
  const tracker = makeTracker({ mode: 'game-only' });

  await runDiff(tracker, {
    newActivities: [
      // Should PASS: PLAYING with applicationId
      fakeActivity({
        type: ActivityType.Playing,
        name: 'League of Legends',
        applicationId: 'lol-id',
      }),
      fakeActivity({ type: ActivityType.Playing, name: 'Hollow Knight', applicationId: 'hk-id' }),
      // Should FAIL: PLAYING without applicationId
      fakeActivity({ type: ActivityType.Playing, name: 'UnregisteredGame' }),
      // Should FAIL: not PLAYING (even with applicationId)
      fakeActivity({ type: ActivityType.Listening, name: 'Spotify', applicationId: 'spotify-id' }),
      fakeActivity({ type: ActivityType.Watching, name: 'Netflix' }),
    ],
  });

  check('game-only: 2 playing+appId rows tracked', (await countActivityRows('playing')) === 2);
  check('game-only: 0 listening rows', (await countActivityRows('listening')) === 0);
  check('game-only: 0 watching rows', (await countActivityRows('watching')) === 0);

  const mon = await getMonitoringRow();
  check('game-only: currentActivities has exactly 2', mon?.currentActivities?.length === 2);
  check(
    'game-only: every currentActivity has applicationId',
    mon?.currentActivities?.every((a) => a.applicationId),
  );
  check('game-only: activityCounts.playing=2', mon?.activityCounts?.playing === 2);
  check('game-only: activityCounts.listening=0', !mon?.activityCounts?.listening);

  // DAM-12: sessions are also filtered, because the filter runs before
  // the session tracker is invoked.
  const sessions = await AppSession.countDocuments({ discordUserId: USER });
  check('game-only: 2 sessions opened (both registered games)', sessions === 2);
}

async function modeAllowlistTest() {
  logger.info('--- mode=allowlist: only listed apps ---');
  await clearTestData();
  await seedMonitoringRow();
  const tracker = makeTracker({
    mode: 'allowlist',
    allowlist: ['lol-id', 'Spotify'], // match LoL by id, Spotify by name
  });

  await runDiff(tracker, {
    newActivities: [
      fakeActivity({ type: ActivityType.Playing, name: 'LoL', applicationId: 'lol-id' }), // PASS (by id)
      fakeActivity({ type: ActivityType.Listening, name: 'Spotify', applicationId: 'spotify-id' }), // PASS (by name)
      fakeActivity({ type: ActivityType.Playing, name: 'Other Game', applicationId: 'other-id' }), // FAIL
      fakeActivity({ type: ActivityType.Streaming, name: 'Twitch' }), // FAIL
    ],
  });

  const mon = await getMonitoringRow();
  check(
    'allowlist: currentActivities has exactly 2 (LoL + Spotify)',
    mon?.currentActivities?.length === 2,
  );
  const names = new Set((mon?.currentActivities ?? []).map((a) => a.name));
  check('allowlist: LoL admitted', names.has('LoL'));
  check('allowlist: Spotify admitted', names.has('Spotify'));
  check('allowlist: Other Game blocked', !names.has('Other Game'));
  check('allowlist: Twitch blocked', !names.has('Twitch'));

  // Empty allowlist → NOTHING passes
  await clearTestData();
  await seedMonitoringRow();
  const emptyTracker = makeTracker({ mode: 'allowlist', allowlist: [] });
  await runDiff(emptyTracker, {
    newActivities: [fakeActivity({ type: ActivityType.Playing, name: 'X', applicationId: 'x-id' })],
  });
  const monEmpty = await getMonitoringRow();
  check('empty allowlist: 0 activities tracked', (monEmpty?.currentActivities?.length ?? 0) === 0);
  check(
    'empty allowlist: 0 activity_started rows written',
    (await ActivityLog.countDocuments({
      discordUserId: USER,
      activityType: 'activity_started',
    })) === 0,
  );
}

async function modeBlocklistTest() {
  logger.info('--- mode=blocklist: all except listed ---');
  await clearTestData();
  await seedMonitoringRow();
  const tracker = makeTracker({
    mode: 'blocklist',
    blocklist: ['Spotify', 'twitch'], // block Spotify by name, Twitch case-insensitively
  });

  await runDiff(tracker, {
    newActivities: [
      fakeActivity({ type: ActivityType.Playing, name: 'LoL', applicationId: 'lol-id' }), // PASS
      fakeActivity({ type: ActivityType.Listening, name: 'Spotify', applicationId: 'spotify-id' }), // FAIL (by name)
      fakeActivity({ type: ActivityType.Streaming, name: 'Twitch' }), // FAIL (case-insensitive)
      fakeActivity({ type: ActivityType.Watching, name: 'Netflix' }), // PASS
    ],
  });

  const mon = await getMonitoringRow();
  const names = new Set((mon?.currentActivities ?? []).map((a) => a.name));
  check('blocklist: LoL passes', names.has('LoL'));
  check('blocklist: Netflix passes', names.has('Netflix'));
  check('blocklist: Spotify blocked', !names.has('Spotify'));
  check('blocklist: Twitch blocked (case-insensitive)', !names.has('Twitch'));
  check('blocklist: currentActivities has exactly 2', mon?.currentActivities?.length === 2);

  check(
    'blocklist: NO Spotify row in activity_logs',
    (await ActivityLog.countDocuments({
      discordUserId: USER,
      activityType: 'activity_started',
      'metadata.name': 'Spotify',
    })) === 0,
  );

  // Symmetry: blocked apps don't produce close events either, so closing
  // a "Spotify" activity that was never opened is a clean no-op.
  await runDiff(tracker, {
    oldActivities: [
      fakeActivity({ type: ActivityType.Listening, name: 'Spotify', applicationId: 'spotify-id' }),
    ],
    newActivities: [],
  });
  check(
    'blocklist: NO activity_ended for blocked app',
    (await ActivityLog.countDocuments({
      discordUserId: USER,
      activityType: 'activity_ended',
      'metadata.name': 'Spotify',
    })) === 0,
  );
}

async function lifecycleSymmetryTest() {
  logger.info('--- Filter symmetry: open + close both pass-through for allowed app ---');
  await clearTestData();
  await seedMonitoringRow();
  const tracker = makeTracker({ mode: 'allowlist', allowlist: ['lol-id'] });

  // Open
  await runDiff(tracker, {
    newActivities: [
      fakeActivity({ type: ActivityType.Playing, name: 'LoL', applicationId: 'lol-id' }),
    ],
  });
  check('symmetry: 1 activity_started for allowed app', (await countActivityRows('playing')) === 1);
  check(
    'symmetry: 1 app_session row opened',
    (await AppSession.countDocuments({ discordUserId: USER, endedAt: null })) === 1,
  );

  // Close
  await runDiff(tracker, {
    oldActivities: [
      fakeActivity({ type: ActivityType.Playing, name: 'LoL', applicationId: 'lol-id' }),
    ],
    newActivities: [],
  });
  check(
    'symmetry: 1 activity_ended for allowed app',
    (await ActivityLog.countDocuments({
      discordUserId: USER,
      activityType: 'activity_ended',
      'metadata.activityKind': 'playing',
    })) === 1,
  );
  check(
    'symmetry: app_session closed (endedAt set)',
    (await AppSession.countDocuments({ discordUserId: USER, endedAt: { $ne: null } })) === 1,
  );
}

async function main() {
  await connectDatabase();
  try {
    await unitTests();
    await modeAllTest();
    await modeGameOnlyTest();
    await modeAllowlistTest();
    await modeBlocklistTest();
    await lifecycleSymmetryTest();
  } finally {
    try {
      await clearTestData();
    } catch (cleanupError) {
      logger.warn('Cleanup failed (non-fatal)', cleanupError);
    }
    await mongoose.connection.close();
    await disconnectDatabase();
  }
  logger.info(`\n--- Application Filter Tests Summary ---`);
  logger.info(`  passed: ${passed}`);
  logger.info(`  failed: ${failed}`);
  if (failed > 0) process.exit(1);
}

main().catch(async (error) => {
  logger.error('test-application-filter crashed', error);
  try {
    await disconnectDatabase();
  } catch {
    // ignore
  }
  process.exit(1);
});
