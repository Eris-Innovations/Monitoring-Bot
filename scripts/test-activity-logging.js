/**
 * DAM-22 activity logging service tests.
 *
 * Two tiers:
 *
 *   1. Pure helpers — `pruneMetadata` against assorted shapes.
 *
 *   2. Service behaviour against a real Mongo connection:
 *      - Typed methods write the right `activityType` + metadata
 *      - logEvent escape hatch supports arbitrary types
 *      - Metadata pruning drops null/empty/undefined keys
 *      - Sampling drops presence_update rows only for low-level users
 *        when sampling is enabled
 *      - Batching: writes buffered until flush() OR maxBatchSize hit
 *      - logEventBatch fans out one insertMany
 *      - applyRetentionPolicy issues collMod without throwing
 *      - dispose() drains the buffer and clears the timer
 *
 * No Discord — the service has no Discord coupling.
 */

import { connectDatabase, disconnectDatabase, mongoose } from '../src/database/index.js';
import { ActivityLog, pruneMetadata } from '../src/database/models/index.js';
import {
  ACTIVITY_LOG_TYPES,
  ActivityLoggingService,
  resetActivityLoggingServiceSingleton,
} from '../src/services/activityLoggingService.js';
import { logger } from '../src/utils/logger.js';

const GUILD = 'aaaaaaaaaaaaaaaaaaad';
const USER_A = 'user-aaaaa';
const USER_B = 'user-bbbbb';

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
}

// ── 1. pruneMetadata ────────────────────────────────────────────────────────

function testPrune() {
  logger.info('— pruneMetadata');
  check('null input → {}', JSON.stringify(pruneMetadata(null)) === '{}');
  check('non-object → {}', JSON.stringify(pruneMetadata(42)) === '{}');
  check('empty input → {}', JSON.stringify(pruneMetadata({})) === '{}');

  const out = pruneMetadata({
    a: 1,
    b: null,
    c: undefined,
    d: '',
    e: 'value',
    f: 0,
    g: false,
    h: { nested: 'kept' },
    i: ['a'],
  });
  check('keeps non-null number', out.a === 1);
  check('drops null', !('b' in out));
  check('drops undefined', !('c' in out));
  check('drops empty string', !('d' in out));
  check('keeps non-empty string', out.e === 'value');
  check('keeps falsy zero', out.f === 0);
  check('keeps falsy false', out.g === false);
  check('keeps nested object', out.h?.nested === 'kept');
  check('keeps array', Array.isArray(out.i));

  // Doesn't mutate input
  const input = { a: null, b: 1 };
  pruneMetadata(input);
  check('does not mutate input', input.a === null && input.b === 1);
}

// ── 2. typed methods ────────────────────────────────────────────────────────

async function testTypedMethods() {
  logger.info('— typed methods (non-batched)');
  await clear();
  const svc = new ActivityLoggingService({
    options: {
      retentionDays: 30,
      batchingEnabled: false,
      maxBatchSize: 100,
      flushIntervalMs: 5_000,
      samplingEnabled: false,
      samplingDropRatio: 0,
    },
  });

  // logStatusTransition
  const doc = await svc.logStatusTransition({
    discordUserId: USER_A,
    guildId: GUILD,
    previousStatus: 'online',
    currentStatus: 'idle',
    timestamp: new Date(),
  });
  check('logStatusTransition returns doc', !!doc);
  const persisted = await ActivityLog.findOne({
    discordUserId: USER_A,
    guildId: GUILD,
    activityType: ACTIVITY_LOG_TYPES.PRESENCE_UPDATE,
  }).lean();
  check('persisted presence_update row exists', !!persisted);
  check(
    'persisted metadata has previousStatus + currentStatus',
    persisted?.metadata?.previousStatus === 'online' &&
      persisted?.metadata?.currentStatus === 'idle',
  );
  check(
    'persisted content describes transition',
    persisted?.content?.includes('online') && persisted?.content?.includes('idle'),
  );

  // logIdleTimeout
  await svc.logIdleTimeout({
    discordUserId: USER_A,
    guildId: GUILD,
    timeoutMs: 900_000,
    idleSince: new Date(Date.now() - 1_000_000),
    idleForMs: 1_000_000,
  });
  const idle = await ActivityLog.findOne({
    discordUserId: USER_A,
    guildId: GUILD,
    activityType: ACTIVITY_LOG_TYPES.IDLE_TIMEOUT,
  }).lean();
  check('idle_timeout row exists', !!idle);
  check('idle timeoutMs in metadata', idle?.metadata?.timeoutMs === 900_000);
  check('idle content mentions 900s', /900s/.test(idle?.content ?? ''));

  // logAppLaunch
  await svc.logAppLaunch({
    discordUserId: USER_A,
    guildId: GUILD,
    applicationKey: 'spotify',
    applicationId: '383226320970055681',
    applicationName: 'Spotify',
    applicationType: 'listening',
    sessionId: 'sess-1',
  });
  const launch = await ActivityLog.findOne({
    discordUserId: USER_A,
    guildId: GUILD,
    activityType: ACTIVITY_LOG_TYPES.ACTIVITY_STARTED,
  }).lean();
  check('activity_started row exists', !!launch);
  check('launch metadata.applicationKey', launch?.metadata?.applicationKey === 'spotify');
  check('launch metadata.applicationName', launch?.metadata?.applicationName === 'Spotify');
  check('launch content', launch?.content === 'Started Spotify');

  // logOffline → presence_update with currentStatus='offline'
  await clear();
  await svc.logOffline({
    discordUserId: USER_A,
    guildId: GUILD,
    previousStatus: 'idle',
  });
  const off = await ActivityLog.findOne({ discordUserId: USER_A, guildId: GUILD }).lean();
  check('logOffline persists presence_update', off?.activityType === 'presence_update');
  check('logOffline currentStatus=offline', off?.metadata?.currentStatus === 'offline');

  // Bad inputs → null, no throw, no row.
  await clear();
  const bad = await svc.logStatusTransition({});
  check('missing fields → returns null', bad === null);
  const r = await ActivityLog.countDocuments({ guildId: GUILD });
  check('missing fields → no rows written', r === 0);
}

