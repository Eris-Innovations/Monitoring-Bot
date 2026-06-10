import { connectDatabase, disconnectDatabase, mongoose } from '../src/database/index.js';
import {
  ActivityLog,
  AppActivityRecord,
  AppSession,
  UserMonitoring,
} from '../src/database/models/index.js';
import {
  AlertService,
  classifyDeliveryError,
  isAlertTypeEnabled,
  isAppMuted,
  resolveEffectivePreferences,
} from '../src/services/alertService.js';
import {
  TEMPLATE_KEYS,
  buildLaunchVars,
  formatRelativeTimestamp,
  getTemplate,
  renderTemplate,
} from '../src/services/alertTemplates.js';
import { AppSessionTracker } from '../src/services/appSessionTracker.js';
import { logger } from '../src/utils/logger.js';

const GUILD = '999999999999999999';
const USER_A = 'f00000000000000001';
const USER_B = 'f00000000000000002';
const BOT_USER = 'f00000000000000003';
const ALERT_CHANNEL_ID = '777000000000000000';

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

// ─── Mock Discord ─────────────────────────────────────────────────────────────

function makeFakeUser({ id, username, bot = false }) {
  const sent = [];
  return {
    id,
    username,
    globalName: username,
    bot,
    sent,
    send: async (payload) => {
      sent.push(payload);
      return { id: `dm_${id}_${sent.length}`, channelId: `dm_channel_${id}` };
    },
  };
}

function makeFakeChannel({ id, sendable = true }) {
  const sent = [];
  const ch = { id, sent };
  if (sendable) {
    ch.send = async (payload) => {
      sent.push(payload);
      return { id: `ch_msg_${id}_${sent.length}`, channelId: id };
    };
  }
  return ch;
}

function makeFakeMember({ user, displayName }) {
  return { displayName: displayName ?? user.username, user };
}

function makeFakeGuild({ id, name, members }) {
  const memberByUserId = new Map(members.map((m) => [m.user.id, m]));
  return {
    id,
    name,
    members: {
      fetch: async (userId) => memberByUserId.get(userId) ?? null,
    },
  };
}

function makeFakeClient({ guilds, channels, botUser }) {
  const guildById = new Map(guilds.map((g) => [g.id, g]));
  const channelById = new Map(channels.map((c) => [c.id, c]));
  // Explicit user registry populated by `_registerUser`. Done at the
  // factory call site (not via guild-member introspection) because guild
  // members in this mock live behind a closed-over fetch fn, not a
  // public collection.
  const allUsers = new Map();
  return {
    user: botUser,
    guilds: {
      cache: new Map(guildById),
      fetch: async (id) => guildById.get(id) ?? null,
    },
    channels: {
      cache: new Map(channelById),
      fetch: async (id) => channelById.get(id) ?? null,
    },
    users: {
      cache: new Map(),
      fetch: async (id) => allUsers.get(id) ?? null,
    },
    _registerUser(user) {
      allUsers.set(user.id, user);
    },
  };
}

// ─── Common state setup helpers ──────────────────────────────────────────────

async function clearTestData() {
  await ActivityLog.deleteMany({ guildId: GUILD });
  await UserMonitoring.deleteMany({ guildId: GUILD });
  await AppSession.deleteMany({ guildId: GUILD });
  await AppActivityRecord.deleteMany({ guildId: GUILD });
}

async function seedUser({ userId, isBot = false, prefs = {} }) {
  await UserMonitoring.updateOne(
    { discordUserId: userId, guildId: GUILD },
    {
      $set: {
        discordUserId: userId,
        guildId: GUILD,
        monitoringEnabled: true,
        monitoringLevel: 'medium',
        isBot,
        notificationPreferences: {
          appAlerts: {
            channelEnabled: prefs.channelEnabled !== false,
            dmEnabled: prefs.dmEnabled === true,
            mutedApps: prefs.mutedApps ?? [],
          },
        },
      },
    },
    { upsert: true },
  );
}

