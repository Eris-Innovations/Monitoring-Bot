import { connectDatabase, disconnectDatabase, mongoose } from '../src/database/index.js';
import { ActivityLog, UserMonitoring } from '../src/database/models/index.js';
import {
  PresenceAlertService,
  isTransitionEnabled,
  isTransitionMuted,
  resolveEffectivePreferences,
} from '../src/services/presenceAlertService.js';
import {
  TEMPLATE_KEYS,
  buildStatusVars,
  formatAwayDuration,
  formatRelativeTimestamp,
  getTemplate,
  renderTemplate,
  templateKeyFor,
} from '../src/services/presenceAlertTemplates.js';
import { PresenceTracker } from '../src/services/presenceTracker.js';
import { logger } from '../src/utils/logger.js';

const GUILD = '999999999999999998';
const USER_A = 'e00000000000000001';
const USER_B = 'e00000000000000002';
const BOT_USER = 'e00000000000000003';
const ALERT_CHANNEL_ID = '777000000000000016';

const ALERT_SETTLE_MS = 500;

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

// ── Fakes ────────────────────────────────────────────────────────────────────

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

function makeFakeChannel({ id, sendable = true, failNext = false, failCode = null }) {
  const sent = [];
  const ch = { id, sent, isTextBased: () => sendable };
  if (sendable) {
    ch.send = async (payload) => {
      if (failNext) {
        const err = new Error('forced channel failure');
        if (failCode) err.code = failCode;
        throw err;
      }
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

// ── Setup helpers ────────────────────────────────────────────────────────────

async function clearTestData() {
  await ActivityLog.deleteMany({ guildId: GUILD });
  await UserMonitoring.deleteMany({ guildId: GUILD });
}

async function seedUser({ userId, isBot = false, prefs = {}, monitoringFields = {} }) {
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
          presenceAlerts: {
            channelEnabled: prefs.channelEnabled !== false,
            dmEnabled: prefs.dmEnabled === true,
            mutedTransitions: prefs.mutedTransitions ?? [],
          },
        },
        ...monitoringFields,
      },
    },
    { upsert: true },
  );
}

function transitionFor({
  userId,
  previousStatus,
  currentStatus,
  isBot = false,
  timestamp = new Date(),
}) {
  return {
    discordUserId: userId,
    guildId: GUILD,
    previousStatus,
    currentStatus,
    isBot,
    timestamp,
    clientStatus: {},
    activities: [],
  };
}

// ── Pure helper tests ────────────────────────────────────────────────────────