// ── 3. metadata pruning at write time ───────────────────────────────────────

async function testWritePruning() {
  logger.info('— metadata pruning on write');
  await clear();
  const svc = new ActivityLoggingService({
    options: {
      retentionDays: 30,
      batchingEnabled: false,
      maxBatchSize: 100,
      flushIntervalMs: 5_000,
      samplingEnabled: false,
      samplingDropRatio: 0,
    },
  });
  await svc.logEvent({
    activityType: 'presence_update',
    discordUserId: USER_A,
    guildId: GUILD,
    metadata: {
      keep: 'yes',
      dropNull: null,
      dropEmpty: '',
      dropUndef: undefined,
      keepZero: 0,
      keepFalse: false,
    },
  });
  const row = await ActivityLog.findOne({ discordUserId: USER_A, guildId: GUILD }).lean();
  check('persisted has "keep"', row?.metadata?.keep === 'yes');
  check('persisted does NOT have "dropNull"', !('dropNull' in row.metadata));
  check('persisted does NOT have "dropEmpty"', !('dropEmpty' in row.metadata));
  check('persisted does NOT have "dropUndef"', !('dropUndef' in row.metadata));
  check('persisted KEEPS "keepZero" (falsy ≠ empty)', row.metadata.keepZero === 0);
  check('persisted KEEPS "keepFalse" (falsy ≠ empty)', row.metadata.keepFalse === false);
}

// ── 4. sampling ─────────────────────────────────────────────────────────────

async function testSampling() {
  logger.info('— sampling');
  await clear();

  // 1.0 drop ratio — every low-level call should be dropped.
  const svc = new ActivityLoggingService({
    options: {
      retentionDays: 0,
      batchingEnabled: false,
      maxBatchSize: 100,
      flushIntervalMs: 5_000,
      samplingEnabled: true,
      samplingDropRatio: 1,
    },
    random: () => 0,
  });
  for (let i = 0; i < 5; i += 1) {
    await svc.logStatusTransition({
      discordUserId: USER_A,
      guildId: GUILD,
      previousStatus: 'online',
      currentStatus: 'idle',
      monitoringLevel: 'low',
    });
  }
  const c1 = await ActivityLog.countDocuments({ guildId: GUILD });
  check('low + ratio=1 → all dropped', c1 === 0);
  check('sampled stat = 5', svc.stats.sampled === 5);

  // Medium-level user — NEVER sampled.
  await svc.logStatusTransition({
    discordUserId: USER_B,
    guildId: GUILD,
    previousStatus: 'online',
    currentStatus: 'idle',
    monitoringLevel: 'medium',
  });
  const c2 = await ActivityLog.countDocuments({ guildId: GUILD });
  check('medium-level user is NEVER sampled', c2 === 1);

  // High-level user — NEVER sampled.
  await svc.logStatusTransition({
    discordUserId: USER_B,
    guildId: GUILD,
    previousStatus: 'online',
    currentStatus: 'idle',
    monitoringLevel: 'high',
  });
  const c3 = await ActivityLog.countDocuments({ guildId: GUILD });
  check('high-level user is NEVER sampled', c3 === 2);

  // idle_timeout is NEVER sampled even for low-level users.
  await svc.logIdleTimeout({
    discordUserId: USER_A,
    guildId: GUILD,
    timeoutMs: 900_000,
    idleForMs: 1_000_000,
  });
  const c4 = await ActivityLog.countDocuments({
    guildId: GUILD,
    activityType: 'idle_timeout',
  });
  check('idle_timeout never sampled (count=1)', c4 === 1);

  // Disabled sampling → no drops, no incremented stat.
  await clear();
  const svc2 = new ActivityLoggingService({
    options: {
      retentionDays: 0,
      batchingEnabled: false,
      maxBatchSize: 100,
      flushIntervalMs: 5_000,
      samplingEnabled: false,
      samplingDropRatio: 1,
    },
    random: () => 0,
  });
  for (let i = 0; i < 3; i += 1) {
    await svc2.logStatusTransition({
      discordUserId: USER_A,
      guildId: GUILD,
      previousStatus: 'online',
      currentStatus: 'idle',
      monitoringLevel: 'low',
    });
  }
  const c5 = await ActivityLog.countDocuments({ guildId: GUILD });
  check('sampling disabled → no drops regardless of level', c5 === 3);
  check('stats.sampled stays 0', svc2.stats.sampled === 0);
}

