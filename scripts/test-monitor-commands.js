/**
 * DAM-19 admin command tests.
 *
 * Each `/monitor` subcommand handler is exercised against:
 *   - a fake interaction (matching discord.js's ChatInputCommandInteraction
 *     shape just enough for the handler to do its work)
 *   - a real Mongo connection (the schema validators are real)
 *
 * Why fake the interaction and not Mongo? Because the handlers ARE
 * the integration — the value of these tests is asserting "given an
 * input from the slash command surface, the right side-effects land
 * in Mongo and the right reply embed is built". Both halves matter,
 * but only one (the Discord surface) is reasonable to fake.
 *
 * Subcommand coverage (11 / 11):
 *   - setup       → reads config + guild_settings, builds info embed
 *   - status      → both per-user and guild-summary branches
 *   - enable      → upserts + sets monitoringEnabled=true, bot guard
 *   - disable     → updates existing, warns on missing record
 *   - setidle     → parses duration, clamps, accepts 'default'
 *   - setcooldown → parses duration, accepts 0 + 'default'
 *   - setchannel  → writes guild_settings.alerts.{app,presence,both}
 *   - setmessage  → writes guild_settings.templates.<type>.<field>;
 *                   rejects unknown fields; length cap
 *   - logs        → reads activity_logs; filters by type; empty case
 *   - report      → aggregate by type + top users
 *   - reset       → scopes: all/counters/snooze/settings
 */

import { ChannelType } from 'discord.js';
import { connectDatabase, disconnectDatabase, mongoose } from '../src/database/index.js';
import {
  ActivityLog,
  GuildSettings,
  UserMonitoring,
} from '../src/database/models/index.js';
import monitorCommand from '../src/commands/monitor.js';
import { resetGuildSettingsServiceSingleton } from '../src/services/guildSettingsService.js';
import { logger } from '../src/utils/logger.js';

const GUILD = 'aaaaaaaaaaaaaaaaaaaa';
const ADMIN = 'admin-user-id';
const SUBJ_A = 'subj-a-id';
const SUBJ_B = 'subj-b-id';
const BOT_ID = 'bot-id';
const CHANNEL_A = 'channel-aaaaaaaaaaaaaaaaa';
const CHANNEL_B = 'channel-bbbbbbbbbbbbbbbbb';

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

// ── Fake interaction ────────────────────────────────────────────────────────

function makeFakeInteraction({
  subcommand,
  options = {},
  guildId = GUILD,
  channelId = 'cmd-channel',
  invokerId = ADMIN,
}) {
  // Match the ChatInputCommandInteraction surface — only the methods
  // /monitor handlers actually call. `options.get*` returns the
  // pre-built `options` map.
  const replies = [];
  const followUps = [];
  let replied = false;
  let deferred = false;
  return {
    user: { id: invokerId, username: 'admin', globalName: 'Admin' },
    guildId,
    channelId,
    inGuild: () => true,
    guild: { id: guildId, ownerId: invokerId },
    options: {
      getSubcommand: () => subcommand,
      getUser: (name, required) => {
        const v = options[name] ?? null;
        if (required && !v) throw new Error(`missing required user option: ${name}`);
        return v;
      },
      getString: (name, required) => {
        const v = options[name] ?? null;
        if (required && v === null) throw new Error(`missing required string option: ${name}`);
        return v;
      },
      getInteger: (name, _required) => options[name] ?? null,
      getChannel: (name, required) => {
        const v = options[name] ?? null;
        if (required && !v) throw new Error(`missing required channel option: ${name}`);
        return v;
      },
    },
    reply: async (payload) => {
      replied = true;
      replies.push(payload);
      return { id: 'reply' };
    },
    followUp: async (payload) => {
      followUps.push(payload);
      return { id: 'followup' };
    },
    get replied() {
      return replied;
    },
    get deferred() {
      return deferred;
    },
    _replies: replies,
    _followUps: followUps,
  };
}

function makeUser({ id, username = 'user', bot = false }) {
  return { id, username, globalName: username, bot };
}

function makeChannel({ id, type = ChannelType.GuildText }) {
  return { id, type };
}

