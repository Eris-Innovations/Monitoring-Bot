import { connectDatabase, disconnectDatabase, mongoose } from '../src/database/index.js';
import { ActivityLog, UserMonitoring } from '../src/database/models/index.js';
import { ReminderService, classifyDmError } from '../src/services/reminderService.js';
import {
  TEMPLATE_KEYS,
  buildIdleReminderVars,
  formatDuration,
  getTemplate,
  renderTemplate,
} from '../src/services/reminderTemplates.js';
import { logger } from '../src/utils/logger.js';

const GUILD = '333333333333333333';
const USER_OK = '900000000000000001';
const USER_BLOCKED = '900000000000000002';
const USER_UNKNOWN = '900000000000000003';
const USER_RESOLVE_FAIL = '900000000000000004';
const USER_BOT = '900000000000000005';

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

class FakeDiscordError extends Error {
  constructor(code, message, status = 403) {
    super(message);
    this.name = 'DiscordAPIError';
    this.code = code;
    this.status = status;
    this.rawError = { code, message };
  }
}

/**
 * A hand-rolled Discord client mock with just enough surface for ReminderService:
 *   - client.user            (bot identity)
 *   - client.guilds.fetch/cache.get
 *   - client.users.fetch/cache.get
 *   - guild.members.fetch
 *   - user.send() — behaviour controlled per discordUserId
 */
function makeMockClient({ sendBehaviors }) {
  const sends = [];

  const makeUser = (id, { bot = false, username, globalName } = {}) => ({
    id,
    bot,
    username: username ?? `user_${id.slice(-3)}`,
    globalName: globalName ?? null,
    send: async (payload) => {
      sends.push({ userId: id, payload });
      const behavior = sendBehaviors[id];
      if (typeof behavior === 'function') return behavior(payload);
      if (behavior?.throw) throw behavior.throw;
      return {
        id: `msg_${id}`,
        channelId: `dm_${id}`,
        channel: { id: `dm_${id}` },
        // DAM-10: ReminderService.sendIdleReminder calls message.react after
        // a successful send. The reminder-service test suite doesn't care
        // about reaction wiring (covered by test-snooze.js), so just stub.
        react: async () => ({}),
      };
    },
  });

  const guild = {
    id: GUILD,
    name: 'Mock Guild',
    members: {
      fetch: async (uid) => {
        if (uid === USER_RESOLVE_FAIL) throw new FakeDiscordError(10007, 'Unknown member', 404);
        const u = makeUser(uid, {
          bot: uid === USER_BOT,
          username: `member_${uid.slice(-3)}`,
        });
        return { user: u, displayName: `Member ${uid.slice(-3)}` };
      },
    },
  };

  return {
    user: { username: 'TestBot' },
    guilds: {
      cache: { get: (id) => (id === GUILD ? guild : null) },
      fetch: async (id) => (id === GUILD ? guild : null),
    },
    users: {
      cache: { get: () => null },
      fetch: async (uid) => {
        if (uid === USER_RESOLVE_FAIL) throw new FakeDiscordError(10013, 'Unknown User', 404);
        return makeUser(uid);
      },
    },
    _sends: sends,
  };
}

async function clearTestData() {
  await ActivityLog.deleteMany({ guildId: GUILD });
  await UserMonitoring.deleteMany({ guildId: GUILD });
}