async function unitTests() {
  logger.info('--- renderTemplate / getTemplate ---');
  check(
    'renderTemplate substitutes',
    renderTemplate('hi {displayName}', { displayName: 'manah' }) === 'hi manah',
  );
  check(
    'renderTemplate leaves unknown placeholders intact',
    renderTemplate('hi {missing}', {}) === 'hi {missing}',
  );
  check(
    'renderTemplate null preserves placeholder',
    renderTemplate('a={x}', { x: null }) === 'a={x}',
  );

  const onlineTpl = getTemplate(TEMPLATE_KEYS.STATUS_ONLINE_CHANNEL);
  check('online channel template has title', typeof onlineTpl.title === 'string');
  check('online channel template has body', typeof onlineTpl.body === 'string');
  check(
    'online channel template body mentions displayName placeholder',
    onlineTpl.body.includes('{displayName}'),
  );

  const offlineDm = getTemplate(TEMPLATE_KEYS.STATUS_OFFLINE_DM);
  check('offline DM template renders', typeof offlineDm.body === 'string');
  check('offline DM body mentions username', offlineDm.body.includes('{username}'));

  let threw = false;
  try {
    getTemplate('not_a_template');
  } catch {
    threw = true;
  }
  check('getTemplate("bogus") throws', threw);

  logger.info('--- templateKeyFor ---');
  check(
    'templateKeyFor("online","channel") === STATUS_ONLINE_CHANNEL',
    templateKeyFor('online', 'channel') === TEMPLATE_KEYS.STATUS_ONLINE_CHANNEL,
  );
  check(
    'templateKeyFor("online","dm") === STATUS_ONLINE_DM',
    templateKeyFor('online', 'dm') === TEMPLATE_KEYS.STATUS_ONLINE_DM,
  );
  check(
    'templateKeyFor("offline","channel") === STATUS_OFFLINE_CHANNEL',
    templateKeyFor('offline', 'channel') === TEMPLATE_KEYS.STATUS_OFFLINE_CHANNEL,
  );
  check(
    'templateKeyFor("idle","dm") === STATUS_IDLE_DM',
    templateKeyFor('idle', 'dm') === TEMPLATE_KEYS.STATUS_IDLE_DM,
  );
  check(
    'templateKeyFor("dnd","channel") === STATUS_DND_CHANNEL',
    templateKeyFor('dnd', 'channel') === TEMPLATE_KEYS.STATUS_DND_CHANNEL,
  );
  check('templateKeyFor unknown status → null', templateKeyFor('streaming', 'channel') === null);
  check('templateKeyFor unknown surface → null', templateKeyFor('online', 'webhook') === null);

  logger.info('--- formatAwayDuration ---');
  check('formatAwayDuration(0) → null', formatAwayDuration(0) === null);
  check('formatAwayDuration(-1) → null', formatAwayDuration(-1) === null);
  check('formatAwayDuration(NaN) → null', formatAwayDuration(NaN) === null);
  check('formatAwayDuration(5000) → "5s"', formatAwayDuration(5000) === '5s');
  check('formatAwayDuration(75_000) → "1m"', formatAwayDuration(75_000) === '1m');
  check('formatAwayDuration(3_600_000) → "1h"', formatAwayDuration(3_600_000) === '1h');
  check('formatAwayDuration(3_900_000) → "1h 5m"', formatAwayDuration(3_900_000) === '1h 5m');
  check('formatAwayDuration(86_400_000) → "1d"', formatAwayDuration(86_400_000) === '1d');
  check('formatAwayDuration(90_000_000) → "1d 1h"', formatAwayDuration(90_000_000) === '1d 1h');

  logger.info('--- formatRelativeTimestamp ---');
  const tsString = formatRelativeTimestamp(new Date('2025-01-01T00:00:00Z'));
  check('formatRelativeTimestamp returns <t:UNIX:R>', /^<t:\d+:R>$/.test(tsString));
  check(
    'formatRelativeTimestamp(invalid) → empty string',
    formatRelativeTimestamp(new Date('not-a-date')) === '',
  );

  logger.info('--- isTransitionEnabled ---');
  const optsOnlyOnline = {
    notifyOnline: true,
    notifyOffline: false,
    notifyIdle: false,
    notifyDnd: false,
  };
  check('onlyOnline: online → true', isTransitionEnabled('online', optsOnlyOnline) === true);
  check('onlyOnline: offline → false', isTransitionEnabled('offline', optsOnlyOnline) === false);
  check('onlyOnline: idle → false', isTransitionEnabled('idle', optsOnlyOnline) === false);

  const optsAll = {
    notifyOnline: true,
    notifyOffline: true,
    notifyIdle: true,
    notifyDnd: true,
  };
  check('all: online', isTransitionEnabled('online', optsAll));
  check('all: offline', isTransitionEnabled('offline', optsAll));
  check('all: idle', isTransitionEnabled('idle', optsAll));
  check('all: dnd', isTransitionEnabled('dnd', optsAll));
  check('null → false', isTransitionEnabled(null, optsAll) === false);
  check('unknown status → false', isTransitionEnabled('streaming', optsAll) === false);

  logger.info('--- isTransitionEnabled: trackTransitions overrides toggles ---');
  const optsExplicit = {
    notifyOnline: false, // toggles ALL off
    notifyOffline: false,
    notifyIdle: false,
    notifyDnd: false,
    trackTransitions: ['idle'], // ...but the explicit list wins
  };
  check(
    'explicit list wins: idle → true even with toggle off',
    isTransitionEnabled('idle', optsExplicit) === true,
  );
  check(
    'explicit list: online → false (not in list)',
    isTransitionEnabled('online', optsExplicit) === false,
  );

  logger.info('--- isTransitionMuted ---');
  check('empty list → not muted', isTransitionMuted('online', []) === false);
  check('undefined list → not muted', isTransitionMuted('online', undefined) === false);
  check('idle in [idle] → muted', isTransitionMuted('idle', ['idle']) === true);
  check('case-insensitive: IDLE in [idle]', isTransitionMuted('IDLE', ['idle']) === true);
  check('case-insensitive: idle in [IDLE]', isTransitionMuted('idle', ['IDLE']) === true);
  check('online not in [idle, dnd]', isTransitionMuted('online', ['idle', 'dnd']) === false);

  logger.info('--- resolveEffectivePreferences ---');
  const e1 = resolveEffectivePreferences({
    globalOptions: { enabled: true, channelEnabled: true, dmDefault: false },
    userPrefs: null,
  });
  check('null prefs: channel=true', e1.channel === true);
  check('null prefs: dm=false (dmDefault=false)', e1.dm === false);
  check(
    'null prefs: mutedTransitions=[]',
    Array.isArray(e1.mutedTransitions) && e1.mutedTransitions.length === 0,
  );

  const e2 = resolveEffectivePreferences({
    globalOptions: { enabled: true, channelEnabled: true, dmDefault: false },
    userPrefs: { channelEnabled: false },
  });
  check('user channelEnabled=false → channel=false', e2.channel === false);

  const e3 = resolveEffectivePreferences({
    globalOptions: { enabled: true, channelEnabled: true, dmDefault: false },
    userPrefs: { dmEnabled: true },
  });
  check('user dmEnabled=true → dm=true', e3.dm === true);

  const e4 = resolveEffectivePreferences({
    globalOptions: { enabled: false, channelEnabled: true, dmDefault: true },
    userPrefs: { channelEnabled: true, dmEnabled: true },
  });
  check('global disabled: channel=false', e4.channel === false);
  check('global disabled: dm=false', e4.dm === false);

  const e5 = resolveEffectivePreferences({
    globalOptions: { enabled: true, channelEnabled: false, dmDefault: false },
    userPrefs: { channelEnabled: true },
  });
  check('global channelEnabled=false vetoes user channelEnabled=true', e5.channel === false);

  const e6 = resolveEffectivePreferences({
    globalOptions: { enabled: true, channelEnabled: true, dmDefault: true },
    userPrefs: null,
  });
  check('dmDefault=true with null prefs: dm=true', e6.dm === true);

  logger.info('--- buildStatusVars ---');
  const fakeUser = { username: 'manah', globalName: 'Manah', id: USER_A };
  const fakeMember = { displayName: 'Manah', user: fakeUser };
  const fakeGuild = { name: 'TestGuild', id: GUILD };
  const t1 = transitionFor({
    userId: USER_A,
    previousStatus: 'offline',
    currentStatus: 'online',
    timestamp: new Date('2025-01-01T12:00:00Z'),
  });
  const vars = buildStatusVars({
    transition: t1,
    user: fakeUser,
    member: fakeMember,
    guild: fakeGuild,
    botUser: { username: 'MonBot' },
    monitoring: { lastOfflineAt: new Date('2025-01-01T10:00:00Z') },
  });
  check('vars.displayName=Manah', vars.displayName === 'Manah');
  check('vars.guildName=TestGuild', vars.guildName === 'TestGuild');
  check('vars.previousStatus=offline', vars.previousStatus === 'offline');
  check('vars.currentStatus=online', vars.currentStatus === 'online');
  check('vars.awayDuration=2h', vars.awayDuration === '2h');
  check('vars.awayLine starts with " after"', vars.awayLine === ' after 2h away');
  check('vars.botName=MonBot', vars.botName === 'MonBot');

  // Offline path: uses sessionLine, not awayLine.
  const t2 = transitionFor({
    userId: USER_A,
    previousStatus: 'online',
    currentStatus: 'offline',
    timestamp: new Date('2025-01-01T13:00:00Z'),
  });
  const vars2 = buildStatusVars({
    transition: t2,
    user: fakeUser,
    member: fakeMember,
    guild: fakeGuild,
    botUser: { username: 'MonBot' },
    monitoring: { lastOnlineAt: new Date('2025-01-01T12:00:00Z') },
  });
  check('offline: sessionDuration=1h', vars2.sessionDuration === '1h');
  check('offline: sessionLine non-empty', vars2.sessionLine === ' (session length: 1h)');
  check('offline: awayLine empty', vars2.awayLine === '');

  // No monitoring doc → empty lines, no crash.
  const t3 = transitionFor({
    userId: USER_A,
    previousStatus: null,
    currentStatus: 'online',
  });
  const vars3 = buildStatusVars({
    transition: t3,
    user: fakeUser,
    member: fakeMember,
    guild: fakeGuild,
    botUser: { username: 'MonBot' },
    monitoring: null,
  });
  check('no monitoring: awayLine=""', vars3.awayLine === '');
  check('no monitoring: sessionLine=""', vars3.sessionLine === '');

  logger.info('--- Env override on template ---');
  process.env.PRESENCE_ALERT_ONLINE_CHANNEL_TITLE = 'WB!';
  const overridden = getTemplate(TEMPLATE_KEYS.STATUS_ONLINE_CHANNEL);
  check('env override title applied', overridden.title === 'WB!');
  delete process.env.PRESENCE_ALERT_ONLINE_CHANNEL_TITLE;
  const restored = getTemplate(TEMPLATE_KEYS.STATUS_ONLINE_CHANNEL);
  check('env override cleared', restored.title !== 'WB!');
}