// ── Helpers ─────────────────────────────────────────────────────────────────

async function clearTestData() {
  await UserMonitoring.deleteMany({ guildId: GUILD });
  await ActivityLog.deleteMany({ guildId: GUILD });
  await GuildSettings.deleteMany({ guildId: GUILD });
  resetGuildSettingsServiceSingleton();
}

function firstEmbed(interaction) {
  const payload = interaction._replies[0] ?? interaction._followUps[0];
  if (!payload) return null;
  const embed = payload.embeds?.[0];
  return embed?.data ?? embed ?? null;
}

// ── Suite ────────────────────────────────────────────────────────────────────

async function testSetup() {
  logger.info('— /monitor setup');
  await clearTestData();
  const i = makeFakeInteraction({ subcommand: 'setup' });
  await monitorCommand.execute(i);
  const e = firstEmbed(i);
  check('setup replies with embed', e?.title === 'Monitor — current configuration');
  check('setup mentions Presence tracking', e?.description?.includes('Presence tracking') === true);
  check(
    'setup mentions guild-level overrides field',
    Array.isArray(e?.fields) && e.fields.some((f) => f.name === 'Guild-level overrides'),
  );
}

async function testStatusGuildSummary() {
  logger.info('— /monitor status (guild summary)');
  await clearTestData();
  // Seed a couple of users so the summary has real numbers.
  await UserMonitoring.create({
    discordUserId: SUBJ_A,
    guildId: GUILD,
    monitoringEnabled: true,
    isInGuild: true,
    currentStatus: 'online',
  });
  await UserMonitoring.create({
    discordUserId: SUBJ_B,
    guildId: GUILD,
    monitoringEnabled: false,
    isInGuild: true,
    currentStatus: 'idle',
  });
  const i = makeFakeInteraction({ subcommand: 'status' });
  await monitorCommand.execute(i);
  const e = firstEmbed(i);
  check('summary title', e?.title === 'Monitor — guild summary');
  const members = e.fields.find((f) => f.name === 'Members in guild')?.value;
  const monitored = e.fields.find((f) => f.name === 'Monitoring enabled')?.value;
  const online = e.fields.find((f) => f.name === 'Online')?.value;
  const idle = e.fields.find((f) => f.name === 'Idle')?.value;
  check('members count = 2', members === '2');
  check('monitored count = 1', monitored === '1');
  check('online count = 1', online === '1');
  check('idle count = 1', idle === '1');
}

async function testStatusPerUser() {
  logger.info('— /monitor status (per user)');
  await clearTestData();
  await UserMonitoring.create({
    discordUserId: SUBJ_A,
    guildId: GUILD,
    username: 'subjA',
    monitoringEnabled: true,
    isInGuild: true,
    currentStatus: 'online',
    idleTimeoutMs: 600_000,
    reminderCooldownMs: 300_000,
    totalTransitions: 7,
    idleTimeoutCount: 2,
  });
  const i = makeFakeInteraction({
    subcommand: 'status',
    options: { user: makeUser({ id: SUBJ_A, username: 'subjA' }) },
  });
  await monitorCommand.execute(i);
  const e = firstEmbed(i);
  check('per-user title includes username', e?.title?.includes('subjA') === true);
  const idleField = e.fields.find((f) => f.name === 'Idle timeout');
  const coolField = e.fields.find((f) => f.name === 'Reminder cooldown');
  check('idle field shows 10m', idleField?.value === '10m');
  check('cooldown field shows 5m', coolField?.value === '5m');
  check(
    'totalTransitions surfaced',
    e.fields.find((f) => f.name === 'Total transitions')?.value === '7',
  );

  // Per-user mode against unregistered user → "not registered" reply.
  await clearTestData();
  const i2 = makeFakeInteraction({
    subcommand: 'status',
    options: { user: makeUser({ id: SUBJ_B, username: 'subjB' }) },
  });
  await monitorCommand.execute(i2);
  const e2 = firstEmbed(i2);
  check('unregistered → warning embed', e2?.title?.includes('not registered'));
}