function summaryFor({ type = 'playing', name, applicationId = null, startedAt }) {
  const seenAt = new Date();
  return {
    type,
    key: applicationId ? `app:${applicationId}` : `${type}:${name}`,
    name,
    applicationId,
    details: null,
    state: null,
    url: null,
    startedAt: startedAt ?? null,
    seenAt,
  };
}

// ─── Pure helper tests ───────────────────────────────────────────────────────

async function unitTests() {
  logger.info('--- renderTemplate / getTemplate ---');
  check(
    'renderTemplate substitutes',
    renderTemplate('hi {username}', { username: 'manah' }) === 'hi manah',
  );
  check(
    'renderTemplate leaves unknown placeholders intact',
    renderTemplate('hi {missing}', {}) === 'hi {missing}',
  );
  check(
    'renderTemplate null/undefined preserved as literal',
    renderTemplate('a={x}', { x: null }) === 'a={x}',
  );

  const channelTpl = getTemplate(TEMPLATE_KEYS.APP_LAUNCH_CHANNEL);
  check('channel template has title', typeof channelTpl.title === 'string' && channelTpl.title);
  check('channel template body has {appName}', channelTpl.body.includes('{appName}'));
  check('channel template body has {displayName}', channelTpl.body.includes('{displayName}'));
  check(
    'channel template footer has {startedAtTimestamp}',
    channelTpl.footer.includes('{startedAtTimestamp}'),
  );

  const dmTpl = getTemplate(TEMPLATE_KEYS.APP_LAUNCH_DM);
  check('dm template has body', typeof dmTpl.body === 'string');
  check('dm template body has {appName}', dmTpl.body.includes('{appName}'));
  check('dm template body has {username}', dmTpl.body.includes('{username}'));

  // Env override
  const orig = process.env.APP_ALERT_LAUNCH_CHANNEL_TITLE;
  process.env.APP_ALERT_LAUNCH_CHANNEL_TITLE = 'CustomTitleX';
  check(
    'env override applies to channel title',
    getTemplate(TEMPLATE_KEYS.APP_LAUNCH_CHANNEL).title === 'CustomTitleX',
  );
  if (orig === undefined) delete process.env.APP_ALERT_LAUNCH_CHANNEL_TITLE;
  else process.env.APP_ALERT_LAUNCH_CHANNEL_TITLE = orig;

  logger.info('--- formatRelativeTimestamp ---');
  const now = new Date('2026-06-10T10:00:00Z');
  const out = formatRelativeTimestamp(now);
  check('formatRelativeTimestamp begins with <t:', out.startsWith('<t:'));
  check('formatRelativeTimestamp ends with :R>', out.endsWith(':R>'));
  check(
    'formatRelativeTimestamp encodes correct unix',
    out === `<t:${Math.floor(now.getTime() / 1000)}:R>`,
  );

  logger.info('--- buildLaunchVars ---');
  const fakeUser = { id: 'u1', username: 'manah', globalName: 'Manah' };
  const fakeMember = { displayName: 'Big Boss', user: fakeUser };
  const fakeGuild = { id: 'g1', name: 'My Server' };
  const summary = summaryFor({ name: 'LoL', applicationId: 'lol-id' });
  summary.details = 'In a match';
  summary.state = '12-3-5';
  const vars = buildLaunchVars({
    summary,
    user: fakeUser,
    member: fakeMember,
    guild: fakeGuild,
    botUser: { username: 'BotName' },
    session: { id: 'sess1', startedAt: now },
  });
  check('vars.username = manah', vars.username === 'manah');
  check('vars.displayName uses member.displayName', vars.displayName === 'Big Boss');
  check('vars.appName = LoL', vars.appName === 'LoL');
  check('vars.applicationId set', vars.applicationId === 'lol-id');
  check('vars.activityType = playing', vars.activityType === 'playing');
  check('vars.details preserved', vars.details === 'In a match');
  check('vars.detailsLine has leading newline + separator', vars.detailsLine === '\n> In a match');
  check('vars.stateLine has leading newline + separator', vars.stateLine === '\n> 12-3-5');
  check('vars.botName = BotName', vars.botName === 'BotName');
  check('vars.startedAt is ISO', vars.startedAt === now.toISOString());
  check('vars.guildName = My Server', vars.guildName === 'My Server');

  const blank = buildLaunchVars({
    summary: summaryFor({ name: 'X', applicationId: null }),
    user: { username: null },
    member: null,
    guild: null,
    botUser: null,
  });
  check('vars.detailsLine empty when summary.details null', blank.detailsLine === '');
  check('vars.stateLine empty when summary.state null', blank.stateLine === '');
  check('vars.guildName fallback', blank.guildName === 'this server');
  check('vars.username fallback', blank.username === 'there');
  check('vars.botName fallback', blank.botName === 'Monitoring Bot');

  logger.info('--- isAlertTypeEnabled / isAppMuted ---');
  check(
    'playing enabled in default list',
    isAlertTypeEnabled('playing', { trackTypes: ['playing'] }),
  );
  check(
    'streaming NOT in default list',
    !isAlertTypeEnabled('streaming', { trackTypes: ['playing'] }),
  );
  check('null type → false', !isAlertTypeEnabled(null, { trackTypes: ['playing'] }));
  check('empty trackTypes → false', !isAlertTypeEnabled('playing', { trackTypes: [] }));

  check(
    'isAppMuted: matches by name (case-insensitive)',
    isAppMuted(summaryFor({ name: 'Spotify' }), ['SPOTIFY']),
  );
  check(
    'isAppMuted: matches by applicationId',
    isAppMuted(summaryFor({ name: 'X', applicationId: 'abc123' }), ['ABC123']),
  );
  check(
    'isAppMuted: matches by key',
    isAppMuted(summaryFor({ name: 'X', applicationId: 'abc' }), ['app:abc']),
  );
  check('isAppMuted: no match', !isAppMuted(summaryFor({ name: 'NotMuted' }), ['spotify']));
  check('isAppMuted: empty list → false', !isAppMuted(summaryFor({ name: 'X' }), []));
  check('isAppMuted: null list → false', !isAppMuted(summaryFor({ name: 'X' }), null));

  logger.info('--- resolveEffectivePreferences ---');
  // Global off → both off
  const offBoth = resolveEffectivePreferences({
    globalOptions: { enabled: false, channelEnabled: true, dmDefault: true },
    userPrefs: { channelEnabled: true, dmEnabled: true },
  });
  check('global disabled → channel off', !offBoth.channel);
  check('global disabled → dm off', !offBoth.dm);

  // Global on, user channel off → channel off
  const userChannelOff = resolveEffectivePreferences({
    globalOptions: { enabled: true, channelEnabled: true, dmDefault: false },
    userPrefs: { channelEnabled: false, dmEnabled: false },
  });
  check('user channel off → channel off', !userChannelOff.channel);
  check('user dm off → dm off', !userChannelOff.dm);

  // Global on, user dm on → dm on
  const userDmOn = resolveEffectivePreferences({
    globalOptions: { enabled: true, channelEnabled: true, dmDefault: false },
    userPrefs: { channelEnabled: true, dmEnabled: true },
  });
  check('user dm on → dm on', userDmOn.dm);
  check('user dm on → channel still on', userDmOn.channel);

  // No userPrefs → use defaults
  const noPrefs = resolveEffectivePreferences({
    globalOptions: { enabled: true, channelEnabled: true, dmDefault: true },
    userPrefs: null,
  });
  check('null prefs → channel ON (default)', noPrefs.channel);
  check('null prefs → dm follows global dmDefault=true', noPrefs.dm);

  const noPrefsDmFalse = resolveEffectivePreferences({
    globalOptions: { enabled: true, channelEnabled: true, dmDefault: false },
    userPrefs: null,
  });
  check('null prefs → dm follows global dmDefault=false', !noPrefsDmFalse.dm);

  // mutedApps passthrough
  check(
    'mutedApps array passed through',
    resolveEffectivePreferences({
      globalOptions: { enabled: true, channelEnabled: true },
      userPrefs: { mutedApps: ['spotify'] },
    }).mutedApps.length === 1,
  );

  logger.info('--- classifyDeliveryError ---');
  check('50007 unreachable', classifyDeliveryError({ code: 50007 }).unreachable);
  check('10003 unreachable', classifyDeliveryError({ code: 10003 }).unreachable);
  check('500 not unreachable', !classifyDeliveryError({ code: 500 }).unreachable);
  check('no code → not unreachable', !classifyDeliveryError({}).unreachable);
}