// ── Service helpers (no-DB) ──────────────────────────────────────────────────

function buildService(opts) {
  return new PresenceAlertService({
    options: {
      enabled: true,
      channelEnabled: true,
      channelId: ALERT_CHANNEL_ID,
      dmDefault: false,
      notifyOnline: true,
      notifyOffline: true,
      notifyIdle: false,
      notifyDnd: false,
      trackTransitions: null,
      dedupWindowMs: 60_000,
      includeBots: false,
      ...opts,
    },
  });
}

function defaultFakeWorld() {
  const user = makeFakeUser({ id: USER_A, username: 'manah' });
  const member = makeFakeMember({ user });
  const guild = makeFakeGuild({ id: GUILD, name: 'TestGuild', members: [member] });
  const channel = makeFakeChannel({ id: ALERT_CHANNEL_ID });
  const botUser = makeFakeUser({ id: BOT_USER, username: 'MonBot', bot: true });
  const client = makeFakeClient({ guilds: [guild], channels: [channel], botUser });
  client._registerUser(user);
  return { user, member, guild, channel, botUser, client };
}

// ── Dedup unit tests ─────────────────────────────────────────────────────────

async function dedupUnitTests() {
  logger.info('--- _checkAndUpdateDedup (unit) ---');
  const svc = buildService({});
  const t = new Date('2025-01-01T12:00:00Z');
  check('first → not dedup', svc._checkAndUpdateDedup('k', t) === false);
  check(
    'second within window → dedup',
    svc._checkAndUpdateDedup('k', new Date(t.getTime() + 1000)) === true,
  );
  check(
    'after window → not dedup',
    svc._checkAndUpdateDedup('k', new Date(t.getTime() + svc.options.dedupWindowMs + 1000)) ===
      false,
  );
  check(
    'different key → not dedup',
    svc._checkAndUpdateDedup('k2', new Date(t.getTime() + 1000)) === false,
  );

  const noDedup = buildService({ dedupWindowMs: 0 });
  check(
    'window=0: never dedup',
    noDedup._checkAndUpdateDedup('k', t) === false &&
      noDedup._checkAndUpdateDedup('k', t) === false,
  );

  svc.resetDedup();
  check(
    'reset clears state',
    svc._checkAndUpdateDedup('k', new Date(t.getTime() + 1000)) === false,
  );
}