async function testEnableDisable() {
  logger.info('— /monitor enable / disable');
  await clearTestData();
  // First enable for a fresh user → upsert path.
  const i = makeFakeInteraction({
    subcommand: 'enable',
    options: { user: makeUser({ id: SUBJ_A, username: 'subjA' }) },
  });
  await monitorCommand.execute(i);
  let doc = await UserMonitoring.findOne({ discordUserId: SUBJ_A, guildId: GUILD }).lean();
  check('enable created document', !!doc);
  check('enable set monitoringEnabled=true', doc.monitoringEnabled === true);
  check('enable seeded username', doc.username === 'subjA');
  check('enable seeded addedBy', doc.addedBy === ADMIN);

  // Second enable → "already enabled" message.
  const i2 = makeFakeInteraction({
    subcommand: 'enable',
    options: { user: makeUser({ id: SUBJ_A, username: 'subjA' }) },
  });
  await monitorCommand.execute(i2);
  const e2 = firstEmbed(i2);
  check('re-enable → already enabled', e2?.title?.includes('already enabled'));

  // Disable existing user.
  const i3 = makeFakeInteraction({
    subcommand: 'disable',
    options: { user: makeUser({ id: SUBJ_A, username: 'subjA' }) },
  });
  await monitorCommand.execute(i3);
  doc = await UserMonitoring.findOne({ discordUserId: SUBJ_A, guildId: GUILD }).lean();
  check('disable set monitoringEnabled=false', doc.monitoringEnabled === false);

  // Disable non-existent user → warning, no upsert.
  const i4 = makeFakeInteraction({
    subcommand: 'disable',
    options: { user: makeUser({ id: SUBJ_B, username: 'subjB' }) },
  });
  await monitorCommand.execute(i4);
  const e4 = firstEmbed(i4);
  check('disable non-existent → warning', e4?.title?.includes('not registered'));
  const subjBDoc = await UserMonitoring.findOne({ discordUserId: SUBJ_B, guildId: GUILD });
  check('disable did NOT upsert subjB', subjBDoc === null);

  // Bot user with includeBots=false → warning, no upsert.
  const i5 = makeFakeInteraction({
    subcommand: 'enable',
    options: { user: makeUser({ id: BOT_ID, username: 'TestBot', bot: true }) },
  });
  await monitorCommand.execute(i5);
  const e5 = firstEmbed(i5);
  check('enable bot → warning', e5?.title?.includes('is a bot'));
  const botDoc = await UserMonitoring.findOne({ discordUserId: BOT_ID, guildId: GUILD });
  check('enable bot did NOT upsert', botDoc === null);
}

async function testSetidle() {
  logger.info('— /monitor setidle');
  await clearTestData();

  // Valid duration.
  const i = makeFakeInteraction({
    subcommand: 'setidle',
    options: { user: makeUser({ id: SUBJ_A, username: 'A' }), duration: '15m' },
  });
  await monitorCommand.execute(i);
  let doc = await UserMonitoring.findOne({ discordUserId: SUBJ_A, guildId: GUILD }).lean();
  check('setidle wrote idleTimeoutMs', doc.idleTimeoutMs === 15 * 60_000);

  // 'default' clears the override.
  const i2 = makeFakeInteraction({
    subcommand: 'setidle',
    options: { user: makeUser({ id: SUBJ_A, username: 'A' }), duration: 'default' },
  });
  await monitorCommand.execute(i2);
  doc = await UserMonitoring.findOne({ discordUserId: SUBJ_A, guildId: GUILD }).lean();
  check('setidle default cleared idleTimeoutMs', doc.idleTimeoutMs === null);

  // Garbage input.
  const i3 = makeFakeInteraction({
    subcommand: 'setidle',
    options: { user: makeUser({ id: SUBJ_A, username: 'A' }), duration: 'lol' },
  });
  await monitorCommand.execute(i3);
  const e3 = firstEmbed(i3);
  check('setidle invalid → error embed', e3?.title === 'Invalid duration');

  // Below floor.
  const i4 = makeFakeInteraction({
    subcommand: 'setidle',
    options: { user: makeUser({ id: SUBJ_A, username: 'A' }), duration: '100ms' },
  });
  await monitorCommand.execute(i4);
  const e4 = firstEmbed(i4);
  check('setidle below floor → error', e4?.title === 'Invalid duration');
}