// ─── Integration tests with fake client ──────────────────────────────────────

function makeWiredService({
  channelSendable = true,
  channelMissing = false,
  dmBlocked = false,
  options,
}) {
  const userA = makeFakeUser({ id: USER_A, username: 'usera' });
  const userB = makeFakeUser({ id: USER_B, username: 'userb' });
  const botU = makeFakeUser({ id: BOT_USER, username: 'botuser', bot: true });
  if (dmBlocked) {
    userA.send = async () => {
      const err = new Error('Cannot send messages to this user');
      err.code = 50007;
      throw err;
    };
  }
  const memberA = makeFakeMember({ user: userA, displayName: 'User A Display' });
  const memberB = makeFakeMember({ user: userB, displayName: 'User B Display' });
  const memberBot = makeFakeMember({ user: botU, displayName: 'Bot' });
  const guild = makeFakeGuild({
    id: GUILD,
    name: 'Test Guild',
    members: [memberA, memberB, memberBot],
  });
  const alertChannel = channelMissing
    ? null
    : makeFakeChannel({ id: ALERT_CHANNEL_ID, sendable: channelSendable });

  const client = makeFakeClient({
    guilds: [guild],
    channels: alertChannel ? [alertChannel] : [],
    botUser: { id: 'bot1', username: 'TestBot' },
  });
  client._registerUser(userA);
  client._registerUser(userB);
  client._registerUser(botU);

  const service = new AlertService({
    client,
    options: {
      enabled: true,
      channelEnabled: true,
      channelId: channelMissing ? ALERT_CHANNEL_ID : ALERT_CHANNEL_ID,
      dmDefault: false,
      dedupWindowMs: 60_000,
      trackTypes: ['playing'],
      includeBots: false,
      ...options,
    },
  });
  return { service, client, userA, userB, botU, alertChannel };
}

