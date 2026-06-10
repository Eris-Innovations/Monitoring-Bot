/**
 * DAM-20 user command tests.
 *
 * Mirror of test-monitor-commands.js but for the smaller `/activity`
 * suite (5 subcommands). The big shape difference: these commands
 * have no `user:` option — the invoker is always the subject.
 *
 * Coverage:
 *   - optout   → soft-disable existing record; warn on no record
 *   - optin    → upsert + enable; re-enables if previously disabled
 *   - status   → returns own record; warn if not registered
 *   - snooze   → applies snooze via SnoozeService; rejects bad duration;
 *                respects config.snooze.enabled gate
 *   - history  → reads own activity_logs; filters by type
 */

import { connectDatabase, disconnectDatabase, mongoose } from '../src/database/index.js';
import { ActivityLog, UserMonitoring } from '../src/database/models/index.js';
import activityCommand from '../src/commands/activity.js';
import { resetSnoozeServiceSingleton } from '../src/services/snoozeService.js';
import { config } from '../src/config/index.js';
import { logger } from '../src/utils/logger.js';

const GUILD = 'aaaaaaaaaaaaaaaaaaab';
const USER = 'user-self-id';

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

function makeFakeInteraction({ subcommand, options = {} }) {
  // No user-target options — the /activity suite operates on
  // interaction.user.id only.
  const replies = [];
  let replied = false;
  return {
    user: { id: USER, username: 'self', globalName: 'Self', bot: false },
    guildId: GUILD,
    channelId: 'channel-cmd',
    inGuild: () => true,
    guild: { id: GUILD, ownerId: 'someone-else' },
    options: {
      getSubcommand: () => subcommand,
      getString: (name, required) => {
        const v = options[name] ?? null;
        if (required && v === null) throw new Error(`missing required string: ${name}`);
        return v;
      },
      getInteger: (name) => options[name] ?? null,
      getUser: () => null,
      getChannel: () => null,
    },
    reply: async (payload) => {
      replied = true;
      replies.push(payload);
      return { id: 'reply' };
    },
    followUp: async () => ({ id: 'followup' }),
    get replied() {
      return replied;
    },
    get deferred() {
      return false;
    },
    _replies: replies,
  };
}

function firstEmbed(i) {
  const e = i._replies[0]?.embeds?.[0];
  return e?.data ?? e ?? null;
}

async function clearTestData() {
  await UserMonitoring.deleteMany({ guildId: GUILD });
  await ActivityLog.deleteMany({ guildId: GUILD });
  resetSnoozeServiceSingleton();
}

async function testOptoutOptin() {
  logger.info('— /activity optout / optin');
  await clearTestData();

  // Optout on no record → friendly "already opted out".
  const i = makeFakeInteraction({ subcommand: 'optout' });
  await activityCommand.execute(i);
  const e = firstEmbed(i);
  check('optout (no record) → "Already opted out"', e?.title === 'Already opted out');

  // Optin → creates the record.
  const i2 = makeFakeInteraction({ subcommand: 'optin' });
  await activityCommand.execute(i2);
  let doc = await UserMonitoring.findOne({ discordUserId: USER, guildId: GUILD }).lean();
  check('optin upserted', !!doc);
  check('optin set monitoringEnabled=true', doc.monitoringEnabled === true);
  check('optin set isInGuild=true', doc.isInGuild === true);
  check('optin recorded addedBy=self', doc.addedBy === USER);

  // Optout existing → flips flag, embed says "Opted out".
  const i3 = makeFakeInteraction({ subcommand: 'optout' });
  await activityCommand.execute(i3);
  doc = await UserMonitoring.findOne({ discordUserId: USER, guildId: GUILD }).lean();
  check('optout flipped monitoringEnabled=false', doc.monitoringEnabled === false);
  check('optout title = "Opted out"', firstEmbed(i3)?.title === 'Opted out');

  // Optin re-enables.
  const i4 = makeFakeInteraction({ subcommand: 'optin' });
  await activityCommand.execute(i4);
  doc = await UserMonitoring.findOne({ discordUserId: USER, guildId: GUILD }).lean();
  check('optin (re-enable) flipped back to true', doc.monitoringEnabled === true);
}