async function testSetcooldown() {
  logger.info('— /monitor setcooldown');
  await clearTestData();

  const i = makeFakeInteraction({
    subcommand: 'setcooldown',
    options: { user: makeUser({ id: SUBJ_A, username: 'A' }), duration: '5m' },
  });
  await monitorCommand.execute(i);
  let doc = await UserMonitoring.findOne({ discordUserId: SUBJ_A, guildId: GUILD }).lean();
  check('setcooldown wrote reminderCooldownMs=5m', doc.reminderCooldownMs === 5 * 60_000);

  // 0 → "no repeats" — explicit allowed.
  const i2 = makeFakeInteraction({
    subcommand: 'setcooldown',
    options: { user: makeUser({ id: SUBJ_A, username: 'A' }), duration: '0' },
  });
  await monitorCommand.execute(i2);
  doc = await UserMonitoring.findOne({ discordUserId: SUBJ_A, guildId: GUILD }).lean();
  check('setcooldown 0 stored', doc.reminderCooldownMs === 0);
  const e2 = firstEmbed(i2);
  check('setcooldown 0 mentions "initial"', e2?.description?.includes('initial'));

  // 'default' clears.
  const i3 = makeFakeInteraction({
    subcommand: 'setcooldown',
    options: { user: makeUser({ id: SUBJ_A, username: 'A' }), duration: 'default' },
  });
  await monitorCommand.execute(i3);
  doc = await UserMonitoring.findOne({ discordUserId: SUBJ_A, guildId: GUILD }).lean();
  check('setcooldown default cleared', doc.reminderCooldownMs === null);
}

async function testSetchannel() {
  logger.info('— /monitor setchannel');
  await clearTestData();

  // Default type=both.
  const i = makeFakeInteraction({
    subcommand: 'setchannel',
    options: { channel: makeChannel({ id: CHANNEL_A }) },
  });
  await monitorCommand.execute(i);
  let gs = await GuildSettings.findOne({ guildId: GUILD }).lean();
  check('setchannel default both: app set', gs?.alerts?.appChannelId === CHANNEL_A);
  check('setchannel default both: presence set', gs?.alerts?.presenceChannelId === CHANNEL_A);
  check('setchannel records updatedBy', gs?.updatedBy === ADMIN);

  // type=app only.
  const i2 = makeFakeInteraction({
    subcommand: 'setchannel',
    options: { channel: makeChannel({ id: CHANNEL_B }), type: 'app' },
  });
  await monitorCommand.execute(i2);
  gs = await GuildSettings.findOne({ guildId: GUILD }).lean();
  check('type=app updates app only', gs.alerts.appChannelId === CHANNEL_B);
  check('type=app leaves presence', gs.alerts.presenceChannelId === CHANNEL_A);

  // Non-text channel type → rejected.
  const i3 = makeFakeInteraction({
    subcommand: 'setchannel',
    options: {
      channel: makeChannel({ id: 'voice-x', type: ChannelType.GuildVoice }),
      type: 'app',
    },
  });
  await monitorCommand.execute(i3);
  const e3 = firstEmbed(i3);
  check('voice channel rejected', e3?.title === 'Channel type not supported');
}

