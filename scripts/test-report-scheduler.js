/**
 * DAM-24 ReportScheduler tests.
 *
 * Pure tests — no Mongo, no Discord. We inject a fake reports
 * service + fake Discord client into the scheduler and verify:
 *
 *   1. normaliseSchedule rejects malformed entries and accepts good ones.
 *   2. start() registers timers for enabled schedules only.
 *   3. runNow() routes to _tick() and posts to the resolved channel.
 *   4. Tick uses correct since/until window relative to `now`.
 *   5. Format=embed produces no file attachment; csv/json do.
 *   6. Channel fetch failure logs + returns posted=false (no throw).
 *   7. Reports service errors are caught + stats updated.
 *
 * No global timers are armed — we only ever call runNow() in tests.
 * `start()` is exercised to assert it registers timers but we
 * immediately stop() afterward to keep tests fast.
 */

import {
  ReportScheduler,
  normaliseSchedule,
} from '../src/services/reportScheduler.js';
import { logger } from '../src/utils/logger.js';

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

// Quiet logger for scheduler internals so we don't spam test output
// with our intentional warnings.
const quietLogger = {
  info() {},
  warn() {},
  error() {},
};

// ── 1. normaliseSchedule ────────────────────────────────────────────────────

function testNormalise() {
  logger.info('— normaliseSchedule');

  check('null → null', normaliseSchedule(null, quietLogger) === null);
  check('non-object → null', normaliseSchedule(42, quietLogger) === null);
  check(
    'missing name → null',
    normaliseSchedule(
      { guildId: 'g', channelId: 'c', intervalMs: 60_000 },
      quietLogger,
    ) === null,
  );
  check(
    'missing guildId → null',
    normaliseSchedule(
      { name: 'x', channelId: 'c', intervalMs: 60_000 },
      quietLogger,
    ) === null,
  );
  check(
    'missing channelId → null',
    normaliseSchedule(
      { name: 'x', guildId: 'g', intervalMs: 60_000 },
      quietLogger,
    ) === null,
  );
  check(
    'intervalMs below floor → null',
    normaliseSchedule(
      { name: 'x', guildId: 'g', channelId: 'c', intervalMs: 100 },
      quietLogger,
    ) === null,
  );
  check(
    'bad scope → null',
    normaliseSchedule(
      { name: 'x', guildId: 'g', channelId: 'c', intervalMs: 60_000, scope: 'something' },
      quietLogger,
    ) === null,
  );
  check(
    'user scope without discordUserId → null',
    normaliseSchedule(
      { name: 'x', guildId: 'g', channelId: 'c', intervalMs: 60_000, scope: 'user' },
      quietLogger,
    ) === null,
  );

  // Good cases.
  const minimum = normaliseSchedule(
    { name: 'daily', guildId: 'g', channelId: 'c', intervalMs: 60_000 },
    quietLogger,
  );
  check('minimum valid', minimum?.name === 'daily');
  check('scope defaults to server', minimum.scope === 'server');
  check('format defaults to csv', minimum.format === 'csv');
  check('windowMs defaults to intervalMs', minimum.windowMs === 60_000);
  check('enabled defaults true', minimum.enabled === true);

  const user = normaliseSchedule(
    {
      name: 'weekly-user',
      scope: 'user',
      guildId: 'g',
      channelId: 'c',
      discordUserId: 'u',
      intervalMs: 600_000,
      windowMs: 86_400_000,
      format: 'json',
      enabled: false,
    },
    quietLogger,
  );
  check('user scope ok', user?.scope === 'user');
  check('user discordUserId carried through', user.discordUserId === 'u');
  check('format=json honored', user.format === 'json');
  check('windowMs distinct from intervalMs', user.windowMs === 86_400_000);
  check('enabled=false honored', user.enabled === false);

  const badFormat = normaliseSchedule(
    {
      name: 'bad-fmt',
      guildId: 'g',
      channelId: 'c',
      intervalMs: 60_000,
      format: 'xlsx',
    },
    quietLogger,
  );
  check('unsupported format falls back to csv', badFormat?.format === 'csv');
}

// ── 2. start() registers timers ─────────────────────────────────────────────

function testStart() {
  logger.info('— start() lifecycle');
  const scheduler = new ReportScheduler({
    reportsService: makeFakeReports(),
    log: quietLogger,
  });
  const fakeClient = makeFakeClient();

  const r = scheduler.start(fakeClient, [
    { name: 'a', guildId: 'g', channelId: 'c', intervalMs: 60_000 },
    { name: 'b', guildId: 'g', channelId: 'c', intervalMs: 60_000, enabled: false },
    { name: 'c', guildId: 'g', channelId: 'c', intervalMs: 60_000 },
    { name: 'bad', intervalMs: 100 },
  ]);
  check('start: 2 schedules started (a + c)', r.started === 2, { result: r });
  check('stats: configured = 3 (a,b,c)', scheduler.stats().configured === 3);
  check('stats: active timers = 2', scheduler.stats().active === 2);

  // Calling start again is a no-op.
  const r2 = scheduler.start(fakeClient, [
    { name: 'd', guildId: 'g', channelId: 'c', intervalMs: 60_000 },
  ]);
  check('start when running is no-op', r2.started === 0);
  scheduler.stop();
  check('stop clears timers', scheduler.stats().active === 0);
}

// ── 3 & 4. runNow + tick window ─────────────────────────────────────────────