// ── Integration tests ────────────────────────────────────────────────────────

async function onlineReturnTest() {
  logger.info('--- Online return: channel + DM dispatch ---');
  await clearTestData();
  const lastOffline = new Date(Date.now() - 60 * 60 * 1000); // 1h ago
  await seedUser({
    userId: USER_A,
    prefs: { channelEnabled: true, dmEnabled: true },
    monitoringFields: { lastOfflineAt: lastOffline },
  });
  const { user, channel, client } = defaultFakeWorld();
  const service = new PresenceAlertService({
    client,
    options: {
      enabled: true,
      channelEnabled: true,
      channelId: ALERT_CHANNEL_ID,
      dmDefault: false,
      notifyOnline: true,
      notifyOffline: true,
      notifyIdle: false,
      notifyDnd: false,
      dedupWindowMs: 60_000,
      includeBots: false,
    },
  });
  const result = await service.notifyStatusChange(
    transitionFor({
      userId: USER_A,
      previousStatus: 'offline',
      currentStatus: 'online',
    }),
  );
  check('online: sent=true', result.sent === true);
  check('online: channelDelivered=true', result.channelDelivered === true);
  check('online: dmDelivered=true', result.dmDelivered === true);
  check('online: 1 channel.send', channel.sent.length === 1);
  check('online: 1 user.send', user.sent.length === 1);
  // Audit rows
  const sent = await ActivityLog.find({
    guildId: GUILD,
    activityType: 'presence_alert_sent',
  }).lean();
  check('online: 2 presence_alert_sent rows', sent.length === 2);
  const surfaces = new Set(sent.map((r) => r.metadata?.surface));
  check('online: surfaces include channel + dm', surfaces.has('channel') && surfaces.has('dm'));
  const channelRow = sent.find((r) => r.metadata?.surface === 'channel');
  check(
    'online: channelRow currentStatus=online',
    channelRow?.metadata?.currentStatus === 'online',
  );
  check(
    'online: channelRow previousStatus=offline',
    channelRow?.metadata?.previousStatus === 'offline',
  );
  check(
    'online: channelRow awayDurationMs present',
    typeof channelRow?.metadata?.awayDurationMs === 'number' &&
      channelRow.metadata.awayDurationMs > 0,
  );
  check(
    'online: title rendered from template',
    typeof channelRow?.metadata?.title === 'string' && channelRow.metadata.title.length > 0,
  );
}

async function offlineTest() {
  logger.info('--- Offline notification ---');
  await clearTestData();
  await seedUser({
    userId: USER_A,
    prefs: { channelEnabled: true, dmEnabled: false },
    monitoringFields: {
      lastOnlineAt: new Date(Date.now() - 30 * 60 * 1000), // 30m ago
    },
  });
  const { user, channel, client } = defaultFakeWorld();
  const service = new PresenceAlertService({
    client,
    options: {
      enabled: true,
      channelEnabled: true,
      channelId: ALERT_CHANNEL_ID,
      dmDefault: false,
      notifyOnline: true,
      notifyOffline: true,
      notifyIdle: false,
      notifyDnd: false,
      dedupWindowMs: 60_000,
      includeBots: false,
    },
  });
  const result = await service.notifyStatusChange(
    transitionFor({
      userId: USER_A,
      previousStatus: 'online',
      currentStatus: 'offline',
    }),
  );
  check('offline: sent=true', result.sent === true);
  check('offline: channelDelivered=true', result.channelDelivered === true);
  check('offline: dmDelivered=null (opt-out)', result.dmDelivered === null);
  check('offline: 1 channel.send', channel.sent.length === 1);
  check('offline: 0 user.send', user.sent.length === 0);
  const row = await ActivityLog.findOne({
    guildId: GUILD,
    activityType: 'presence_alert_sent',
    'metadata.surface': 'channel',
  }).lean();
  check('offline: row currentStatus=offline', row?.metadata?.currentStatus === 'offline');
  check(
    'offline: row sessionDurationMs > 0',
    typeof row?.metadata?.sessionDurationMs === 'number' && row.metadata.sessionDurationMs > 0,
  );
}

