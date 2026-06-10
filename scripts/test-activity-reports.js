/**
 * DAM-24 ActivityReportsService tests.
 *
 *   1. Pure CSV escaping helpers.
 *   2. Server report shape against seeded ActivityLog rows.
 *   3. User report shape including lifetime stats from UserMonitoring.
 *   4. JSON / CSV exports + attachment buffer.
 *
 * No Discord — the attachment helper uses AttachmentBuilder which is
 * pure data; we inspect the resulting Buffer + filename.
 */

import { connectDatabase, disconnectDatabase } from '../src/database/index.js';
import { ActivityLog, UserMonitoring } from '../src/database/models/index.js';
import {
  ActivityReportsService,
  csvEscape,
} from '../src/services/activityReportsService.js';
import { logger } from '../src/utils/logger.js';

const GUILD = 'reports-guild-aaaa';
const USER_A = 'reports-user-aaaa';
const USER_B = 'reports-user-bbbb';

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

async function clear() {
  await ActivityLog.deleteMany({ guildId: GUILD });
  await UserMonitoring.deleteMany({ guildId: GUILD });
}

// ── 1. csvEscape ────────────────────────────────────────────────────────────

function testCsvEscape() {
  logger.info('— csvEscape');
  check('null → ""', csvEscape(null) === '');
  check('undefined → ""', csvEscape(undefined) === '');
  check('empty → ""', csvEscape('') === '');
  check('number passes through', csvEscape(42) === '42');
  check('plain text unquoted', csvEscape('hello') === 'hello');
  check('comma is quoted', csvEscape('a,b') === '"a,b"');
  check('quote is doubled + quoted', csvEscape('say "hi"') === '"say ""hi"""');
  check('newline is quoted', csvEscape('line1\nline2') === '"line1\nline2"');
  check('CR is quoted', csvEscape('a\rb') === '"a\rb"');
}

// ── 2 & 3. Seed + report shape ──────────────────────────────────────────────

async function seedReportsData() {
  const base = new Date('2026-06-08T12:00:00.000Z').getTime();
  // Activity rows: user A has lots of presence_update + idle_timeout,
  // user B has app launches.
  const docs = [];
  for (let i = 0; i < 8; i++) {
    docs.push({
      discordUserId: USER_A,
      guildId: GUILD,
      activityType: 'presence_update',
      timestamp: new Date(base - i * 3600_000),
      metadata: { currentStatus: i % 2 === 0 ? 'online' : 'idle' },
    });
  }
  for (let i = 0; i < 3; i++) {
    docs.push({
      discordUserId: USER_A,
      guildId: GUILD,
      activityType: 'idle_timeout',
      timestamp: new Date(base - i * 3600_000),
    });
  }
  for (let i = 0; i < 5; i++) {
    docs.push({
      discordUserId: USER_B,
      guildId: GUILD,
      activityType: 'activity_started',
      timestamp: new Date(base - i * 3600_000),
      metadata: {
        applicationKey: `app:${i % 2}`,
        applicationName: i % 2 === 0 ? 'Steam' : 'VS Code',
      },
    });
  }
  await ActivityLog.insertMany(docs);

  // User monitoring records — lifetime stats.
  await UserMonitoring.create({
    discordUserId: USER_A,
    guildId: GUILD,
    monitoringEnabled: true,
    monitoringLevel: 'medium',
    isInGuild: true,
    totalTransitions: 100,
    idleTimeoutCount: 42,
    snoozeCount: 7,
    currentStatus: 'idle',
    lastSeenAt: new Date(base),
    lastOnlineAt: new Date(base - 3600_000),
  });
  await UserMonitoring.create({
    discordUserId: USER_B,
    guildId: GUILD,
    monitoringEnabled: false,
    monitoringLevel: 'low',
    isInGuild: true,
    totalTransitions: 5,
    idleTimeoutCount: 0,
    snoozeCount: 0,
  });

  return { base };
}

async function testServerReport() {
  logger.info('— buildServerReport');
  await clear();
  await seedReportsData();
  const svc = new ActivityReportsService();

  const r = await svc.buildServerReport({ guildId: GUILD });
  check('kind=server', r.kind === 'server');
  check('total = 16', r.total === 16, { total: r.total });
  check(
    'countsByType present and sorted desc',
    r.countsByType.length === 3 &&
      r.countsByType[0].n >= r.countsByType[r.countsByType.length - 1].n,
  );
  check('topUsers length <= 5', r.topUsers.length <= 5);
  check('topUsers sorted by count desc', r.topUsers[0].count >= r.topUsers.at(-1).count);
  check('USER_A is top (8 + 3)', r.topUsers[0].discordUserId === USER_A);
  check('headlines.presence_update = 8', r.headlines.presence_update === 8);
  check('headlines.idle_timeout = 3', r.headlines.idle_timeout === 3);
  check('headlines.activity_started = 5', r.headlines.activity_started === 5);
  check(
    'guildId echoed',
    r.guildId === GUILD,
  );

  // Date window filter — only rows after base+ something should be empty
  const rEmpty = await svc.buildServerReport({
    guildId: GUILD,
    since: new Date('2027-01-01T00:00:00.000Z'),
  });
  check('out-of-window: total = 0', rEmpty.total === 0);
  check('out-of-window: countsByType []', rEmpty.countsByType.length === 0);

  // Window in the past too
  const rNarrow = await svc.buildServerReport({
    guildId: GUILD,
    since: new Date('2026-06-08T10:00:00.000Z'),
    until: new Date('2026-06-08T12:00:00.000Z'),
  });
  check('narrow window: total > 0 and < 16', rNarrow.total > 0 && rNarrow.total < 16);
}

