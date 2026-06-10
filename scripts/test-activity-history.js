/**
 * DAM-23 ActivityHistoryService tests.
 *
 *   1. Pure helpers (no DB):
 *      - toDate covers Date, ISO string, epoch ms, invalid input
 *      - describeFilter renders the expected footer fragments
 *
 *   2. Service against a real Mongo connection:
 *      - Single page, mixed types, full result returned
 *      - Type filter narrows to one activityType
 *      - since/until date bounds (inclusive)
 *      - Pagination: total / totalPages / hasNextPage / hasPrevPage
 *      - Page past the end clamps but returns []
 *      - Sort asc returns oldest first
 *      - Cross-guild isolation (does not bleed across guildIds)
 *      - count() helper matches query().total
 */

import { connectDatabase, disconnectDatabase } from '../src/database/index.js';
import { ActivityLog } from '../src/database/models/index.js';
import {
  ActivityHistoryService,
  describeFilter,
  toDate,
} from '../src/services/activityHistoryService.js';
import { logger } from '../src/utils/logger.js';

const GUILD = 'history-guild-aaaa';
const OTHER_GUILD = 'history-guild-bbbb';
const USER_A = 'history-user-aaaa';
const USER_B = 'history-user-bbbb';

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
  await ActivityLog.deleteMany({ guildId: { $in: [GUILD, OTHER_GUILD] } });
}

// ── 1. Pure helpers ─────────────────────────────────────────────────────────

function testToDate() {
  logger.info('— toDate');
  check('null → null', toDate(null) === null);
  check('undefined → null', toDate(undefined) === null);
  check('empty string → null', toDate('') === null);
  check('invalid string → null', toDate('not-a-date') === null);
  const d = new Date('2026-06-01T00:00:00.000Z');
  check('Date passes through', toDate(d).getTime() === d.getTime());
  check('ISO string parses', toDate('2026-06-01T00:00:00.000Z').getTime() === d.getTime());
  check('epoch ms parses', toDate(d.getTime()).getTime() === d.getTime());
  check('Infinity → null', toDate(Number.POSITIVE_INFINITY) === null);
}

function testDescribeFilter() {
  logger.info('— describeFilter');
  const s = describeFilter({
    page: 2,
    totalPages: 5,
    type: 'idle_timeout',
    since: '2026-06-01T00:00:00.000Z',
    until: '2026-06-08T00:00:00.000Z',
  });
  check('contains page', s.includes('page 2 of 5'));
  check('contains type', s.includes('type=idle_timeout'));
  check('contains since YYYY-MM-DD', s.includes('since 2026-06-01'));
  check('contains until YYYY-MM-DD', s.includes('until 2026-06-08'));

  const empty = describeFilter({ page: 1, totalPages: 0, type: null, since: null, until: null });
  check('empty result is empty string', empty === '');
}

// ── 2. Service against Mongo ────────────────────────────────────────────────

/**
 * Helper to seed a deterministic set of rows. Returns count seeded.
 * Two users, mixed activityType, spread across a 7-day window.
 */
async function seedRows() {
  const base = new Date('2026-06-08T12:00:00.000Z').getTime();
  const docs = [];
  // User A: 14 rows, mixed types, days T-0..T-6
  for (let i = 0; i < 14; i++) {
    const day = Math.floor(i / 2);
    docs.push({
      discordUserId: USER_A,
      guildId: GUILD,
      activityType: i % 2 === 0 ? 'presence_update' : 'idle_timeout',
      content: `A-${i}`,
      timestamp: new Date(base - day * 86_400_000),
      metadata: { i },
    });
  }
  // User B: 6 rows, all activity_started, days T-0..T-2
  for (let i = 0; i < 6; i++) {
    const day = Math.floor(i / 2);
    docs.push({
      discordUserId: USER_B,
      guildId: GUILD,
      activityType: 'activity_started',
      content: `B-${i}`,
      timestamp: new Date(base - day * 86_400_000),
      metadata: { i },
    });
  }
  // Other guild row (should never appear in our queries)
  docs.push({
    discordUserId: USER_A,
    guildId: OTHER_GUILD,
    activityType: 'presence_update',
    content: 'SHOULD-NOT-APPEAR',
    timestamp: new Date(base),
    metadata: {},
  });
  await ActivityLog.insertMany(docs);
  return docs.length - 1; // excluding cross-guild
}