async function testStatus() {
  logger.info('— /activity status');
  await clearTestData();

  // No record → info embed.
  const i = makeFakeInteraction({ subcommand: 'status' });
  await activityCommand.execute(i);
  let e = firstEmbed(i);
  check('status (no record) → "Not monitored"', e?.title === 'Not monitored');

  // With a real record.
  await UserMonitoring.create({
    discordUserId: USER,
    guildId: GUILD,
    monitoringEnabled: true,
    isInGuild: true,
    currentStatus: 'online',
    totalTransitions: 9,
    idleTimeoutMs: 30 * 60_000,
    reminderCooldownMs: 10 * 60_000,
  });
  const i2 = makeFakeInteraction({ subcommand: 'status' });
  await activityCommand.execute(i2);
  e = firstEmbed(i2);
  check('status title = "Your monitoring status"', e?.title === 'Your monitoring status');
  check(
    'status shows current status',
    e.fields.find((f) => f.name === 'Current status')?.value === 'online',
  );
  check(
    'status shows idle timeout 30m',
    e.fields.find((f) => f.name === 'Idle timeout')?.value === '30m',
  );
  check(
    'status shows cooldown 10m',
    e.fields.find((f) => f.name === 'Reminder cooldown')?.value === '10m',
  );
  check(
    'status shows total transitions',
    e.fields.find((f) => f.name === 'Total transitions')?.value === '9',
  );
}

async function testSnooze() {
  logger.info('— /activity snooze');
  await clearTestData();

  // Default duration.
  const i = makeFakeInteraction({ subcommand: 'snooze' });
  await activityCommand.execute(i);
  const doc = await UserMonitoring.findOne({ discordUserId: USER, guildId: GUILD }).lean();
  check('snooze created record', !!doc);
  check('snooze set snoozedUntil', doc.snoozedUntil instanceof Date);
  check('snooze in the future', doc.snoozedUntil.getTime() > Date.now());
  const e = firstEmbed(i);
  check('snooze success title', e?.title === 'Snoozed');

  // Bad duration → error.
  const i2 = makeFakeInteraction({ subcommand: 'snooze', options: { duration: 'lol' } });
  await activityCommand.execute(i2);
  const e2 = firstEmbed(i2);
  check('snooze invalid duration → error', e2?.title === 'Invalid duration');

  // Snooze service disabled → blocked.
  const original = config.snooze.enabled;
  config.snooze.enabled = false;
  try {
    const i3 = makeFakeInteraction({ subcommand: 'snooze' });
    await activityCommand.execute(i3);
    const e3 = firstEmbed(i3);
    check('snooze disabled globally → warning', e3?.title === 'Snooze disabled');
  } finally {
    config.snooze.enabled = original;
  }
}

async function testHistory() {
  logger.info('— /activity history');
  await clearTestData();
  await ActivityLog.create({
    discordUserId: USER,
    guildId: GUILD,
    activityType: 'presence_update',
    content: 'online -> idle',
    timestamp: new Date(),
  });
  await ActivityLog.create({
    discordUserId: USER,
    guildId: GUILD,
    activityType: 'idle_timeout',
    content: 'Idle 15m',
    timestamp: new Date(),
  });

  const i = makeFakeInteraction({ subcommand: 'history', options: { limit: 5 } });
  await activityCommand.execute(i);
  const e = firstEmbed(i);
  check('history title shows 2 logs', /Your last 2 logs/i.test(e?.title ?? ''));
  check(
    'history description includes presence_update',
    e?.description?.includes('presence_update'),
  );
  check('history description includes idle_timeout', e?.description?.includes('idle_timeout'));

  // Filter by type.
  const i2 = makeFakeInteraction({
    subcommand: 'history',
    options: { type: 'idle_timeout' },
  });
  await activityCommand.execute(i2);
  const e2 = firstEmbed(i2);
  check('history filtered to 1 log', /Your last 1 log/i.test(e2?.title ?? ''));

  // Empty case.
  await clearTestData();
  const i3 = makeFakeInteraction({ subcommand: 'history' });
  await activityCommand.execute(i3);
  const e3 = firstEmbed(i3);
  check('history empty → "No history"', e3?.title === 'No history');
}

// ── Runner ──────────────────────────────────────────────────────────────────

async function main() {
  logger.info('Starting DAM-20 /activity command tests');
  await connectDatabase();
  try {
    await testOptoutOptin();
    await testStatus();
    await testSnooze();
    await testHistory();
  } finally {
    await clearTestData();
    await disconnectDatabase();
    await mongoose.disconnect().catch(() => {});
  }
  logger.info(`Results: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((err) => {
  logger.error('test-activity-commands crashed', err);
  process.exitCode = 1;
});