async function activityAlertsIdleDndTest() {
  logger.info('--- Activity alerts: idle / dnd opt-in ---');
  await clearTestData();
  await seedUser({ userId: USER_A, prefs: { channelEnabled: true, dmEnabled: false } });
  const { channel, client } = defaultFakeWorld();
  const service = new PresenceAlertService({
    client,
    options: {
      enabled: true,
      channelEnabled: true,
      channelId: ALERT_CHANNEL_ID,
      dmDefault: false,
      notifyOnline: true,
      notifyOffline: true,
      notifyIdle: true, // opted in
      notifyDnd: true,
      dedupWindowMs: 0, // disable dedup for this test
      includeBots: false,
    },
  });

  await service.notifyStatusChange(
    transitionFor({
      userId: USER_A,
      previousStatus: 'online',
      currentStatus: 'idle',
    }),
  );
  await service.notifyStatusChange(
    transitionFor({
      userId: USER_A,
      previousStatus: 'idle',
      currentStatus: 'dnd',
    }),
  );
  check('idle/dnd: 2 channel.send', channel.sent.length === 2);
  const rows = await ActivityLog.find({
    guildId: GUILD,
    activityType: 'presence_alert_sent',
  })
    .sort({ timestamp: 1 })
    .lean();
  check('idle/dnd: 2 sent rows', rows.length === 2);
  const statuses = rows.map((r) => r.metadata?.currentStatus);
  check(
    'idle/dnd: statuses include idle + dnd',
    statuses.includes('idle') && statuses.includes('dnd'),
  );

  // Off again — verify they go silent.
  channel.sent.length = 0;
  await ActivityLog.deleteMany({ guildId: GUILD });
  const offService = new PresenceAlertService({
    client,
    options: {
      enabled: true,
      channelEnabled: true,
      channelId: ALERT_CHANNEL_ID,
      dmDefault: false,
      notifyOnline: true,
      notifyOffline: true,
      notifyIdle: false,
      notifyDnd: false,
      dedupWindowMs: 0,
      includeBots: false,
    },
  });
  const r1 = await offService.notifyStatusChange(
    transitionFor({
      userId: USER_A,
      previousStatus: 'online',
      currentStatus: 'idle',
    }),
  );
  check('idle disabled: reason=transition-disabled', r1.reason === 'transition-disabled');
  check('idle disabled: channel.send not called', channel.sent.length === 0);
  const skipCount = await ActivityLog.countDocuments({ guildId: GUILD });
  check('idle disabled: no activity rows', skipCount === 0);
}

async function dedupTest() {
  logger.info('--- Dedup: rapid flap suppressed ---');
  await clearTestData();
  await seedUser({ userId: USER_A, prefs: { channelEnabled: true, dmEnabled: false } });
  const { channel, client } = defaultFakeWorld();
  const service = new PresenceAlertService({
    client,
    options: {
      enabled: true,
      channelEnabled: true,
      channelId: ALERT_CHANNEL_ID,
      dmDefault: false,
      notifyOnline: true,
      notifyOffline: true,
      notifyIdle: false,
      notifyDnd: false,
      dedupWindowMs: 60_000,
      includeBots: false,
    },
  });
  const first = await service.notifyStatusChange(
    transitionFor({
      userId: USER_A,
      previousStatus: 'offline',
      currentStatus: 'online',
    }),
  );
  const second = await service.notifyStatusChange(
    transitionFor({
      userId: USER_A,
      previousStatus: 'offline',
      currentStatus: 'online',
    }),
  );
  check('dedup: first sent=true', first.sent === true);
  check('dedup: second sent=false', second.sent === false);
  check('dedup: second reason=deduped', second.reason === 'deduped');
  check('dedup: only 1 channel.send', channel.sent.length === 1);
  const skipped = await ActivityLog.findOne({
    guildId: GUILD,
    activityType: 'presence_alert_skipped',
    'metadata.reason': 'dedup-window',
  }).lean();
  check('dedup: skipped row written', Boolean(skipped));
  check('dedup: skipped windowMs=60000', skipped?.metadata?.windowMs === 60_000);

  // Different target status → distinct key, NOT deduped.
  const third = await service.notifyStatusChange(
    transitionFor({
      userId: USER_A,
      previousStatus: 'online',
      currentStatus: 'offline',
    }),
  );
  check('dedup: distinct target → sent', third.sent === true);
  check('dedup: now 2 channel.send', channel.sent.length === 2);
}