async function newSessionFiresAlertTest() {
  logger.info('--- New session creation fires alert (channel default on) ---');
  await clearTestData();
  await seedUser({ userId: USER_A });
  const { service, alertChannel } = makeWiredService({});

  const result = await service.notifyAppLaunch({
    discordUserId: USER_A,
    guildId: GUILD,
    summary: summaryFor({ name: 'LoL', applicationId: 'lol-id' }),
    sessionId: 'sess-1',
  });

  check('notify: returned sent=true', result.sent === true);
  check('notify: channel delivered', result.channelDelivered === true);
  check('notify: dm not delivered (default off)', result.dmDelivered === null);

  check('channel.send called once', alertChannel.sent.length === 1);
  check(
    'channel payload has embeds',
    Array.isArray(alertChannel.sent[0]?.embeds) && alertChannel.sent[0].embeds.length === 1,
  );

  const sentRows = await ActivityLog.find({
    discordUserId: USER_A,
    guildId: GUILD,
    activityType: 'app_alert_sent',
  }).lean();
  check('activity_log: 1 app_alert_sent row', sentRows.length === 1);
  check('activity_log: surface=channel', sentRows[0]?.metadata?.surface === 'channel');
  check('activity_log: applicationName=LoL', sentRows[0]?.metadata?.applicationName === 'LoL');
}