async function testSetmessage() {
  logger.info('— /monitor setmessage');
  await clearTestData();

  const i = makeFakeInteraction({
    subcommand: 'setmessage',
    options: { type: 'app_launch', field: 'channelTitle', text: 'Custom title for {appName}' },
  });
  await monitorCommand.execute(i);
  let gs = await GuildSettings.findOne({ guildId: GUILD }).lean();
  check(
    'setmessage wrote appLaunch.channelTitle',
    gs?.templates?.appLaunch?.channelTitle === 'Custom title for {appName}',
  );

  // Clear via empty text.
  const i2 = makeFakeInteraction({
    subcommand: 'setmessage',
    options: { type: 'app_launch', field: 'channelTitle', text: null },
  });
  await monitorCommand.execute(i2);
  gs = await GuildSettings.findOne({ guildId: GUILD }).lean();
  check(
    'setmessage clear unset the field',
    !gs?.templates?.appLaunch?.channelTitle,
  );

  // Invalid field for type.
  const i3 = makeFakeInteraction({
    subcommand: 'setmessage',
    options: { type: 'app_launch', field: 'nope', text: 'x' },
  });
  await monitorCommand.execute(i3);
  const e3 = firstEmbed(i3);
  check('invalid field → error', e3?.title?.includes('Invalid field'));

  // Length cap.
  const long = 'x'.repeat(3000);
  const i4 = makeFakeInteraction({
    subcommand: 'setmessage',
    options: { type: 'app_launch', field: 'channelBody', text: long },
  });
  await monitorCommand.execute(i4);
  const e4 = firstEmbed(i4);
  check('long body → error', e4?.title === 'Template too long');

  // Presence status path.
  const i5 = makeFakeInteraction({
    subcommand: 'setmessage',
    options: {
      type: 'presence_status',
      field: 'onlineChannelTitle',
      text: '{displayName} is back!',
    },
  });
  await monitorCommand.execute(i5);
  gs = await GuildSettings.findOne({ guildId: GUILD }).lean();
  check(
    'setmessage wrote presenceStatus.onlineChannelTitle',
    gs?.templates?.presenceStatus?.onlineChannelTitle === '{displayName} is back!',
  );
}

async function testLogs() {
  logger.info('— /monitor logs');
  await clearTestData();
  // Seed a few logs.
  const now = Date.now();
  await ActivityLog.create([
    {
      discordUserId: SUBJ_A,
      guildId: GUILD,
      activityType: 'idle_timeout',
      content: 'Idle 15m',
      timestamp: new Date(now - 60_000),
    },
    {
      discordUserId: SUBJ_A,
      guildId: GUILD,
      activityType: 'dm_reminder_sent',
      content: 'reminder 1/3',
      timestamp: new Date(now - 30_000),
    },
  ]);
  const i = makeFakeInteraction({
    subcommand: 'logs',
    options: { user: makeUser({ id: SUBJ_A }), limit: 5 },
  });
  await monitorCommand.execute(i);
  const e = firstEmbed(i);
  check('logs returned both rows', /last 2 logs/i.test(e?.title ?? ''));
  check('logs description lists types', e?.description?.includes('idle_timeout'));
  check('logs description lists reminder', e?.description?.includes('dm_reminder_sent'));

  // Filtered by type.
  const i2 = makeFakeInteraction({
    subcommand: 'logs',
    options: { user: makeUser({ id: SUBJ_A }), type: 'idle_timeout' },
  });
  await monitorCommand.execute(i2);
  const e2 = firstEmbed(i2);
  check('filter pulled only idle_timeout', /last 1 log/i.test(e2?.title ?? ''));

  // Empty case.
  const i3 = makeFakeInteraction({
    subcommand: 'logs',
    options: { user: makeUser({ id: SUBJ_B }) },
  });
  await monitorCommand.execute(i3);
  const e3 = firstEmbed(i3);
  check('no logs → "no logs" message', e3?.title?.includes('no logs'));
}

async function testReport() {
  logger.info('— /monitor report');
  await clearTestData();
  const now = Date.now();
  // Seed 5 events.
  for (let n = 0; n < 3; n += 1) {
    await ActivityLog.create({
      discordUserId: SUBJ_A,
      guildId: GUILD,
      activityType: 'idle_timeout',
      timestamp: new Date(now - n * 1000),
    });
  }
  for (let n = 0; n < 2; n += 1) {
    await ActivityLog.create({
      discordUserId: SUBJ_B,
      guildId: GUILD,
      activityType: 'presence_update',
      timestamp: new Date(now - n * 1000),
    });
  }
  const i = makeFakeInteraction({
    subcommand: 'report',
    options: { period: '1h' },
  });
  await monitorCommand.execute(i);
  const e = firstEmbed(i);
  check('report title mentions period', e?.title?.includes('1h'));
  check('report description mentions 5 events', e?.description?.includes('5 event'));
  const byType = e.fields.find((f) => f.name === 'By type')?.value;
  check('report by-type contains idle_timeout', byType?.includes('idle_timeout'));
  check('report by-type contains presence_update', byType?.includes('presence_update'));
  const topUsers = e.fields.find((f) => f.name === 'Top users')?.value;
  check('report top-users mentions SUBJ_A', topUsers?.includes(`<@${SUBJ_A}>`));

  // Invalid period.
  const i2 = makeFakeInteraction({
    subcommand: 'report',
    options: { period: 'forever' },
  });
  await monitorCommand.execute(i2);
  const e2 = firstEmbed(i2);
  check('invalid period → error', e2?.title === 'Invalid period');
}