async function mutedTransitionTest() {
  logger.info('--- User muted a specific transition ---');
  await clearTestData();
  await seedUser({
    userId: USER_A,
    prefs: { channelEnabled: true, dmEnabled: false, mutedTransitions: ['idle'] },
  });
  const { channel, client } = defaultFakeWorld();
  const service = new PresenceAlertService({
    client,
    options: {
      enabled: true,
      channelEnabled: true,
      channelId: ALERT_CHANNEL_ID,
      dmDefault: false,
      notifyOnline: true,
      notifyOffline: true,
      notifyIdle: true, // globally on...
      notifyDnd: false,
      dedupWindowMs: 0,
      includeBots: false,
    },
  });
  const result = await service.notifyStatusChange(
    transitionFor({
      userId: USER_A,
      previousStatus: 'online',
      currentStatus: 'idle',
    }),
  );
  check('muted: sent=false', result.sent === false);
  check('muted: reason=muted', result.reason === 'muted');
  check('muted: channel.send NOT called', channel.sent.length === 0);
  const skipped = await ActivityLog.findOne({
    guildId: GUILD,
    activityType: 'presence_alert_skipped',
    'metadata.reason': 'muted-transition',
  }).lean();
  check('muted: skipped row written', Boolean(skipped));

  // Online still works — only idle was muted.
  const result2 = await service.notifyStatusChange(
    transitionFor({
      userId: USER_A,
      previousStatus: 'offline',
      currentStatus: 'online',
    }),
  );
  check('muted: online still sent', result2.sent === true);
  check('muted: now 1 channel.send', channel.sent.length === 1);
}

async function optedOutTest() {
  logger.info('--- User opted out of both surfaces ---');
  await clearTestData();
  await seedUser({
    userId: USER_A,
    prefs: { channelEnabled: false, dmEnabled: false },
  });
  const { channel, client, user } = defaultFakeWorld();
  const service = new PresenceAlertService({
    client,
    options: {
      enabled: true,
      channelEnabled: true,
      channelId: ALERT_CHANNEL_ID,
      dmDefault: false,
      notifyOnline: true,
      notifyOffline: true,
      notifyIdle: false,
      notifyDnd: false,
      dedupWindowMs: 0,
      includeBots: false,
    },
  });
  const result = await service.notifyStatusChange(
    transitionFor({
      userId: USER_A,
      previousStatus: 'offline',
      currentStatus: 'online',
    }),
  );
  check('opt-out: sent=false', result.sent === false);
  check('opt-out: reason=opted-out', result.reason === 'opted-out');
  check('opt-out: channel.send NOT called', channel.sent.length === 0);
  check('opt-out: user.send NOT called', user.sent.length === 0);
  const skipped = await ActivityLog.findOne({
    guildId: GUILD,
    activityType: 'presence_alert_skipped',
    'metadata.reason': 'opted-out',
  }).lean();
  check('opt-out: skipped row written', Boolean(skipped));
}

async function botTargetTest() {
  logger.info('--- Bot target skipped when includeBots=false ---');
  await clearTestData();
  await seedUser({ userId: USER_A, isBot: true });
  const { channel, client } = defaultFakeWorld();
  const service = new PresenceAlertService({
    client,
    options: {
      enabled: true,
      channelEnabled: true,
      channelId: ALERT_CHANNEL_ID,
      dmDefault: false,
      notifyOnline: true,
      notifyOffline: true,
      notifyIdle: false,
      notifyDnd: false,
      dedupWindowMs: 0,
      includeBots: false,
    },
  });
  const result = await service.notifyStatusChange(
    transitionFor({
      userId: USER_A,
      previousStatus: 'offline',
      currentStatus: 'online',
      isBot: true,
    }),
  );
  check('bot: sent=false', result.sent === false);
  check('bot: reason=bot-target', result.reason === 'bot-target');
  check('bot: channel.send NOT called', channel.sent.length === 0);
}

async function globalDisabledTest() {
  logger.info('--- Global enabled=false → silent ---');
  await clearTestData();
  await seedUser({ userId: USER_A });
  const { channel, client } = defaultFakeWorld();
  const service = new PresenceAlertService({
    client,
    options: {
      enabled: false,
      channelEnabled: true,
      channelId: ALERT_CHANNEL_ID,
      dmDefault: false,
      notifyOnline: true,
      notifyOffline: true,
      notifyIdle: false,
      notifyDnd: false,
      dedupWindowMs: 0,
      includeBots: false,
    },
  });
  const result = await service.notifyStatusChange(
    transitionFor({
      userId: USER_A,
      previousStatus: 'offline',
      currentStatus: 'online',
    }),
  );
  check('global off: sent=false', result.sent === false);
  check('global off: reason=disabled', result.reason === 'disabled');
  check('global off: channel.send NOT called', channel.sent.length === 0);
  const count = await ActivityLog.countDocuments({ guildId: GUILD });
  check('global off: no activity rows', count === 0);
}