async function dmAlertTest() {
  logger.info('--- User opts into DM (dmEnabled=true) ---');
  await clearTestData();
  await seedUser({ userId: USER_A, prefs: { dmEnabled: true } });
  const { service, alertChannel, userA } = makeWiredService({});

  const result = await service.notifyAppLaunch({
    discordUserId: USER_A,
    guildId: GUILD,
    summary: summaryFor({ name: 'LoL', applicationId: 'lol-id' }),
  });

  check('DM opt-in: channel delivered', result.channelDelivered === true);
  check('DM opt-in: dm delivered', result.dmDelivered === true);
  check('DM opt-in: channel sent', alertChannel.sent.length === 1);
  check('DM opt-in: DM sent', userA.sent.length === 1);

  const rows = await ActivityLog.find({
    discordUserId: USER_A,
    activityType: 'app_alert_sent',
  }).lean();
  check('DM opt-in: 2 sent rows (channel + dm)', rows.length === 2);
  const surfaces = new Set(rows.map((r) => r.metadata?.surface));
  check('DM opt-in: surfaces include channel', surfaces.has('channel'));
  check('DM opt-in: surfaces include dm', surfaces.has('dm'));
}

async function channelOptOutTest() {
  logger.info('--- User opts OUT of channel alerts ---');
  await clearTestData();
  await seedUser({ userId: USER_A, prefs: { channelEnabled: false } });
  const { service, alertChannel, userA } = makeWiredService({});

  const result = await service.notifyAppLaunch({
    discordUserId: USER_A,
    guildId: GUILD,
    summary: summaryFor({ name: 'LoL', applicationId: 'lol-id' }),
  });
  check('channel opt-out: not sent', result.sent === false);
  check('channel opt-out: reason=opted-out', result.reason === 'opted-out');
  check('channel opt-out: channel.send not called', alertChannel.sent.length === 0);
  check('channel opt-out: DM not called', userA.sent.length === 0);

  const skipped = await ActivityLog.find({
    discordUserId: USER_A,
    activityType: 'app_alert_skipped',
  }).lean();
  check('channel opt-out: 1 skipped row', skipped.length === 1);
  check('channel opt-out: reason=opted-out', skipped[0]?.metadata?.reason === 'opted-out');
}

async function mutedAppTest() {
  logger.info('--- User mutes specific app ---');
  await clearTestData();
  await seedUser({ userId: USER_A, prefs: { mutedApps: ['Spotify'] } });
  const { service, alertChannel } = makeWiredService({
    options: { trackTypes: ['playing', 'listening'] },
  });

  // Muted app → skipped
  const mutedResult = await service.notifyAppLaunch({
    discordUserId: USER_A,
    guildId: GUILD,
    summary: summaryFor({ type: 'listening', name: 'Spotify', applicationId: 'sp-id' }),
  });
  check('muted: not sent', !mutedResult.sent);
  check('muted: reason=muted', mutedResult.reason === 'muted');
  check('muted: channel.send NOT called', alertChannel.sent.length === 0);

  const skipRows = await ActivityLog.find({
    discordUserId: USER_A,
    activityType: 'app_alert_skipped',
    'metadata.reason': 'muted-app',
  }).lean();
  check('muted: 1 muted-app row in activity_logs', skipRows.length === 1);

  // Non-muted app → sent
  service.resetDedup();
  const nonMutedResult = await service.notifyAppLaunch({
    discordUserId: USER_A,
    guildId: GUILD,
    summary: summaryFor({ name: 'NotMuted', applicationId: 'nm-id' }),
  });
  check('non-muted: sent', nonMutedResult.sent === true);
  check('non-muted: channel delivered', alertChannel.sent.length === 1);
}

async function dedupWindowTest() {
  logger.info('--- Dedup window suppresses rapid repeats ---');
  await clearTestData();
  await seedUser({ userId: USER_A });
  const { service, alertChannel } = makeWiredService({ options: { dedupWindowMs: 60_000 } });

  const sum = summaryFor({ name: 'LoL', applicationId: 'lol-id' });
  const first = await service.notifyAppLaunch({
    discordUserId: USER_A,
    guildId: GUILD,
    summary: sum,
    timestamp: new Date('2026-06-10T10:00:00Z'),
  });
  const second = await service.notifyAppLaunch({
    discordUserId: USER_A,
    guildId: GUILD,
    summary: sum,
    timestamp: new Date('2026-06-10T10:00:30Z'), // within 60s window
  });

  check('first: sent=true', first.sent === true);
  check('second: not sent', second.sent === false);
  check('second: reason=deduped', second.reason === 'deduped');
  check('dedup: only 1 channel.send', alertChannel.sent.length === 1);

  const skipRow = await ActivityLog.findOne({
    discordUserId: USER_A,
    activityType: 'app_alert_skipped',
    'metadata.reason': 'dedup-window',
  }).lean();
  check('dedup: skipped row written', Boolean(skipRow));
  check('dedup: skipped metadata.windowMs == 60000', skipRow?.metadata?.windowMs === 60_000);

  // Outside window → fires
  service.resetDedup();
  const third = await service.notifyAppLaunch({
    discordUserId: USER_A,
    guildId: GUILD,
    summary: sum,
    timestamp: new Date('2026-06-10T10:05:00Z'),
  });
  check('after reset: third send fires', third.sent === true);
  check('after reset: 2 total channel sends', alertChannel.sent.length === 2);
}