async function testQuery() {
  logger.info('— query() basics');
  await clear();
  await seedRows();
  const svc = new ActivityHistoryService({ options: { defaultPageSize: 10, maxPageSize: 25 } });

  // 1. Single guild — total respects guildId
  const all = await svc.query({ guildId: GUILD, pageSize: 100 });
  check('all rows for guild', all.total === 20, { total: all.total });
  check('rows length matches total when one page', all.rows.length === 20);
  check('no cross-guild leakage', !all.rows.some((r) => r.content === 'SHOULD-NOT-APPEAR'));

  // 2. discordUserId filter
  const aOnly = await svc.query({ guildId: GUILD, discordUserId: USER_A, pageSize: 100 });
  check('userA total', aOnly.total === 14, { total: aOnly.total });
  check('userA only contains userA rows', aOnly.rows.every((r) => r.discordUserId === USER_A));

  // 3. Type filter (string)
  const idleOnly = await svc.query({
    guildId: GUILD,
    type: 'idle_timeout',
    pageSize: 100,
  });
  check('idle filter total', idleOnly.total === 7, { total: idleOnly.total });

  // 4. Type filter (array)
  const idleOrStarted = await svc.query({
    guildId: GUILD,
    type: ['idle_timeout', 'activity_started'],
    pageSize: 100,
  });
  check('multi-type filter total', idleOrStarted.total === 13, { total: idleOrStarted.total });

  // 5. Sort desc (default)
  const desc = await svc.query({ guildId: GUILD, pageSize: 5 });
  for (let i = 1; i < desc.rows.length; i++) {
    const prev = new Date(desc.rows[i - 1].timestamp).getTime();
    const curr = new Date(desc.rows[i].timestamp).getTime();
    check(`desc[${i}] <= desc[${i - 1}]`, curr <= prev);
  }
  // 6. Sort asc
  const asc = await svc.query({ guildId: GUILD, pageSize: 5, sort: 'asc' });
  for (let i = 1; i < asc.rows.length; i++) {
    const prev = new Date(asc.rows[i - 1].timestamp).getTime();
    const curr = new Date(asc.rows[i].timestamp).getTime();
    check(`asc[${i}] >= asc[${i - 1}]`, curr >= prev);
  }
}

async function testDateFilter() {
  logger.info('— date filter (since/until)');
  await clear();
  await seedRows();
  const svc = new ActivityHistoryService();

  // Seeded base is 2026-06-08 12:00Z; user A rows span 7 days back.
  // "since = 2026-06-05" should drop the older end.
  const since = new Date('2026-06-05T00:00:00.000Z');
  const recent = await svc.query({ guildId: GUILD, discordUserId: USER_A, since, pageSize: 100 });
  check(
    'since: returns only rows on/after',
    recent.rows.every((r) => new Date(r.timestamp).getTime() >= since.getTime()),
  );
  check(
    'since: total < total without filter',
    recent.total > 0 && recent.total < 14,
    { total: recent.total },
  );

  // until = day-before-base → drops anything from base day forward
  const until = new Date('2026-06-07T00:00:00.000Z');
  const old = await svc.query({ guildId: GUILD, until, pageSize: 100 });
  check(
    'until: returns only rows on/before',
    old.rows.every((r) => new Date(r.timestamp).getTime() <= until.getTime()),
  );

  // Both
  const window = await svc.query({
    guildId: GUILD,
    since,
    until: new Date('2026-06-08T11:00:00.000Z'),
    pageSize: 100,
  });
  check(
    'since+until: both bounds applied',
    window.rows.every((r) => {
      const t = new Date(r.timestamp).getTime();
      return t >= since.getTime() && t <= new Date('2026-06-08T11:00:00.000Z').getTime();
    }),
  );

  // Echo of filter values
  check(
    'filter.since echoed as ISO',
    typeof recent.filter.since === 'string' && recent.filter.since.startsWith('2026-06-05'),
  );
}