async function missingChannelTest() {
  logger.info('--- Missing channel: channel surface fails, DM still works ---');
  await clearTestData();
  await seedUser({
    userId: USER_A,
    prefs: { channelEnabled: true, dmEnabled: true },
  });
  const { user } = defaultFakeWorld();
  const botUser = makeFakeUser({ id: BOT_USER, username: 'MonBot', bot: true });
  const member = makeFakeMember({ user });
  const guild = makeFakeGuild({ id: GUILD, name: 'TestGuild', members: [member] });
  // No channels at all — channels.fetch returns null.
  const client = makeFakeClient({ guilds: [guild], channels: [], botUser });
  client._registerUser(user);

  const service = new PresenceAlertService({
    client,
    options: {
      enabled: true,
      channelEnabled: true,
      channelId: ALERT_CHANNEL_ID,
      dmDefault: false,
      notifyOnline: true,
      notifyOffline: true,
      notifyIdle: false,
      notifyDnd: false,
      dedupWindowMs: 0,
      includeBots: false,
    },
  });
  const result = await service.notifyStatusChange(
    transitionFor({
      userId: USER_A,
      previousStatus: 'offline',
      currentStatus: 'online',
    }),
  );
  check('missing channel: dm still delivered', result.dmDelivered === true);
  check('missing channel: channel marked not-delivered', result.channelDelivered === false);
  check('missing channel: DM was sent', user.sent.length === 1);
  const failed = await ActivityLog.findOne({
    guildId: GUILD,
    activityType: 'presence_alert_failed',
    'metadata.reason': 'no-channel',
  }).lean();
  check('missing channel: 1 failed row with reason=no-channel', Boolean(failed));
}

async function dmBlockedTest() {
  logger.info('--- DM blocked (50007): channel still works ---');
  await clearTestData();
  await seedUser({
    userId: USER_A,
    prefs: { channelEnabled: true, dmEnabled: true },
  });
  const { channel } = defaultFakeWorld();
  // Override user with one that throws 50007 on .send().
  const blockingUser = {
    id: USER_A,
    username: 'manah',
    globalName: 'Manah',
    bot: false,
    send: async () => {
      const err = new Error('Cannot send messages to this user');
      err.code = 50007;
      throw err;
    },
  };
  const member = makeFakeMember({ user: blockingUser });
  const guild = makeFakeGuild({ id: GUILD, name: 'TestGuild', members: [member] });
  const replacedClient = makeFakeClient({
    guilds: [guild],
    channels: [channel],
    botUser: makeFakeUser({ id: BOT_USER, username: 'MonBot', bot: true }),
  });
  replacedClient._registerUser(blockingUser);

  const service = new PresenceAlertService({
    client: replacedClient,
    options: {
      enabled: true,
      channelEnabled: true,
      channelId: ALERT_CHANNEL_ID,
      dmDefault: false,
      notifyOnline: true,
      notifyOffline: true,
      notifyIdle: false,
      notifyDnd: false,
      dedupWindowMs: 0,
      includeBots: false,
    },
  });
  const result = await service.notifyStatusChange(
    transitionFor({
      userId: USER_A,
      previousStatus: 'offline',
      currentStatus: 'online',
    }),
  );
  check('dm blocked: channel delivered', result.channelDelivered === true);
  check('dm blocked: dm not delivered', result.dmDelivered === false);
  check('dm blocked: channel.send was called', channel.sent.length === 1);

  // Wait for the framework's audit-row write to settle.
  await new Promise((r) => setTimeout(r, ALERT_SETTLE_MS));

  const failed = await ActivityLog.findOne({
    guildId: GUILD,
    activityType: 'presence_alert_failed',
    'metadata.surface': 'dm',
  }).lean();
  check('dm blocked: failed dm row written', Boolean(failed));
  check('dm blocked: errorCode=50007', failed?.metadata?.errorCode === 50007);
  check('dm blocked: unreachable=true', failed?.metadata?.unreachable === true);
}

async function presenceTrackerIntegrationTest() {
  logger.info('--- PresenceTracker.recordTransition → fires alert ---');
  await clearTestData();
  await seedUser({
    userId: USER_A,
    prefs: { channelEnabled: true, dmEnabled: false },
    monitoringFields: { lastOfflineAt: new Date(Date.now() - 5 * 60 * 1000) },
  });
  const { channel, client } = defaultFakeWorld();
  const alertService = new PresenceAlertService({
    client,
    options: {
      enabled: true,
      channelEnabled: true,
      channelId: ALERT_CHANNEL_ID,
      dmDefault: false,
      notifyOnline: true,
      notifyOffline: true,
      notifyIdle: false,
      notifyDnd: false,
      dedupWindowMs: 0,
      includeBots: false,
    },
  });

  // PresenceTracker with all the heavy subsystems disabled so we only
  // exercise the fanout + alert hook path.
  const tracker = new PresenceTracker({
    options: {
      enabled: true,
      trackAllUsers: false,
      includeBots: false,
      monitoredCacheTtlMs: 0,
    },
    idleTimerOptions: { enabled: false },
    activityOptions: { enabled: false },
    presenceAlertService: alertService,
  });

  await tracker.recordTransition({
    discordUserId: USER_A,
    guildId: GUILD,
    previousStatus: 'offline',
    currentStatus: 'online',
    timestamp: new Date(),
    isBot: false,
    clientStatus: {},
    activities: [],
  });

  // Fire-and-forget — wait for the framework to settle the audit row.
  await new Promise((r) => setTimeout(r, ALERT_SETTLE_MS));

  check('integration: 1 channel.send', channel.sent.length === 1);
  const sentRow = await ActivityLog.findOne({
    guildId: GUILD,
    activityType: 'presence_alert_sent',
    'metadata.surface': 'channel',
  }).lean();
  check('integration: sent row written', Boolean(sentRow));
  check(
    'integration: currentStatus=online preserved',
    sentRow?.metadata?.currentStatus === 'online',
  );
}