async function dedupWindowZeroTest() {
  logger.info('--- dedupWindowMs=0 disables dedup ---');
  await clearTestData();
  await seedUser({ userId: USER_A });
  const { service, alertChannel } = makeWiredService({ options: { dedupWindowMs: 0 } });

  await service.notifyAppLaunch({
    discordUserId: USER_A,
    guildId: GUILD,
    summary: summaryFor({ name: 'X', applicationId: 'x' }),
  });
  await service.notifyAppLaunch({
    discordUserId: USER_A,
    guildId: GUILD,
    summary: summaryFor({ name: 'X', applicationId: 'x' }),
  });
  check('dedup off: 2 channel sends', alertChannel.sent.length === 2);
}

async function trackTypesFilterTest() {
  logger.info('--- trackTypes filter (playing only by default) ---');
  await clearTestData();
  await seedUser({ userId: USER_A });
  const { service, alertChannel } = makeWiredService({ options: { trackTypes: ['playing'] } });

  const result = await service.notifyAppLaunch({
    discordUserId: USER_A,
    guildId: GUILD,
    summary: summaryFor({ type: 'listening', name: 'Spotify', applicationId: 'sp' }),
  });
  check('listening: not sent (filter)', !result.sent);
  check('listening: reason=type-disabled', result.reason === 'type-disabled');
  check('listening: channel.send NOT called', alertChannel.sent.length === 0);
}

async function globalDisabledTest() {
  logger.info('--- Global enabled=false → no-op ---');
  await clearTestData();
  await seedUser({ userId: USER_A });
  const { service, alertChannel } = makeWiredService({ options: { enabled: false } });

  const result = await service.notifyAppLaunch({
    discordUserId: USER_A,
    guildId: GUILD,
    summary: summaryFor({ name: 'X', applicationId: 'x' }),
  });
  check('global off: not sent', !result.sent);
  check('global off: reason=disabled', result.reason === 'disabled');
  check('global off: channel.send NOT called', alertChannel.sent.length === 0);
  check(
    'global off: no activity_log rows',
    (await ActivityLog.countDocuments({ discordUserId: USER_A })) === 0,
  );
}

async function botTargetTest() {
  logger.info('--- Bot target skipped when includeBots=false ---');
  await clearTestData();
  await seedUser({ userId: BOT_USER, isBot: true });
  const { service, alertChannel } = makeWiredService({});

  const result = await service.notifyAppLaunch({
    discordUserId: BOT_USER,
    guildId: GUILD,
    summary: summaryFor({ name: 'X', applicationId: 'x' }),
  });
  check('bot: not sent', !result.sent);
  check('bot: reason=bot-target', result.reason === 'bot-target');
  check('bot: channel.send NOT called', alertChannel.sent.length === 0);
}

async function missingChannelTest() {
  logger.info('--- Missing channel: channel surface fails gracefully, DM still works ---');
  await clearTestData();
  await seedUser({ userId: USER_A, prefs: { dmEnabled: true } });
  const { service, userA } = makeWiredService({ channelMissing: true });

  const result = await service.notifyAppLaunch({
    discordUserId: USER_A,
    guildId: GUILD,
    summary: summaryFor({ name: 'LoL', applicationId: 'lol' }),
  });

  check('missing channel: dm still delivered', result.dmDelivered === true);
  check('missing channel: channel marked not-delivered', result.channelDelivered === false);
  check('missing channel: DM was sent', userA.sent.length === 1);

  const failed = await ActivityLog.find({
    discordUserId: USER_A,
    activityType: 'app_alert_failed',
    'metadata.reason': 'no-channel',
  }).lean();
  check('missing channel: 1 failed row with reason=no-channel', failed.length === 1);
}