async function testPagination() {
  logger.info('— pagination');
  await clear();
  await seedRows();
  const svc = new ActivityHistoryService({ options: { defaultPageSize: 5, maxPageSize: 25 } });

  // 20 rows total in GUILD, pageSize 5 → 4 pages.
  const p1 = await svc.query({ guildId: GUILD });
  check('page 1: total 20', p1.total === 20);
  check('page 1: pageSize defaults to 5', p1.pageSize === 5);
  check('page 1: totalPages 4', p1.totalPages === 4);
  check('page 1: rows length 5', p1.rows.length === 5);
  check('page 1: hasNextPage', p1.hasNextPage === true);
  check('page 1: !hasPrevPage', p1.hasPrevPage === false);

  const p2 = await svc.query({ guildId: GUILD, page: 2 });
  check('page 2: page=2', p2.page === 2);
  check('page 2: hasNextPage', p2.hasNextPage === true);
  check('page 2: hasPrevPage', p2.hasPrevPage === true);

  const p4 = await svc.query({ guildId: GUILD, page: 4 });
  check('page 4: !hasNextPage', p4.hasNextPage === false);
  check('page 4: hasPrevPage', p4.hasPrevPage === true);

  // Page past end → empty rows, clamped page
  const p99 = await svc.query({ guildId: GUILD, page: 99 });
  check('page 99: rows empty', p99.rows.length === 0);
  check('page 99: clamped to totalPages', p99.page === 4);
  check('page 99: total unchanged', p99.total === 20);

  // Page size clamping (above max)
  const huge = await svc.query({ guildId: GUILD, pageSize: 9999 });
  check('pageSize clamped to max 25', huge.pageSize === 25);

  // Page size clamping (below floor)
  const tiny = await svc.query({ guildId: GUILD, pageSize: 0 });
  check('pageSize clamped to 1', tiny.pageSize === 1);
}

async function testEmpty() {
  logger.info('— empty result');
  await clear();
  const svc = new ActivityHistoryService();
  const r = await svc.query({ guildId: GUILD });
  check('empty: total 0', r.total === 0);
  check('empty: totalPages 0', r.totalPages === 0);
  check('empty: rows []', r.rows.length === 0);
  check('empty: !hasNextPage', r.hasNextPage === false);
  check('empty: !hasPrevPage', r.hasPrevPage === false);
}

async function testCount() {
  logger.info('— count()');
  await clear();
  await seedRows();
  const svc = new ActivityHistoryService();
  const c = await svc.count({ guildId: GUILD });
  check('count matches query total', c === 20, { c });
  const cFiltered = await svc.count({ guildId: GUILD, type: 'idle_timeout' });
  check('count with filter', cFiltered === 7, { cFiltered });
}

function testGuardRails() {
  logger.info('— guard rails');
  const svc = new ActivityHistoryService();
  let threw = false;
  try {
    svc.query({});
  } catch {
    threw = true;
  }
  check('query without guildId throws', threw);
  threw = false;
  try {
    svc.count({});
  } catch {
    threw = true;
  }
  check('count without guildId throws', threw);
}

// ── runner ──────────────────────────────────────────────────────────────────

async function main() {
  testToDate();
  testDescribeFilter();
  testGuardRails();
  await connectDatabase();
  try {
    await testQuery();
    await testDateFilter();
    await testPagination();
    await testEmpty();
    await testCount();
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