async function presenceTrackerOptOutTest() {
  logger.info('--- PresenceTracker with alertService=null produces no alerts ---');
  await clearTestData();
  await seedUser({ userId: USER_A });
  const tracker = new PresenceTracker({
    options: {
      enabled: true,
      trackAllUsers: false,
      includeBots: false,
      monitoredCacheTtlMs: 0,
    },
    idleTimerOptions: { enabled: false },
    activityOptions: { enabled: false },
    presenceAlertService: null, // explicit opt-out
  });

  await tracker.recordTransition({
    discordUserId: USER_A,
    guildId: GUILD,
    previousStatus: 'offline',
    currentStatus: 'online',
    timestamp: new Date(),
    isBot: false,
    clientStatus: {},
    activities: [],
  });
  await new Promise((r) => setTimeout(r, ALERT_SETTLE_MS));
  const count = await ActivityLog.countDocuments({
    guildId: GUILD,
    activityType: { $regex: '^presence_alert_' },
  });
  check('null alertService: 0 presence_alert_* rows', count === 0);
}

async function noClientTest() {
  logger.info('--- Service before client is attached → no-client ---');
  await clearTestData();
  await seedUser({ userId: USER_A });
  // No client attached at all — we don't even need the fake world.
  const service = new PresenceAlertService({
    /* no client */
    options: {
      enabled: true,
      channelEnabled: true,
      channelId: ALERT_CHANNEL_ID,
      dmDefault: false,
      notifyOnline: true,
      notifyOffline: true,
      notifyIdle: false,
      notifyDnd: false,
      dedupWindowMs: 0,
      includeBots: false,
    },
  });
  const result = await service.notifyStatusChange(
    transitionFor({
      userId: USER_A,
      previousStatus: 'offline',
      currentStatus: 'online',
    }),
  );
  check('no client: sent=false', result.sent === false);
  check('no client: reason=no-client', result.reason === 'no-client');
}

async function noPrefsDefaultsTest() {
  logger.info('--- User with no notificationPreferences subdoc uses defaults ---');
  await clearTestData();
  await UserMonitoring.updateOne(
    { discordUserId: USER_B, guildId: GUILD },
    {
      $set: {
        discordUserId: USER_B,
        guildId: GUILD,
        monitoringEnabled: true,
        monitoringLevel: 'medium',
        isBot: false,
      },
    },
    { upsert: true },
  );

  const userB = makeFakeUser({ id: USER_B, username: 'jane' });
  const memberB = makeFakeMember({ user: userB });
  const guild = makeFakeGuild({ id: GUILD, name: 'TestGuild', members: [memberB] });
  const channel = makeFakeChannel({ id: ALERT_CHANNEL_ID });
  const botUser = makeFakeUser({ id: BOT_USER, username: 'MonBot', bot: true });
  const client = makeFakeClient({ guilds: [guild], channels: [channel], botUser });
  client._registerUser(userB);

  const service = new PresenceAlertService({
    client,
    options: {
      enabled: true,
      channelEnabled: true,
      channelId: ALERT_CHANNEL_ID,
      dmDefault: false,
      notifyOnline: true,
      notifyOffline: true,
      notifyIdle: false,
      notifyDnd: false,
      dedupWindowMs: 0,
      includeBots: false,
    },
  });
  const result = await service.notifyStatusChange(
    transitionFor({
      userId: USER_B,
      previousStatus: 'offline',
      currentStatus: 'online',
    }),
  );
  check('no-prefs user: channel delivered (default=on)', result.channelDelivered === true);
  check('no-prefs user: dm not delivered (default=off)', result.dmDelivered === null);
  check('no-prefs user: 1 channel.send', channel.sent.length === 1);
}

// ── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  await connectDatabase();
  try {
    await unitTests();
    await dedupUnitTests();
    await onlineReturnTest();
    await offlineTest();
    await activityAlertsIdleDndTest();
    await dedupTest();
    await mutedTransitionTest();
    await optedOutTest();
    await botTargetTest();
    await globalDisabledTest();
    await missingChannelTest();
    await dmBlockedTest();
    await presenceTrackerIntegrationTest();
    await presenceTrackerOptOutTest();
    await noClientTest();
    await noPrefsDefaultsTest();
  } finally {
    try {
      await clearTestData();
    } catch (cleanupErr) {
      logger.warn('Cleanup failed (non-fatal)', cleanupErr);
    }
    await mongoose.connection.close();
    await disconnectDatabase();
  }
  logger.info(`\n--- Presence Alert Tests Summary ---`);
  logger.info(`  passed: ${passed}`);
  logger.info(`  failed: ${failed}`);
  if (failed > 0) process.exit(1);
}

main().catch(async (err) => {
  logger.error('test-presence-alerts crashed', err);
  try {
    await disconnectDatabase();
  } catch {
    // ignore
  }
  process.exit(1);
});