async function dmBlockedTest() {
  logger.info('--- DM blocked (50007): channel still works ---');
  await clearTestData();
  await seedUser({ userId: USER_A, prefs: { dmEnabled: true } });
  const { service, alertChannel } = makeWiredService({ dmBlocked: true });

  const result = await service.notifyAppLaunch({
    discordUserId: USER_A,
    guildId: GUILD,
    summary: summaryFor({ name: 'LoL', applicationId: 'lol' }),
  });

  check('dm blocked: channel still delivered', result.channelDelivered === true);
  check('dm blocked: dm not delivered', result.dmDelivered === false);
  check('dm blocked: channel.send was called', alertChannel.sent.length === 1);

  const failed = await ActivityLog.findOne({
    discordUserId: USER_A,
    activityType: 'app_alert_failed',
    'metadata.surface': 'dm',
  }).lean();
  check('dm blocked: failed dm row written', Boolean(failed));
  check('dm blocked: errorCode=50007', failed?.metadata?.errorCode === 50007);
  check('dm blocked: unreachable=true', failed?.metadata?.unreachable === true);
}

// ─── End-to-end: alert fires from AppSessionTracker.openSession ─────────────

// The alert is fire-and-forget, so the test must wait long enough for the
// 5-hop async chain (Mongo prefs query → guild fetch → channel fetch →
// embed send → activity_log write) to settle before asserting. 500ms is
// generous against local Mongo latency.
const ALERT_SETTLE_MS = 500;

async function appSessionIntegrationTest() {
  logger.info('--- AppSessionTracker.openSession → alert on NEW session only ---');
  await clearTestData();
  await seedUser({ userId: USER_A });

  const { service, alertChannel, client } = makeWiredService({});
  // Inject the alert service into the tracker so its lazy resolver gives
  // us THIS service instance (rather than the unattached singleton).
  const tracker = new AppSessionTracker({
    options: {
      enabled: true,
      trackTypes: ['playing'],
      dedupOpen: true,
    },
    alertService: service,
  });

  // First open — should fire alert
  const firstResult = await tracker.openSession({
    discordUserId: USER_A,
    guildId: GUILD,
    summary: summaryFor({ name: 'Hollow Knight', applicationId: 'hk-id' }),
    timestamp: new Date(),
  });
  check('first open: action=opened', firstResult.action === 'opened');
  await new Promise((r) => setTimeout(r, ALERT_SETTLE_MS));
  check('first open: 1 channel.send (alert fired)', alertChannel.sent.length === 1);

  const sentRows = await ActivityLog.find({
    discordUserId: USER_A,
    activityType: 'app_alert_sent',
  }).lean();
  check('first open: 1 app_alert_sent row', sentRows.length === 1);
  check(
    'first open: alert sessionId matches the created session',
    String(sentRows[0]?.metadata?.sessionId) === String(firstResult.sessionId),
  );

  // Repeat the same open WITHOUT clearing — dedupOpen branch triggers,
  // session is refreshed, alert MUST NOT fire (this is the critical
  // restart-resilience guarantee).
  const refreshResult = await tracker.openSession({
    discordUserId: USER_A,
    guildId: GUILD,
    summary: summaryFor({ name: 'Hollow Knight', applicationId: 'hk-id' }),
    timestamp: new Date(Date.now() + 1000),
  });
  await new Promise((r) => setTimeout(r, ALERT_SETTLE_MS));
  check('refresh: action=refreshed', refreshResult.action === 'refreshed');
  check('refresh: channel.send STILL == 1 (no new alert)', alertChannel.sent.length === 1);
  const sentRows2 = await ActivityLog.countDocuments({
    discordUserId: USER_A,
    activityType: 'app_alert_sent',
  });
  check('refresh: still only 1 app_alert_sent row', sentRows2 === 1);

  // Different app — should fire its own alert
  const secondResult = await tracker.openSession({
    discordUserId: USER_A,
    guildId: GUILD,
    summary: summaryFor({ name: 'Counter-Strike', applicationId: 'cs-id' }),
    timestamp: new Date(),
  });
  await new Promise((r) => setTimeout(r, ALERT_SETTLE_MS));
  check('different app: action=opened', secondResult.action === 'opened');
  check('different app: 2 total channel sends', alertChannel.sent.length === 2);

  // Tear down: dispose the client refs so we don't leak references.
  void client;
}