// ── 5. batching ─────────────────────────────────────────────────────────────

async function testBatching() {
  logger.info('— batching');
  await clear();
  const svc = new ActivityLoggingService({
    options: {
      retentionDays: 0,
      batchingEnabled: true,
      maxBatchSize: 3, // small so we can probe the threshold easily
      flushIntervalMs: 60_000, // long enough that the timer doesn't interfere with assertions
      samplingEnabled: false,
      samplingDropRatio: 0,
    },
  });

  // First two rows: buffered, not yet flushed.
  await svc.logStatusTransition({
    discordUserId: USER_A,
    guildId: GUILD,
    previousStatus: 'online',
    currentStatus: 'idle',
  });
  await svc.logStatusTransition({
    discordUserId: USER_A,
    guildId: GUILD,
    previousStatus: 'idle',
    currentStatus: 'online',
  });
  const c1 = await ActivityLog.countDocuments({ guildId: GUILD });
  check('2 buffered rows → 0 in Mongo yet', c1 === 0);
  check('buffer length 2', svc._buffer.length === 2);

  // Third row hits maxBatchSize → auto-flush. The flush is
  // fire-and-forget; we await `flush()` here to deterministically
  // wait for it (rather than racing the unawaited promise).
  await svc.logStatusTransition({
    discordUserId: USER_A,
    guildId: GUILD,
    previousStatus: 'online',
    currentStatus: 'idle',
  });
  await svc.flush(); // make sure any in-flight flush completes
  const c2 = await ActivityLog.countDocuments({ guildId: GUILD });
  check('after threshold → 3 rows persisted', c2 === 3);
  check('buffer drained', svc._buffer.length === 0);
  check('stats.flushes >= 1', svc.stats.flushes >= 1);
  check('stats.written = 3', svc.stats.written === 3);

  // Manual flush with empty buffer is a no-op.
  const n = await svc.flush();
  check('flush() with empty buffer returns 0', n === 0);

  // Mixed types in one batch.
  await clear();
  svc.stats.written = 0;
  await svc.logStatusTransition({
    discordUserId: USER_A,
    guildId: GUILD,
    previousStatus: 'online',
    currentStatus: 'idle',
  });
  await svc.logIdleTimeout({
    discordUserId: USER_A,
    guildId: GUILD,
    timeoutMs: 900_000,
    idleForMs: 1_000_000,
  });
  await svc.flush();
  const types = await ActivityLog.distinct('activityType', { guildId: GUILD });
  check(
    'mixed-type batch persists both types',
    types.includes('presence_update') && types.includes('idle_timeout'),
  );
}

// ── 6. logEventBatch (bulk insert path) ─────────────────────────────────────