async function runUnitTests() {
  logger.info('--- Template rendering (pure) ---');

  // renderTemplate substitutes known placeholders
  const rendered = renderTemplate('Hi {username}, idle for {idleDuration}.', {
    username: 'alice',
    idleDuration: '15 minutes',
  });
  check('renderTemplate substitutes placeholders', rendered === 'Hi alice, idle for 15 minutes.', {
    rendered,
  });

  // Unknown placeholders are left intact (so misconfigured templates are visible)
  const partial = renderTemplate('Hello {missing} world {username}', { username: 'bob' });
  check(
    'renderTemplate leaves unknown placeholders intact',
    partial === 'Hello {missing} world bob',
    { partial },
  );

  // Numeric placeholders coerce to string
  const numeric = renderTemplate('count={n}', { n: 42 });
  check('renderTemplate coerces numeric vars to string', numeric === 'count=42', { numeric });

  // Null/undefined placeholders are preserved as their literal form
  const nullVal = renderTemplate('x={a},y={b}', { a: null, b: undefined });
  check('renderTemplate preserves null/undefined as literal', nullVal === 'x={a},y={b}', {
    nullVal,
  });

  // formatDuration buckets
  check('formatDuration < minute', formatDuration(45_000) === '45 seconds');
  check('formatDuration singular second', formatDuration(1_000) === '1 second');
  check('formatDuration < hour', formatDuration(15 * 60_000) === '15 minutes');
  check('formatDuration < day', formatDuration(3 * 60 * 60_000) === '3 hours');
  check('formatDuration days', formatDuration(2 * 24 * 60 * 60_000) === '2 days');
  check('formatDuration handles negative as 0', formatDuration(-50) === '1 second');

  // buildIdleReminderVars fills the expected keys
  const now = new Date('2026-06-09T12:30:00Z');
  const since = new Date('2026-06-09T12:15:00Z');
  const vars = buildIdleReminderVars({
    user: { id: USER_OK, username: 'alice', globalName: 'Alice G' },
    member: { displayName: 'AliceNick' },
    guild: { id: GUILD, name: 'Cool Guild' },
    timeoutMs: 15 * 60_000,
    idleSince: since,
    firedAt: now,
    botUser: { username: 'MyBot' },
  });
  check('buildIdleReminderVars.username', vars.username === 'alice');
  check(
    'buildIdleReminderVars.displayName prefers member.displayName',
    vars.displayName === 'AliceNick',
  );
  check('buildIdleReminderVars.guildName', vars.guildName === 'Cool Guild');
  check('buildIdleReminderVars.idleDuration = 15m', vars.idleDuration === '15 minutes');
  check('buildIdleReminderVars.timeoutDuration = 15m', vars.timeoutDuration === '15 minutes', {
    v: vars.timeoutDuration,
  });
  check(
    'buildIdleReminderVars.firedAtTimestamp uses <t:UNIX:R>',
    vars.firedAtTimestamp === `<t:${Math.floor(now.getTime() / 1000)}:R>`,
    { v: vars.firedAtTimestamp },
  );
  check('buildIdleReminderVars.botName', vars.botName === 'MyBot');

  // Defaults gracefully when objects missing
  const fallbackVars = buildIdleReminderVars({});
  check('buildIdleReminderVars.fallback username', fallbackVars.username === 'there');
  check('buildIdleReminderVars.fallback guildName', fallbackVars.guildName === 'this server');

  logger.info('--- getTemplate (env overrides) ---');
  const baseTpl = getTemplate(TEMPLATE_KEYS.IDLE_REMINDER);
  check(
    'idleReminder template has title',
    typeof baseTpl.title === 'string' && baseTpl.title.length > 0,
  );
  check(
    'idleReminder template has body',
    typeof baseTpl.body === 'string' && baseTpl.body.length > 0,
  );
  check('idleReminder template body has {username}', baseTpl.body.includes('{username}'), {
    body: baseTpl.body,
  });
  check('idleReminder template body has {idleDuration}', baseTpl.body.includes('{idleDuration}'), {
    body: baseTpl.body,
  });

  // Env override
  process.env.REMINDER_IDLE_TITLE = 'CUSTOM TITLE {username}';
  const overridden = getTemplate(TEMPLATE_KEYS.IDLE_REMINDER);
  check(
    'REMINDER_IDLE_TITLE env override applied',
    overridden.title === 'CUSTOM TITLE {username}',
    { title: overridden.title },
  );
  delete process.env.REMINDER_IDLE_TITLE;

  logger.info('--- classifyDmError ---');
  check(
    'classifyDmError(50007) flags unreachable',
    classifyDmError(new FakeDiscordError(50007, 'cannot dm')).unreachable === true,
  );
  check(
    'classifyDmError(10013) flags unreachable',
    classifyDmError(new FakeDiscordError(10013, 'unknown user', 404)).unreachable === true,
  );
  check(
    'classifyDmError(0) does not flag unreachable',
    classifyDmError(new FakeDiscordError(0, 'misc', 500)).unreachable === false,
  );
  check(
    'classifyDmError exposes raw code',
    classifyDmError(new FakeDiscordError(50007, 'x')).code === 50007,
  );
}