async function alertServiceNullDisablesTest() {
  logger.info('--- AppSessionTracker with alertService=null produces no alerts ---');
  await clearTestData();
  await seedUser({ userId: USER_A });

  const tracker = new AppSessionTracker({
    options: { enabled: true, trackTypes: ['playing'], dedupOpen: true },
    alertService: null,
  });

  const r = await tracker.openSession({
    discordUserId: USER_A,
    guildId: GUILD,
    summary: summaryFor({ name: 'X', applicationId: 'x' }),
    timestamp: new Date(),
  });
  // Wait the same generous window even though we expect no alert — if
  // an alert WERE somehow scheduled, this ensures it's settled before we
  // assert zero rows, preventing a false negative.
  await new Promise((r2) => setTimeout(r2, ALERT_SETTLE_MS));
  check('null alertService: session still opens', r.action === 'opened');
  check(
    'null alertService: 0 app_alert_* rows',
    (await ActivityLog.countDocuments({
      activityType: { $in: ['app_alert_sent', 'app_alert_failed', 'app_alert_skipped'] },
      guildId: GUILD,
    })) === 0,
  );
}

async function preferenceBackfillTest() {
  logger.info('--- User with no notificationPreferences subdoc uses defaults ---');
  await clearTestData();
  // Insert WITHOUT notificationPreferences — simulates a doc from before
  // the migration backfill.
  await UserMonitoring.collection.insertOne({
    discordUserId: USER_A,
    guildId: GUILD,
    monitoringEnabled: true,
    monitoringLevel: 'medium',
    isBot: false,
    statusCounts: { online: 0, idle: 0, dnd: 0, offline: 0 },
    activityCounts: { playing: 0, streaming: 0, listening: 0, watching: 0, competing: 0 },
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  const { service, alertChannel } = makeWiredService({});
  const result = await service.notifyAppLaunch({
    discordUserId: USER_A,
    guildId: GUILD,
    summary: summaryFor({ name: 'LoL', applicationId: 'lol' }),
  });
  check('no-prefs user: channel delivered (default=on)', result.channelDelivered === true);
  check('no-prefs user: dm not delivered (default=off)', result.dmDelivered === null);
  check('no-prefs user: 1 channel.send', alertChannel.sent.length === 1);
}

async function main() {
  await connectDatabase();
  try {
    await unitTests();
    await newSessionFiresAlertTest();
    await dmAlertTest();
    await channelOptOutTest();
    await mutedAppTest();
    await dedupWindowTest();
    await dedupWindowZeroTest();
    await trackTypesFilterTest();
    await globalDisabledTest();
    await botTargetTest();
    await missingChannelTest();
    await dmBlockedTest();
    await appSessionIntegrationTest();
    await alertServiceNullDisablesTest();
    await preferenceBackfillTest();
  } finally {
    try {
      await clearTestData();
    } catch (cleanupError) {
      logger.warn('Cleanup failed (non-fatal)', cleanupError);
    }
    await mongoose.connection.close();
    await disconnectDatabase();
  }
  logger.info(`\n--- App Alert Tests Summary ---`);
  logger.info(`  passed: ${passed}`);
  logger.info(`  failed: ${failed}`);
  if (failed > 0) process.exit(1);
}

main().catch(async (error) => {
  logger.error('test-app-alerts crashed', error);
  try {
    await disconnectDatabase();
  } catch {
    // ignore
  }
  process.exit(1);
});