async function testBulkInsert() {
  logger.info('— logEventBatch (bulk path)');
  await clear();
  const svc = new ActivityLoggingService({
    options: {
      retentionDays: 0,
      batchingEnabled: false,
      maxBatchSize: 100,
      flushIntervalMs: 5_000,
      samplingEnabled: false,
      samplingDropRatio: 0,
    },
  });
  const events = [
    {
      activityType: 'presence_update',
      discordUserId: USER_A,
      guildId: GUILD,
      metadata: { currentStatus: 'online', stripNull: null },
    },
    {
      activityType: 'idle_timeout',
      discordUserId: USER_A,
      guildId: GUILD,
      metadata: { timeoutMs: 900_000 },
    },
    {
      // Bad shape — should be filtered out.
      activityType: null,
      discordUserId: USER_A,
      guildId: GUILD,
    },
  ];
  const result = await svc.logEventBatch(events);
  check('logEventBatch wrote 2 valid rows (filtered 1 bad)', result.length === 2);
  const types = await ActivityLog.distinct('activityType', { guildId: GUILD });
  check(
    'bulk-inserted both types',
    types.includes('presence_update') && types.includes('idle_timeout'),
  );

  // Pruning applied to bulk path too.
  const row = await ActivityLog.findOne({
    activityType: 'presence_update',
    guildId: GUILD,
  }).lean();
  check('bulk pruning kept currentStatus', row.metadata.currentStatus === 'online');
  check('bulk pruning dropped null', !('stripNull' in row.metadata));

  // Empty / non-array inputs.
  check('logEventBatch([]) → []', (await svc.logEventBatch([])).length === 0);
  check('logEventBatch(null) → []', (await svc.logEventBatch(null)).length === 0);
}

// ── 7. retention policy ─────────────────────────────────────────────────────

async function testRetention() {
  logger.info('— applyRetentionPolicy');
  const svc = new ActivityLoggingService({
    options: {
      retentionDays: 30,
      batchingEnabled: false,
      maxBatchSize: 100,
      flushIntervalMs: 5_000,
      samplingEnabled: false,
      samplingDropRatio: 0,
    },
  });
  // First make sure the TTL index exists (Mongoose creates it from
  // schema.index() at first use — calling create() once forces it).
  await ActivityLog.create({
    activityType: 'presence_update',
    discordUserId: USER_A,
    guildId: GUILD,
    timestamp: new Date(),
  });
  const ok = await svc.applyRetentionPolicy();
  check('applyRetentionPolicy returns true on success', ok === true);

  // Verify the index now has expireAfterSeconds = 30d.
  const indexes = await ActivityLog.collection.indexes();
  const ttl = indexes.find((idx) => idx.name === 'timestamp_ttl');
  check('TTL index exists', !!ttl);
  check('expireAfterSeconds = 30 * 86400', ttl?.expireAfterSeconds === 30 * 86400);

  // Override at call time.
  const ok2 = await svc.applyRetentionPolicy({ retentionDays: 7 });
  check('override retentionDays returns true', ok2 === true);
  const indexes2 = await ActivityLog.collection.indexes();
  const ttl2 = indexes2.find((idx) => idx.name === 'timestamp_ttl');
  check('after override expireAfterSeconds = 7 * 86400', ttl2?.expireAfterSeconds === 7 * 86400);

  // Restore default for subsequent test runs.
  await svc.applyRetentionPolicy({ retentionDays: 90 });
}

// ── 8. init / dispose lifecycle ─────────────────────────────────────────────

async function testLifecycle() {
  logger.info('— init / dispose');
  await clear();
  const svc = new ActivityLoggingService({
    options: {
      retentionDays: 90,
      batchingEnabled: true,
      maxBatchSize: 100,
      flushIntervalMs: 50, // fast for the test
      samplingEnabled: false,
      samplingDropRatio: 0,
    },
  });
  await svc.init();
  check('init() created flush timer', svc._flushTimer !== null);

  await svc.logEvent({
    activityType: 'presence_update',
    discordUserId: USER_A,
    guildId: GUILD,
    metadata: { currentStatus: 'online' },
  });
  check('row buffered, not yet persisted', svc._buffer.length === 1);

  // Wait long enough for the periodic timer to fire.
  await new Promise((r) => setTimeout(r, 200));
  check('timer flushed buffer', svc._buffer.length === 0);
  const c = await ActivityLog.countDocuments({ guildId: GUILD });
  check('persisted by timer flush', c === 1);

  // dispose() clears the timer and drains anything remaining.
  await svc.logEvent({
    activityType: 'presence_update',
    discordUserId: USER_B,
    guildId: GUILD,
  });
  const drained = await svc.dispose();
  check('dispose() flushed remaining row', drained === 1);
  check('dispose() cleared timer', svc._flushTimer === null);

  // Idempotent.
  await svc.dispose();
  check('second dispose() is harmless', svc._buffer.length === 0);
}

// ── Runner ──────────────────────────────────────────────────────────────────

async function main() {
  logger.info('Starting DAM-22 activity logging tests');
  testPrune();
  await connectDatabase();
  try {
    await testTypedMethods();
    await testWritePruning();
    await testSampling();
    await testBatching();
    await testBulkInsert();
    await testRetention();
    await testLifecycle();
  } finally {
    resetActivityLoggingServiceSingleton();
    await clear();
    await disconnectDatabase();
    await mongoose.disconnect().catch(() => {});
  }
  logger.info(`Results: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((err) => {
  logger.error('test-activity-logging crashed', err);
  process.exitCode = 1;
});