async function runIntegrationTests() {
  logger.info('--- ReminderService.sendIdleReminder (integration) ---');

  await clearTestData();

  const sendBehaviors = {
    [USER_OK]: undefined, // success
    [USER_BLOCKED]: { throw: new FakeDiscordError(50007, 'Cannot send messages to this user') },
    [USER_UNKNOWN]: { throw: new FakeDiscordError(10013, 'Unknown User', 404) },
    [USER_BOT]: undefined, // should never be called because user.bot=true short-circuits
  };
  const client = makeMockClient({ sendBehaviors });

  const svc = new ReminderService({
    client,
    activityLogModel: ActivityLog,
    options: { enabled: true, dryRun: false },
  });

  // 1. Success
  const okResult = await svc.sendIdleReminder({
    discordUserId: USER_OK,
    guildId: GUILD,
    timeoutMs: 15 * 60_000,
    idleSince: new Date(Date.now() - 16 * 60_000),
    firedAt: new Date(),
  });
  check('Success: delivered=true', okResult.delivered === true, okResult);
  check('Success: messageId returned', typeof okResult.messageId === 'string', okResult);
  const okSends = client._sends.filter((s) => s.userId === USER_OK);
  check('Success: user.send called exactly once', okSends.length === 1, {
    count: okSends.length,
  });
  check(
    'Success: payload contains embeds[]',
    Array.isArray(okSends[0].payload?.embeds) && okSends[0].payload.embeds.length === 1,
    okSends[0]?.payload,
  );

  const sentLog = await ActivityLog.findOne({
    discordUserId: USER_OK,
    guildId: GUILD,
    activityType: 'dm_reminder_sent',
  }).lean();
  check('Success: dm_reminder_sent row written', Boolean(sentLog), sentLog);
  check(
    'Success: log.metadata.template = idleReminder',
    sentLog?.metadata?.template === 'idleReminder',
    sentLog?.metadata,
  );
  check(
    'Success: log.metadata.messageId matches',
    sentLog?.metadata?.messageId === okResult.messageId,
    sentLog?.metadata,
  );

  // 2. Blocked (50007) -> failure path, classified as unreachable
  const blockedResult = await svc.sendIdleReminder({
    discordUserId: USER_BLOCKED,
    guildId: GUILD,
    timeoutMs: 15 * 60_000,
    idleSince: new Date(Date.now() - 16 * 60_000),
    firedAt: new Date(),
  });
  check('Blocked: delivered=false', blockedResult.delivered === false, blockedResult);
  check('Blocked: reason=send-failed', blockedResult.reason === 'send-failed', blockedResult);
  check('Blocked: errorCode=50007', blockedResult.errorCode === 50007, blockedResult);
  const blockedLog = await ActivityLog.findOne({
    discordUserId: USER_BLOCKED,
    guildId: GUILD,
    activityType: 'dm_reminder_failed',
  }).lean();
  check('Blocked: dm_reminder_failed row written', Boolean(blockedLog), blockedLog);
  check(
    'Blocked: log.metadata.errorCode=50007',
    blockedLog?.metadata?.errorCode === 50007,
    blockedLog?.metadata,
  );
  check(
    'Blocked: log.metadata.unreachable=true',
    blockedLog?.metadata?.unreachable === true,
    blockedLog?.metadata,
  );

  // 3. Unknown user (10013) -> failure path, unreachable
  const unknownResult = await svc.sendIdleReminder({
    discordUserId: USER_UNKNOWN,
    guildId: GUILD,
    timeoutMs: 15 * 60_000,
    idleSince: new Date(Date.now() - 16 * 60_000),
    firedAt: new Date(),
  });
  check('Unknown user: delivered=false', unknownResult.delivered === false, unknownResult);
  check('Unknown user: errorCode=10013', unknownResult.errorCode === 10013, unknownResult);
  const unknownLog = await ActivityLog.findOne({
    discordUserId: USER_UNKNOWN,
    guildId: GUILD,
    activityType: 'dm_reminder_failed',
  }).lean();
  check(
    'Unknown user: log.metadata.unreachable=true',
    unknownLog?.metadata?.unreachable === true,
    unknownLog?.metadata,
  );

  // 4. Bot target -> short-circuit (no send, no log write)
  await clearTestData();
  const botResult = await svc.sendIdleReminder({
    discordUserId: USER_BOT,
    guildId: GUILD,
    timeoutMs: 15 * 60_000,
    idleSince: new Date(Date.now() - 16 * 60_000),
    firedAt: new Date(),
  });
  check('Bot target: delivered=false', botResult.delivered === false, botResult);
  check('Bot target: reason=bot-target', botResult.reason === 'bot-target', botResult);
  const botSends = client._sends.filter((s) => s.userId === USER_BOT);
  check('Bot target: user.send not called', botSends.length === 0, { count: botSends.length });
  const botLogs = await ActivityLog.find({
    discordUserId: USER_BOT,
    guildId: GUILD,
  }).lean();
  check('Bot target: no activity log written', botLogs.length === 0, { count: botLogs.length });

  // 5. Resolve failure -> failure log
  await clearTestData();
  const resolveFailResult = await svc.sendIdleReminder({
    discordUserId: USER_RESOLVE_FAIL,
    guildId: GUILD,
    timeoutMs: 15 * 60_000,
    idleSince: new Date(Date.now() - 16 * 60_000),
    firedAt: new Date(),
  });
  check(
    'Resolve fail: delivered=false reason=resolve-failed',
    resolveFailResult.delivered === false && resolveFailResult.reason === 'resolve-failed',
    resolveFailResult,
  );
  const resolveLog = await ActivityLog.findOne({
    discordUserId: USER_RESOLVE_FAIL,
    guildId: GUILD,
    activityType: 'dm_reminder_failed',
  }).lean();
  check(
    'Resolve fail: dm_reminder_failed row written with reason=resolve-failed',
    resolveLog?.metadata?.reason === 'resolve-failed',
    resolveLog?.metadata,
  );

  // 6. Disabled via config -> no send, no log
  await clearTestData();
  const disabledSvc = new ReminderService({
    client,
    activityLogModel: ActivityLog,
    options: { enabled: false, dryRun: false },
  });
  const disabledResult = await disabledSvc.sendIdleReminder({
    discordUserId: USER_OK,
    guildId: GUILD,
    timeoutMs: 15 * 60_000,
    idleSince: new Date(Date.now() - 16 * 60_000),
    firedAt: new Date(),
  });
  check(
    'Disabled: delivered=false reason=disabled',
    disabledResult.delivered === false && disabledResult.reason === 'disabled',
    disabledResult,
  );
  const disabledLogs = await ActivityLog.find({ guildId: GUILD }).lean();
  check('Disabled: no activity rows written', disabledLogs.length === 0, {
    count: disabledLogs.length,
  });

  // 7. Dry-run -> logs sent row with dryRun=true, never calls user.send
  await clearTestData();
  const dryClient = makeMockClient({ sendBehaviors });
  const drySvc = new ReminderService({
    client: dryClient,
    activityLogModel: ActivityLog,
    options: { enabled: true, dryRun: true },
  });
  const dryResult = await drySvc.sendIdleReminder({
    discordUserId: USER_OK,
    guildId: GUILD,
    timeoutMs: 15 * 60_000,
    idleSince: new Date(Date.now() - 16 * 60_000),
    firedAt: new Date(),
  });
  check(
    'Dry-run: delivered=false reason=dry-run',
    dryResult.delivered === false && dryResult.reason === 'dry-run',
    dryResult,
  );
  check(
    'Dry-run: user.send NOT called',
    dryClient._sends.filter((s) => s.userId === USER_OK).length === 0,
  );
  const dryLog = await ActivityLog.findOne({
    discordUserId: USER_OK,
    guildId: GUILD,
    activityType: 'dm_reminder_sent',
  }).lean();
  check(
    'Dry-run: dm_reminder_sent log written with metadata.dryRun=true',
    dryLog?.metadata?.dryRun === true,
    dryLog?.metadata,
  );

  // 8. No client attached -> safe skip
  const noClientSvc = new ReminderService({
    activityLogModel: ActivityLog,
    options: { enabled: true, dryRun: false },
  });
  const noClientResult = await noClientSvc.sendIdleReminder({
    discordUserId: USER_OK,
    guildId: GUILD,
    timeoutMs: 15 * 60_000,
    idleSince: new Date(Date.now() - 16 * 60_000),
    firedAt: new Date(),
  });
  check(
    'No client: delivered=false reason=no-client',
    noClientResult.delivered === false && noClientResult.reason === 'no-client',
    noClientResult,
  );
}

async function main() {
  await connectDatabase();
  try {
    await runUnitTests();
    await runIntegrationTests();
  } finally {
    // best-effort cleanup
    try {
      await clearTestData();
    } catch (cleanupError) {
      logger.warn('Cleanup failed (non-fatal)', cleanupError);
    }
    await mongoose.connection.close();
    await disconnectDatabase();
  }
  logger.info(`\n--- Reminder Service Tests Summary ---`);
  logger.info(`  passed: ${passed}`);
  logger.info(`  failed: ${failed}`);
  if (failed > 0) process.exit(1);
}

main().catch(async (error) => {
  logger.error('test-reminder-service crashed', error);
  try {
    await disconnectDatabase();
  } catch {
    // ignore
  }
  process.exit(1);
});