async function testUserReport() {
  logger.info('— buildUserReport');
  await clear();
  await seedReportsData();
  const svc = new ActivityReportsService();

  const r = await svc.buildUserReport({ guildId: GUILD, discordUserId: USER_A });
  check('kind=user', r.kind === 'user');
  check('total = 11 (8 presence + 3 idle)', r.total === 11, { total: r.total });
  check('monitoringEnabled = true', r.monitoringEnabled === true);
  check('monitoringLevel = medium', r.monitoringLevel === 'medium');
  check(
    'statusCounts: online + idle = 8',
    r.statusCountsInWindow.online + r.statusCountsInWindow.idle === 8,
  );
  check('lifetime.totalTransitions = 100', r.lifetime.totalTransitions === 100);
  check('lifetime.idleTimeoutCount = 42', r.lifetime.idleTimeoutCount === 42);
  check('lifetime.snoozeCount = 7', r.lifetime.snoozeCount === 7);
  check('top apps empty for USER_A (no activity_started)', r.topApps.length === 0);

  // USER_B has app launches but no idle / presence
  const rB = await svc.buildUserReport({ guildId: GUILD, discordUserId: USER_B });
  check('USER_B total = 5', rB.total === 5);
  check('USER_B monitoringEnabled = false', rB.monitoringEnabled === false);
  check('USER_B top apps populated', rB.topApps.length === 2);
  check(
    'USER_B top apps sorted desc',
    rB.topApps[0].count >= rB.topApps.at(-1).count,
  );
}

// ── 4. Exports ──────────────────────────────────────────────────────────────

async function testExports() {
  logger.info('— exports');
  await clear();
  await seedReportsData();
  const svc = new ActivityReportsService();
  const server = await svc.buildServerReport({ guildId: GUILD });
  const user = await svc.buildUserReport({ guildId: GUILD, discordUserId: USER_B });

  // JSON exports
  const sJson = svc.exportAsJSON(server);
  check('server JSON parses', !!JSON.parse(sJson));
  check('server JSON has kind=server', JSON.parse(sJson).kind === 'server');
  const uJson = svc.exportAsJSON(user);
  check('user JSON parses', !!JSON.parse(uJson));
  check('user JSON includes topApps', Array.isArray(JSON.parse(uJson).topApps));

  // CSV exports
  const sCsv = svc.exportAsCSV(server);
  check('server CSV contains "kind,server"', sCsv.includes('kind,server'));
  check('server CSV contains by-type table header', sCsv.includes('activityType,count'));
  check('server CSV contains top users table header', sCsv.includes('discordUserId,count'));
  check('server CSV not empty', sCsv.length > 50);

  const uCsv = svc.exportAsCSV(user);
  check('user CSV contains "kind,user"', uCsv.includes('kind,user'));
  check('user CSV contains statusInWindow,count', uCsv.includes('statusInWindow,count'));
  check('user CSV contains lifetimeStat,value', uCsv.includes('lifetimeStat,value'));
  // Verify the top-apps section has the apps; "Steam" should be present
  check('user CSV mentions Steam', uCsv.includes('Steam'));

  // Attachments
  const attCsv = svc.createReportAttachment(server, { format: 'csv' });
  check('csv attachment has buffer', Buffer.isBuffer(attCsv.attachment));
  check('csv attachment ext = .csv', attCsv.name?.endsWith('.csv'));
  const attJson = svc.createReportAttachment(server, { format: 'json' });
  check('json attachment has buffer', Buffer.isBuffer(attJson.attachment));
  check('json attachment ext = .json', attJson.name?.endsWith('.json'));
  const attNamed = svc.createReportAttachment(server, { format: 'csv', name: 'custom.csv' });
  check('attachment honours custom name', attNamed.name === 'custom.csv');

  // CSV escape correctness on a report with comma/quote in app name
  const tricky = {
    kind: 'user',
    generatedAt: new Date(),
    window: { since: null, until: null },
    guildId: GUILD,
    discordUserId: USER_B,
    total: 1,
    monitoringEnabled: true,
    monitoringLevel: 'low',
    currentStatus: null,
    countsByType: [{ _id: 'activity_started', n: 1 }],
    statusCountsInWindow: { online: 0, idle: 0, dnd: 0, offline: 0 },
    topApps: [
      { applicationKey: 'app:x', applicationName: 'App, with "quotes" and , commas', count: 1 },
    ],
    lifetime: {
      totalTransitions: 0,
      idleTimeoutCount: 0,
      snoozeCount: 0,
    },
  };
  const trickyCsv = svc.exportAsCSV(tricky);
  check(
    'CSV quotes embedded comma + escapes quotes',
    trickyCsv.includes('"App, with ""quotes"" and , commas"'),
  );
}

// ── runner ──────────────────────────────────────────────────────────────────

async function main() {
  testCsvEscape();
  await connectDatabase();
  try {
    await testServerReport();
    await testUserReport();
    await testExports();
  } finally {
    await clear();
    await disconnectDatabase();
  }
  logger.info('');
  logger.info(`Results: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  logger.error('Unhandled error', err);
  process.exit(1);
});