async function testRunNowWindow() {
  logger.info('— runNow + window');
  const fakeReports = makeFakeReports();
  const fakeClient = makeFakeClient();

  // Frozen clock for determinism.
  const NOW = new Date('2026-06-08T12:00:00.000Z').getTime();
  const scheduler = new ReportScheduler({
    reportsService: fakeReports,
    log: quietLogger,
    now: () => NOW,
  });

  scheduler.start(fakeClient, [
    {
      name: 'srv',
      scope: 'server',
      guildId: 'guild-1',
      channelId: 'chan-1',
      intervalMs: 3_600_000,
      windowMs: 86_400_000,
      format: 'csv',
    },
    {
      name: 'usr',
      scope: 'user',
      guildId: 'guild-1',
      channelId: 'chan-1',
      discordUserId: 'user-1',
      intervalMs: 3_600_000,
      windowMs: 3_600_000,
      format: 'embed',
    },
  ]);

  // 3a. Unknown schedule.
  check('unknown schedule → null', (await scheduler.runNow('nope')) === null);

  // 3b. Server runNow.
  const srvRun = await scheduler.runNow('srv');
  check('server: posted=true', srvRun.posted === true);
  check(
    'server: window since matches NOW - 86_400_000',
    fakeReports.lastServerCall.since.getTime() === NOW - 86_400_000,
  );
  check(
    'server: window until = NOW',
    fakeReports.lastServerCall.until.getTime() === NOW,
  );
  check(
    'server: attachment present (format=csv)',
    Array.isArray(fakeClient.lastSent.files) && fakeClient.lastSent.files.length === 1,
  );

  // 3c. User runNow + embed (no file attachment).
  fakeClient.reset();
  const usrRun = await scheduler.runNow('usr');
  check('user: posted=true', usrRun.posted === true);
  check(
    'user: discordUserId forwarded',
    fakeReports.lastUserCall.discordUserId === 'user-1',
  );
  check(
    'user: embed format has no files',
    fakeClient.lastSent.files === undefined,
  );

  // 3d. Channel fetch failure.
  fakeClient.failFetch = true;
  const fail = await scheduler.runNow('srv');
  check('channel fetch fails: posted=false', fail.posted === false);

  scheduler.stop();
}

// ── 5. Reports service error path ───────────────────────────────────────────

async function testTickErrorPath() {
  logger.info('— tick error path');
  const reports = {
    buildServerReport: async () => {
      throw new Error('boom');
    },
    buildUserReport: async () => ({}),
    toEmbedFields: () => [],
    createReportAttachment: () => ({}),
  };
  const scheduler = new ReportScheduler({ reportsService: reports, log: quietLogger });
  scheduler.start(makeFakeClient(), [
    { name: 's', guildId: 'g', channelId: 'c', intervalMs: 60_000 },
  ]);
  const r = await scheduler.runNow('s');
  check('error: posted=false', r.posted === false);
  check('error: error present', !!r.error);
  check('error: stats.errors incremented', scheduler.stats().errors >= 1);
  scheduler.stop();
}

// ── Fakes ───────────────────────────────────────────────────────────────────

function makeFakeReports() {
  const reports = {
    lastServerCall: null,
    lastUserCall: null,
    async buildServerReport(opts) {
      this.lastServerCall = opts;
      return {
        kind: 'server',
        generatedAt: new Date(),
        guildId: opts.guildId,
        window: { since: opts.since?.toISOString(), until: opts.until?.toISOString() },
        total: 7,
        countsByType: [{ _id: 'presence_update', n: 5 }],
        topUsers: [{ discordUserId: 'u1', count: 5 }],
        headlines: {
          presence_update: 5,
          idle_timeout: 1,
          activity_started: 1,
          app_alert_sent: 0,
          presence_alert_sent: 0,
          dm_reminder_sent: 0,
        },
      };
    },
    async buildUserReport(opts) {
      this.lastUserCall = opts;
      return {
        kind: 'user',
        generatedAt: new Date(),
        guildId: opts.guildId,
        discordUserId: opts.discordUserId,
        window: { since: opts.since?.toISOString(), until: opts.until?.toISOString() },
        total: 2,
        monitoringEnabled: true,
        monitoringLevel: 'medium',
        currentStatus: 'online',
        countsByType: [],
        statusCountsInWindow: { online: 1, idle: 1, dnd: 0, offline: 0 },
        topApps: [],
        lifetime: { totalTransitions: 0, idleTimeoutCount: 0, snoozeCount: 0 },
      };
    },
    toEmbedFields() {
      return [];
    },
    createReportAttachment() {
      return { name: 'fake.csv', attachment: Buffer.from('hello') };
    },
  };
  return reports;
}

function makeFakeClient() {
  const channels = new Map();
  const channelObj = {
    async send(payload) {
      this.lastSent = payload;
      this.parent.lastSent = payload;
      return { id: 'msg-1' };
    },
  };
  channels.set('chan-1', channelObj);
  const client = {
    failFetch: false,
    lastSent: null,
    channels: {
      cache: new Map(),
      async fetch(id) {
        if (client.failFetch) throw new Error('fetch failed');
        return channels.get(id);
      },
    },
    reset() {
      this.lastSent = null;
    },
  };
  channelObj.parent = client;
  return client;
}

// ── runner ──────────────────────────────────────────────────────────────────

async function main() {
  testNormalise();
  testStart();
  await testRunNowWindow();
  await testTickErrorPath();
  logger.info('');
  logger.info(`Results: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  logger.error('Unhandled error', err);
  process.exit(1);
});