async function testReset() {
  logger.info('— /monitor reset');
  await clearTestData();
  await UserMonitoring.create({
    discordUserId: SUBJ_A,
    guildId: GUILD,
    monitoringEnabled: true,
    totalTransitions: 42,
    idleTimeoutCount: 7,
    snoozeCount: 3,
    snoozedUntil: new Date(Date.now() + 3600_000),
    idleTimeoutMs: 600_000,
    reminderCooldownMs: 300_000,
  });

  // scope=counters → counters zero, settings untouched
  const i = makeFakeInteraction({
    subcommand: 'reset',
    options: { user: makeUser({ id: SUBJ_A }), scope: 'counters' },
  });
  await monitorCommand.execute(i);
  let doc = await UserMonitoring.findOne({ discordUserId: SUBJ_A, guildId: GUILD }).lean();
  check('reset counters: totalTransitions=0', doc.totalTransitions === 0);
  check('reset counters: idleTimeoutCount=0', doc.idleTimeoutCount === 0);
  check('reset counters: leaves idleTimeoutMs alone', doc.idleTimeoutMs === 600_000);
  check(
    'reset counters: leaves snoozedUntil alone',
    doc.snoozedUntil instanceof Date && doc.snoozedUntil.getTime() > Date.now(),
  );

  // scope=snooze → snooze cleared, counters left
  const i2 = makeFakeInteraction({
    subcommand: 'reset',
    options: { user: makeUser({ id: SUBJ_A }), scope: 'snooze' },
  });
  await monitorCommand.execute(i2);
  doc = await UserMonitoring.findOne({ discordUserId: SUBJ_A, guildId: GUILD }).lean();
  check('reset snooze: snoozedUntil=null', doc.snoozedUntil === null);

  // scope=settings → idleTimeoutMs+reminderCooldownMs both null
  const i3 = makeFakeInteraction({
    subcommand: 'reset',
    options: { user: makeUser({ id: SUBJ_A }), scope: 'settings' },
  });
  await monitorCommand.execute(i3);
  doc = await UserMonitoring.findOne({ discordUserId: SUBJ_A, guildId: GUILD }).lean();
  check('reset settings: idleTimeoutMs=null', doc.idleTimeoutMs === null);
  check('reset settings: reminderCooldownMs=null', doc.reminderCooldownMs === null);

  // Missing user → warning
  const i4 = makeFakeInteraction({
    subcommand: 'reset',
    options: { user: makeUser({ id: 'ghost' }), scope: 'all' },
  });
  await monitorCommand.execute(i4);
  const e4 = firstEmbed(i4);
  check('reset missing → warning', e4?.title?.includes('not registered'));
}

// ── Runner ──────────────────────────────────────────────────────────────────

async function main() {
  logger.info('Starting DAM-19 /monitor command tests');
  await connectDatabase();
  try {
    await testSetup();
    await testStatusGuildSummary();
    await testStatusPerUser();
    await testEnableDisable();
    await testSetidle();
    await testSetcooldown();
    await testSetchannel();
    await testSetmessage();
    await testLogs();
    await testReport();
    await testReset();
  } finally {
    await clearTestData();
    await disconnectDatabase();
    await mongoose.disconnect().catch(() => {});
  }
  logger.info(`Results: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((err) => {
  logger.error('test-monitor-commands crashed', err);
  process.exitCode = 1;
});
