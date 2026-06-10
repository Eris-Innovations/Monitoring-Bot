import { EmbedBuilder } from 'discord.js';
import { connectDatabase, disconnectDatabase, mongoose } from '../src/database/index.js';
import { ActivityLog } from '../src/database/models/index.js';
import {
  CATEGORY_PERMANENT,
  CATEGORY_TRANSIENT,
  CATEGORY_UNKNOWN,
  classifyError,
  isUnreachableUserError,
} from '../src/notifications/errors.js';
import {
  DEFAULT_RETRY_OPTIONS,
  computeBackoffMs,
  deliverWithRetry,
} from '../src/notifications/retry.js';
import { dmAdapter } from '../src/notifications/adapters/dmAdapter.js';
import { channelAdapter } from '../src/notifications/adapters/channelAdapter.js';
import { NotificationService } from '../src/notifications/notificationService.js';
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

// Mongo guild used for integration audit-row assertions.
const GUILD = 'aaaaaaaaaaaaaaaaaaaa';
const USER_A = 'bbbbbbbbbbbbbbbbbbbb';
const CHANNEL_ID = 'cccccccccccccccccccc';

// ── Helpers ──────────────────────────────────────────────────────────────────

function makeError({ code, status, networkCode, retryAfter, headers, cause }) {
  const err = new Error(`mock error code=${code ?? '?'} status=${status ?? '?'}`);
  if (code !== undefined) err.code = code;
  if (status !== undefined) err.status = status;
  if (networkCode) err.code = networkCode; // network code uses .code as string
  if (retryAfter !== undefined) err.retry_after = retryAfter;
  if (headers) err.headers = headers;
  if (cause) err.cause = cause;
  return err;
}

function makeFakeUser({ id, shouldFailWith = null, failNTimes = 0 } = {}) {
  let calls = 0;
  const sent = [];
  return {
    id,
    sent,
    callCount() {
      return calls;
    },
    send: async (payload) => {
      calls += 1;
      if (shouldFailWith && calls <= failNTimes) {
        throw shouldFailWith;
      }
      sent.push(payload);
      return { id: `msg_${id}_${calls}`, channelId: `dm_${id}` };
    },
  };
}

function makeFakeChannel({ id, shouldFailWith = null, failNTimes = 0, sendable = true } = {}) {
  let calls = 0;
  const sent = [];
  const ch = {
    id,
    sent,
    callCount() {
      return calls;
    },
    isTextBased: () => sendable,
  };
  if (sendable) {
    ch.send = async (payload) => {
      calls += 1;
      if (shouldFailWith && calls <= failNTimes) {
        throw shouldFailWith;
      }
      sent.push(payload);
      return { id: `ch_msg_${id}_${calls}`, channelId: id };
    };
  }
  return ch;
}

async function clearTestData() {
  await ActivityLog.deleteMany({ guildId: GUILD });
}

// ── Pure: classifyError ──────────────────────────────────────────────────────

async function classifyErrorTests() {
  logger.info('--- classifyError: permanent codes ---');
  for (const code of [50007, 20026, 10003, 10013, 50001, 50013, 50035, 10008]) {
    const c = classifyError(makeError({ code }));
    check(`code=${code} → permanent`, c.category === CATEGORY_PERMANENT);
    check(`code=${code} → !retryable`, c.retryable === false);
    check(`code=${code} → has stable reason`, typeof c.reason === 'string' && c.reason.length > 0);
  }

  logger.info('--- classifyError: 4xx HTTP without Discord code → permanent ---');
  for (const status of [400, 401, 403, 404]) {
    const c = classifyError(makeError({ status }));
    check(`status=${status} → permanent`, c.category === CATEGORY_PERMANENT);
    check(`status=${status} → !retryable`, c.retryable === false);
    check(`status=${status} → reason=http-${status}`, c.reason === `http-${status}`);
  }

  logger.info('--- classifyError: transient HTTP ---');
  for (const status of [429, 500, 502, 503, 504, 408, 425]) {
    const c = classifyError(makeError({ status }));
    check(`status=${status} → transient`, c.category === CATEGORY_TRANSIENT);
    check(`status=${status} → retryable`, c.retryable === true);
  }

  logger.info('--- classifyError: 429 with retry-after ---');
  const rateLimited = classifyError(makeError({ status: 429, headers: { 'Retry-After': '2' } }));
  check('429 → rate-limit reason', rateLimited.reason === 'rate-limit');
  check('429 → retryAfterMs == 2000', rateLimited.retryAfterMs === 2000);

  logger.info('--- classifyError: Discord rate-limit body field ---');
  const rateLimitBody = classifyError(makeError({ status: 429, retryAfter: 1.5 }));
  check('body retry_after=1.5 → retryAfterMs=1500', rateLimitBody.retryAfterMs === 1500);

  logger.info('--- classifyError: network codes ---');
  for (const networkCode of ['ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'UND_ERR_SOCKET']) {
    const c = classifyError({ code: networkCode });
    check(`networkCode=${networkCode} → transient`, c.category === CATEGORY_TRANSIENT);
    check(`networkCode=${networkCode} → retryable`, c.retryable === true);
    check(
      `networkCode=${networkCode} → reason network:lowercased`,
      c.reason === `network:${networkCode.toLowerCase()}`,
    );
  }

  logger.info('--- classifyError: network code via cause ---');
  const causeErr = classifyError({
    message: 'fetch failed',
    cause: { code: 'ECONNRESET' },
  });
  check('cause.code=ECONNRESET → transient', causeErr.category === CATEGORY_TRANSIENT);

  logger.info('--- classifyError: unknown → unknown category ---');
  const unknown = classifyError(makeError({ status: 418 })); // teapot
  check('status=418 → permanent (4xx default)', unknown.category === CATEGORY_PERMANENT);
  const noInfo = classifyError(new Error('boom'));
  check('no info → unknown', noInfo.category === CATEGORY_UNKNOWN);
  check('no info → not retryable', noInfo.retryable === false);

  logger.info('--- classifyError: defensive ---');
  check('classifyError(null) → unknown', classifyError(null).category === CATEGORY_UNKNOWN);
  check(
    'classifyError(undefined) → unknown',
    classifyError(undefined).category === CATEGORY_UNKNOWN,
  );
  check('classifyError("string") → unknown', classifyError('boom').category === CATEGORY_UNKNOWN);
  check('result is frozen', Object.isFrozen(classifyError(makeError({ code: 50007 }))));

  logger.info('--- isUnreachableUserError ---');
  check('50007 → unreachable', isUnreachableUserError(classifyError(makeError({ code: 50007 }))));
  check('10013 → unreachable', isUnreachableUserError(classifyError(makeError({ code: 10013 }))));
  check('10003 → unreachable', isUnreachableUserError(classifyError(makeError({ code: 10003 }))));
  check('20026 → unreachable', isUnreachableUserError(classifyError(makeError({ code: 20026 }))));
  check(
    '50013 missing-perms → NOT unreachable',
    !isUnreachableUserError(classifyError(makeError({ code: 50013 }))),
  );
  check(
    '500 → NOT unreachable',
    !isUnreachableUserError(classifyError(makeError({ status: 500 }))),
  );
}

// ── Pure: computeBackoffMs ───────────────────────────────────────────────────

function backoffTests() {
  logger.info('--- computeBackoffMs: exponential growth ---');
  // Pin jitter to mid-point (0.5 → 2*0.5-1 = 0 → no jitter)
  const noJitter = () => 0.5;
  const opts = { baseDelayMs: 100, maxDelayMs: 10_000, jitterPct: 0.2 };
  check(
    'attempt 1 → base=100',
    computeBackoffMs({ attempt: 1, options: opts, jitterFn: noJitter }) === 100,
  );
  check(
    'attempt 2 → 200',
    computeBackoffMs({ attempt: 2, options: opts, jitterFn: noJitter }) === 200,
  );
  check(
    'attempt 3 → 400',
    computeBackoffMs({ attempt: 3, options: opts, jitterFn: noJitter }) === 400,
  );
  check(
    'attempt 4 → 800',
    computeBackoffMs({ attempt: 4, options: opts, jitterFn: noJitter }) === 800,
  );
  check(
    'capped at maxDelayMs (10000)',
    computeBackoffMs({ attempt: 100, options: opts, jitterFn: noJitter }) === 10_000,
  );

  logger.info('--- computeBackoffMs: jitter band ---');
  const opts2 = { baseDelayMs: 1000, maxDelayMs: 10_000, jitterPct: 0.2 };
  // jitterFn=0 → 2*0-1 = -1 → -20% jitter
  const lowJitter = computeBackoffMs({ attempt: 1, options: opts2, jitterFn: () => 0 });
  check(`jitter=-20% → ${lowJitter} ≈ 800`, lowJitter === 800);
  // jitterFn=1 (effectively) → 2*1-1 = +1 → +20% jitter
  const hiJitter = computeBackoffMs({ attempt: 1, options: opts2, jitterFn: () => 0.999999 });
  check(`jitter=+20% → ${hiJitter} ≈ 1200`, hiJitter >= 1199 && hiJitter <= 1200);

  logger.info('--- computeBackoffMs: retryAfter wins ---');
  const fromHint = computeBackoffMs({
    attempt: 1,
    classification: { retryAfterMs: 5000 },
    options: opts,
    jitterFn: noJitter,
  });
  check(`retryAfter=5000 → uses hint (=${fromHint})`, fromHint === 5000);

  const hintCapped = computeBackoffMs({
    attempt: 1,
    classification: { retryAfterMs: 50_000 },
    options: opts,
    jitterFn: noJitter,
  });
  check(`retryAfter clamped to maxDelayMs (=${hintCapped})`, hintCapped === opts.maxDelayMs);

  logger.info('--- computeBackoffMs: never negative ---');
  // With huge jitterPct and negative jitter, raw could go negative —
  // clamped to 0.
  const clamped = computeBackoffMs({
    attempt: 1,
    options: { baseDelayMs: 100, maxDelayMs: 1000, jitterPct: 2.0 },
    jitterFn: () => 0,
  });
  check(`absurd jitter clamps to 0 (=${clamped})`, clamped >= 0);
}

// ── deliverWithRetry: end-to-end retry semantics ─────────────────────────────

async function retryTests() {
  logger.info('--- deliverWithRetry: success on first try ---');
  let calls = 0;
  const ok = await deliverWithRetry({
    deliver: () => {
      calls += 1;
      return { messageId: 'm1' };
    },
    sleepFn: () => Promise.resolve(),
  });
  check('first-try: delivered=true', ok.delivered === true);
  check('first-try: attempts=1', ok.attempts === 1);
  check('first-try: result.messageId=m1', ok.result.messageId === 'm1');
  check('first-try: deliver called once', calls === 1);
  check('first-try: history.length=1', ok.history.length === 1);

  logger.info('--- deliverWithRetry: retry on transient, succeed on attempt 2 ---');
  let calls2 = 0;
  const transientOnce = await deliverWithRetry({
    deliver: () => {
      calls2 += 1;
      if (calls2 === 1) throw makeError({ status: 500 });
      return { messageId: 'm2' };
    },
    options: { ...DEFAULT_RETRY_OPTIONS, maxAttempts: 3, baseDelayMs: 1 },
    sleepFn: () => Promise.resolve(),
  });
  check('transient → recovered on attempt 2', transientOnce.delivered === true);
  check('transient → attempts=2', transientOnce.attempts === 2);
  check('transient → history.length=2', transientOnce.history.length === 2);
  check('transient → history[0].ok=false', transientOnce.history[0].ok === false);
  check('transient → history[1].ok=true', transientOnce.history[1].ok === true);

  logger.info('--- deliverWithRetry: permanent → fail immediately ---');
  let calls3 = 0;
  const perm = await deliverWithRetry({
    deliver: () => {
      calls3 += 1;
      throw makeError({ code: 50007 });
    },
    options: { ...DEFAULT_RETRY_OPTIONS, maxAttempts: 5, baseDelayMs: 1 },
    sleepFn: () => Promise.resolve(),
  });
  check('permanent: delivered=false', perm.delivered === false);
  check('permanent: attempts=1 (no retries)', perm.attempts === 1);
  check('permanent: deliver called once', calls3 === 1);
  check('permanent: classification.code=50007', perm.classification?.code === 50007);
  check(
    'permanent: classification.reason=dm-blocked',
    perm.classification?.reason === 'dm-blocked',
  );

  logger.info('--- deliverWithRetry: exhaust all attempts ---');
  let calls4 = 0;
  const exhausted = await deliverWithRetry({
    deliver: () => {
      calls4 += 1;
      throw makeError({ status: 503 });
    },
    options: { ...DEFAULT_RETRY_OPTIONS, maxAttempts: 3, baseDelayMs: 1 },
    sleepFn: () => Promise.resolve(),
  });
  check('exhausted: delivered=false', exhausted.delivered === false);
  check('exhausted: attempts=3', exhausted.attempts === 3);
  check('exhausted: deliver called 3 times', calls4 === 3);
  check('exhausted: history.length=3', exhausted.history.length === 3);
  check(
    'exhausted: history[0].delayBeforeMs > 0 (sleep scheduled)',
    exhausted.history[0].delayBeforeMs > 0,
  );
  check(
    'exhausted: history[2].delayBeforeMs == 0 (no sleep on final)',
    exhausted.history[2].delayBeforeMs === 0,
  );

  logger.info('--- deliverWithRetry: onAttempt callback ---');
  const events = [];
  await deliverWithRetry({
    deliver: () => {
      throw makeError({ status: 500 });
    },
    options: { maxAttempts: 2, baseDelayMs: 1 },
    sleepFn: () => Promise.resolve(),
    onAttempt: (e) => events.push(e),
  });
  check('onAttempt: fired twice', events.length === 2);
  check('onAttempt: attempt numbers 1,2', events[0].attempt === 1 && events[1].attempt === 2);

  logger.info('--- deliverWithRetry: 429 with retry-after hint ---');
  let calls5 = 0;
  let slept = 0;
  const rateLimited = await deliverWithRetry({
    deliver: () => {
      calls5 += 1;
      if (calls5 === 1) throw makeError({ status: 429, headers: { 'Retry-After': '1' } });
      return { messageId: 'm5' };
    },
    options: { maxAttempts: 2, baseDelayMs: 100, maxDelayMs: 5000, jitterPct: 0 },
    sleepFn: (ms) => {
      slept = ms;
      return Promise.resolve();
    },
    jitterFn: () => 0.5,
  });
  check('429+retry-after: recovered', rateLimited.delivered === true);
  check('429+retry-after: slept ~1000ms (the hint)', slept === 1000);

  logger.info('--- deliverWithRetry: bad deliver type ---');
  let threw = false;
  try {
    await deliverWithRetry({ deliver: 'not a fn' });
  } catch {
    threw = true;
  }
  check('non-function deliver → throws TypeError', threw);
}

// ── Adapters ─────────────────────────────────────────────────────────────────

async function adapterTests() {
  logger.info('--- dmAdapter ---');
  check('dmAdapter.name = "dm"', dmAdapter.name === 'dm');
  check('dmAdapter.category = "private"', dmAdapter.category === 'private');
  check('canDeliver: true for { send }', dmAdapter.canDeliver({ send: async () => ({}) }));
  check(
    'canDeliver: true for { user: { send } }',
    dmAdapter.canDeliver({ user: { send: async () => ({}) } }),
  );
  check('canDeliver: false for null', !dmAdapter.canDeliver(null));
  check('canDeliver: false for {}', !dmAdapter.canDeliver({}));

  const user = makeFakeUser({ id: 'u1' });
  const dmRes = await dmAdapter.deliver(user, { embeds: [{ title: 't' }] });
  check('dm.deliver: returns messageId', dmRes.messageId === 'msg_u1_1');
  check('dm.deliver: returns channelId', dmRes.channelId === 'dm_u1');
  check('dm.deliver: user.send called', user.callCount() === 1);
  check('dm.describe: "dm:u1"', dmAdapter.describe(user) === 'dm:u1');

  let dmThrew = false;
  try {
    await dmAdapter.deliver({}, { embeds: [] });
  } catch {
    dmThrew = true;
  }
  check('dm.deliver: throws on invalid target', dmThrew);

  logger.info('--- channelAdapter ---');
  check('channelAdapter.name = "channel"', channelAdapter.name === 'channel');
  check('channelAdapter.category = "public"', channelAdapter.category === 'public');

  const goodCh = makeFakeChannel({ id: 'c1' });
  check('canDeliver: true for sendable text channel', channelAdapter.canDeliver(goodCh));

  const voiceCh = makeFakeChannel({ id: 'c2', sendable: false });
  // sendable=false → no .send() at all, so canDeliver=false
  check('canDeliver: false when no .send', !channelAdapter.canDeliver(voiceCh));

  // Channel where isTextBased() returns false → still blocked even if .send exists
  const fakeVoice = { id: 'c3', send: async () => ({}), isTextBased: () => false };
  check('canDeliver: respects isTextBased=false', !channelAdapter.canDeliver(fakeVoice));

  const chRes = await channelAdapter.deliver(goodCh, { embeds: [] });
  check('channel.deliver: returns messageId', chRes.messageId === 'ch_msg_c1_1');
  check('channel.deliver: returns channelId', chRes.channelId === 'c1');
}

// ── NotificationService: type/adapter registry ───────────────────────────────

async function registryTests() {
  logger.info('--- NotificationService registry ---');
  const svc = new NotificationService({ log: logger });

  check('listTypes empty initially', svc.listTypes().length === 0);
  check('hasAdapter("dm") false initially', !svc.hasAdapter('dm'));

  svc.registerAdapter(dmAdapter);
  svc.registerAdapter(channelAdapter);
  check('after register: hasAdapter("dm")', svc.hasAdapter('dm'));
  check('after register: hasAdapter("channel")', svc.hasAdapter('channel'));
  check('after register: getAdapter returns object', svc.getAdapter('dm') === dmAdapter);

  // Bad adapter shape
  let regErr = false;
  try {
    svc.registerAdapter({ name: 'broken' /* no deliver */ });
  } catch {
    regErr = true;
  }
  check('register adapter without deliver → throws', regErr);

  const validType = {
    key: 'test_type',
    defaultAdapters: ['dm'],
    auditTypes: { sent: 'dm_reminder_sent', failed: 'dm_reminder_failed' },
    buildMessage: () => ({ content: 'hello' }),
  };
  svc.registerType(validType);
  check('registered: hasType("test_type")', svc.hasType('test_type'));
  check('listTypes contains test_type', svc.listTypes().includes('test_type'));

  // Bad type shapes
  let typeErr = 0;
  for (const bad of [
    {},
    { key: 'x' },
    { key: 'x', defaultAdapters: [] },
    {
      key: 'x',
      defaultAdapters: ['dm'],
      buildMessage: () => ({}),
      /* no auditTypes */
    },
    { key: 'x', defaultAdapters: ['dm'], auditTypes: { sent: 'x' /* no failed */ } },
  ]) {
    try {
      svc.registerType(bad);
    } catch {
      typeErr += 1;
    }
  }
  check(`bad type shapes → 5 throws (got ${typeErr})`, typeErr === 5);

  // Re-register same key: REPLACES previous
  svc.registerType({
    key: 'test_type',
    defaultAdapters: ['channel'],
    auditTypes: { sent: 'dm_reminder_sent', failed: 'dm_reminder_failed' },
    buildMessage: () => ({ content: 'replaced' }),
  });
  check(
    'reregister: defaultAdapters replaced',
    svc.getType('test_type').defaultAdapters[0] === 'channel',
  );
}

// ── dispatch: end-to-end through the framework ───────────────────────────────

async function dispatchTests() {
  logger.info('--- dispatch: unknown type → throws ---');
  const svc = new NotificationService({
    log: logger,
    activityLogModel: ActivityLog,
    retryOptions: { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0, jitterPct: 0 },
  });
  svc.registerAdapter(dmAdapter);
  svc.registerAdapter(channelAdapter);

  let unknownThrew = false;
  try {
    await svc.dispatch({ type: 'never_registered', payload: {}, recipient: {} });
  } catch {
    unknownThrew = true;
  }
  check('unknown type → throws', unknownThrew);

  // Register a generic test type with the audit slots we already have
  // in the ActivityLog enum (any DAM-12+ type works; reuse app_alert_*).
  svc.registerType({
    key: 'integration_test',
    defaultAdapters: ['channel', 'dm'],
    auditTypes: { sent: 'app_alert_sent', failed: 'app_alert_failed' },
    buildMessage(payload, adapterName) {
      const embed = new EmbedBuilder()
        .setTitle(`Hello from ${adapterName}`)
        .setDescription(payload.body)
        .setFooter({ text: payload.footer ?? 'fwk' });
      return { embeds: [embed] };
    },
    buildAuditMetadata(payload, adapterName) {
      return { customField: 'preserved', adapterEcho: adapterName };
    },
  });

  await clearTestData();

  logger.info('--- dispatch: happy path, both surfaces deliver ---');
  const userOK = makeFakeUser({ id: USER_A });
  const channelOK = makeFakeChannel({ id: CHANNEL_ID });
  const result = await svc.dispatch({
    type: 'integration_test',
    payload: { body: 'one body' },
    recipient: { dm: userOK, channel: channelOK },
    correlation: { discordUserId: USER_A, guildId: GUILD, sessionId: 'sess-1' },
    timestamp: new Date(),
  });

  check('happy: dispatched', result.dispatched === true);
  check('happy: anySent', result.anySent === true);
  check('happy: surfaces.channel.delivered', result.surfaces.channel?.delivered === true);
  check('happy: surfaces.dm.delivered', result.surfaces.dm?.delivered === true);
  check('happy: channel.send called', channelOK.callCount() === 1);
  check('happy: user.send called', userOK.callCount() === 1);
  check('happy: totalAttempts == 2', result.totalAttempts === 2);

  // Audit rows
  const sentRows = await ActivityLog.find({
    guildId: GUILD,
    activityType: 'app_alert_sent',
  }).lean();
  check('happy: 2 sent rows', sentRows.length === 2);
  const surfaces = new Set(sentRows.map((r) => r.metadata?.surface));
  check('happy: surfaces include channel + dm', surfaces.has('channel') && surfaces.has('dm'));
  const channelRow = sentRows.find((r) => r.metadata?.surface === 'channel');
  check(
    'happy: channelRow metadata.title rendered',
    channelRow?.metadata?.title === 'Hello from channel',
  );
  check(
    'happy: channelRow customField preserved',
    channelRow?.metadata?.customField === 'preserved',
  );
  check('happy: channelRow adapterEcho=channel', channelRow?.metadata?.adapterEcho === 'channel');
  check('happy: channelRow attempts=1', channelRow?.metadata?.attempts === 1);
  check('happy: channelRow retried=false', channelRow?.metadata?.retried === false);

  logger.info('--- dispatch: dm-only routing override ---');
  await clearTestData();
  const userDM = makeFakeUser({ id: USER_A });
  const channelUnused = makeFakeChannel({ id: CHANNEL_ID });
  const dmOnly = await svc.dispatch({
    type: 'integration_test',
    payload: { body: 'dm only' },
    recipient: { dm: userDM, channel: channelUnused },
    routing: { adapters: ['dm'] },
    correlation: { discordUserId: USER_A, guildId: GUILD },
    timestamp: new Date(),
  });
  check('dm-only: surfaces.channel undefined', dmOnly.surfaces.channel === undefined);
  check('dm-only: surfaces.dm delivered', dmOnly.surfaces.dm?.delivered === true);
  check('dm-only: channel.send NOT called', channelUnused.callCount() === 0);
  check('dm-only: user.send called', userDM.callCount() === 1);

  logger.info('--- dispatch: no recipient for adapter → attempted=false, no audit ---');
  await clearTestData();
  const userNoCh = makeFakeUser({ id: USER_A });
  const noChannel = await svc.dispatch({
    type: 'integration_test',
    payload: { body: 'x' },
    recipient: { dm: userNoCh /* no channel */ },
    correlation: { discordUserId: USER_A, guildId: GUILD },
    timestamp: new Date(),
  });
  check(
    'no-channel: surfaces.channel.attempted=false',
    noChannel.surfaces.channel.attempted === false,
  );
  check(
    'no-channel: surfaces.channel.delivered=false',
    noChannel.surfaces.channel.delivered === false,
  );
  check(
    'no-channel: surfaces.channel.reason=no-target',
    noChannel.surfaces.channel.reason === 'no-target',
  );
  check('no-channel: surfaces.dm delivered', noChannel.surfaces.dm?.delivered === true);
  const totalAuditNoCh = await ActivityLog.countDocuments({ guildId: GUILD });
  check('no-channel: only DM sent row written (1 total)', totalAuditNoCh === 1);

  logger.info('--- dispatch: permanent failure on DM → fail, channel still delivers ---');
  await clearTestData();
  const dmBlocked = makeFakeUser({
    id: USER_A,
    shouldFailWith: makeError({ code: 50007 }),
    failNTimes: Number.POSITIVE_INFINITY,
  });
  const chanOK = makeFakeChannel({ id: CHANNEL_ID });
  const permFail = await svc.dispatch({
    type: 'integration_test',
    payload: { body: 'x' },
    recipient: { dm: dmBlocked, channel: chanOK },
    correlation: { discordUserId: USER_A, guildId: GUILD, sessionId: 'sess-blocked' },
    timestamp: new Date(),
  });
  check('perm: channel delivered', permFail.surfaces.channel?.delivered === true);
  check('perm: dm not delivered', permFail.surfaces.dm?.delivered === false);
  check('perm: dm.unreachable=true', permFail.surfaces.dm?.unreachable === true);
  check(
    'perm: dm.classification.reason=dm-blocked',
    permFail.surfaces.dm?.classification?.reason === 'dm-blocked',
  );
  check('perm: dm.attempts=1 (no retry on permanent)', permFail.surfaces.dm?.attempts === 1);

  const failedDmRow = await ActivityLog.findOne({
    guildId: GUILD,
    activityType: 'app_alert_failed',
    'metadata.surface': 'dm',
  }).lean();
  check('perm: failed dm audit row exists', Boolean(failedDmRow));
  check('perm: failed dm errorCode=50007', failedDmRow?.metadata?.errorCode === 50007);
  check('perm: failed dm unreachable=true', failedDmRow?.metadata?.unreachable === true);
  check('perm: failed dm reason=dm-blocked', failedDmRow?.metadata?.reason === 'dm-blocked');
  check('perm: failed dm sessionId preserved', failedDmRow?.metadata?.sessionId === 'sess-blocked');

  logger.info('--- dispatch: transient failure → retried within service ---');
  await clearTestData();
  // Use a service with retries enabled
  const retrySvc = new NotificationService({
    log: logger,
    activityLogModel: ActivityLog,
    retryOptions: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 5, jitterPct: 0 },
  });
  retrySvc.registerAdapter(dmAdapter);
  retrySvc.registerAdapter(channelAdapter);
  retrySvc.registerType({
    key: 'integration_test',
    defaultAdapters: ['dm'],
    auditTypes: { sent: 'app_alert_sent', failed: 'app_alert_failed' },
    buildMessage: () => ({ embeds: [new EmbedBuilder().setTitle('try')] }),
  });

  const flakyUser = makeFakeUser({
    id: USER_A,
    shouldFailWith: makeError({ status: 503 }),
    failNTimes: 2, // fail first 2, succeed on 3rd
  });
  const recovered = await retrySvc.dispatch({
    type: 'integration_test',
    payload: { body: 'flaky' },
    recipient: { dm: flakyUser },
    correlation: { discordUserId: USER_A, guildId: GUILD },
    timestamp: new Date(),
  });
  check('flaky: recovered, delivered=true', recovered.surfaces.dm?.delivered === true);
  check('flaky: attempts=3', recovered.surfaces.dm?.attempts === 3);
  check('flaky: retried=true', recovered.surfaces.dm?.retried === true);
  check('flaky: user.send called 3 times', flakyUser.callCount() === 3);

  const flakyRow = await ActivityLog.findOne({
    guildId: GUILD,
    activityType: 'app_alert_sent',
    'metadata.surface': 'dm',
  }).lean();
  check('flaky: sent row has attempts=3', flakyRow?.metadata?.attempts === 3);
  check('flaky: sent row has retried=true', flakyRow?.metadata?.retried === true);
  check(
    'flaky: sent row has attemptHistory length=3',
    Array.isArray(flakyRow?.metadata?.attemptHistory) &&
      flakyRow.metadata.attemptHistory.length === 3,
  );
  check('flaky: attemptHistory[0].ok=false', flakyRow?.metadata?.attemptHistory?.[0]?.ok === false);
  check('flaky: attemptHistory[2].ok=true', flakyRow?.metadata?.attemptHistory?.[2]?.ok === true);

  logger.info('--- dispatch: transient → exhausted after maxAttempts ---');
  await clearTestData();
  const alwaysFlaky = makeFakeUser({
    id: USER_A,
    shouldFailWith: makeError({ status: 503 }),
    failNTimes: Number.POSITIVE_INFINITY,
  });
  const exhaust = await retrySvc.dispatch({
    type: 'integration_test',
    payload: { body: 'doomed' },
    recipient: { dm: alwaysFlaky },
    correlation: { discordUserId: USER_A, guildId: GUILD },
    timestamp: new Date(),
  });
  check('exhaust: not delivered', exhaust.surfaces.dm?.delivered === false);
  check('exhaust: attempts=3', exhaust.surfaces.dm?.attempts === 3);
  check('exhaust: user.send called 3 times', alwaysFlaky.callCount() === 3);
  check(
    'exhaust: classification reason starts with http-',
    exhaust.surfaces.dm?.classification?.reason === 'http-503',
  );

  const exhRow = await ActivityLog.findOne({
    guildId: GUILD,
    activityType: 'app_alert_failed',
    'metadata.surface': 'dm',
  }).lean();
  check('exhaust: failed audit row has attempts=3', exhRow?.metadata?.attempts === 3);
  check('exhaust: failed audit row has retried=true', exhRow?.metadata?.retried === true);

  logger.info('--- dispatch: adapter not registered → no audit, internal log ---');
  await clearTestData();
  const tiny = new NotificationService({
    log: logger,
    activityLogModel: ActivityLog,
    retryOptions: { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0, jitterPct: 0 },
  });
  tiny.registerAdapter(dmAdapter);
  tiny.registerType({
    key: 'integration_test',
    defaultAdapters: ['dm', 'unknown_adapter'],
    auditTypes: { sent: 'app_alert_sent', failed: 'app_alert_failed' },
    buildMessage: () => ({ embeds: [new EmbedBuilder().setTitle('x')] }),
  });
  const ghostUser = makeFakeUser({ id: USER_A });
  const ghost = await tiny.dispatch({
    type: 'integration_test',
    payload: { body: 'x' },
    recipient: { dm: ghostUser, unknown_adapter: {} },
    correlation: { discordUserId: USER_A, guildId: GUILD },
    timestamp: new Date(),
  });
  check('ghost adapter: dm delivered', ghost.surfaces.dm?.delivered === true);
  check(
    'ghost adapter: surfaces.unknown_adapter.attempted=false',
    ghost.surfaces.unknown_adapter?.attempted === false,
  );
  check(
    'ghost adapter: reason=adapter-not-registered',
    ghost.surfaces.unknown_adapter?.reason === 'adapter-not-registered',
  );
  const ghostAudit = await ActivityLog.countDocuments({
    guildId: GUILD,
    activityType: 'app_alert_failed',
  });
  check('ghost adapter: NO failed audit row (it is a config bug)', ghostAudit === 0);

  logger.info('--- dispatch: buildMessage throws → audit failed row, no Discord call ---');
  await clearTestData();
  const buildThrowSvc = new NotificationService({
    log: logger,
    activityLogModel: ActivityLog,
    retryOptions: { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0, jitterPct: 0 },
  });
  buildThrowSvc.registerAdapter(dmAdapter);
  buildThrowSvc.registerType({
    key: 'integration_test',
    defaultAdapters: ['dm'],
    auditTypes: { sent: 'app_alert_sent', failed: 'app_alert_failed' },
    buildMessage: () => {
      throw new Error('template broken');
    },
  });
  const innocentUser = makeFakeUser({ id: USER_A });
  const buildFail = await buildThrowSvc.dispatch({
    type: 'integration_test',
    payload: { body: 'x' },
    recipient: { dm: innocentUser },
    correlation: { discordUserId: USER_A, guildId: GUILD },
    timestamp: new Date(),
  });
  check('build-throw: delivered=false', buildFail.surfaces.dm?.delivered === false);
  check(
    'build-throw: reason=build-message-failed',
    buildFail.surfaces.dm?.reason === 'build-message-failed',
  );
  check('build-throw: user.send never called', innocentUser.callCount() === 0);

  const buildFailRow = await ActivityLog.findOne({
    guildId: GUILD,
    activityType: 'app_alert_failed',
  }).lean();
  check('build-throw: failed audit row written', Boolean(buildFailRow));
  check(
    'build-throw: reason=build-message-failed',
    buildFailRow?.metadata?.reason === 'build-message-failed',
  );
}

async function main() {
  await connectDatabase();
  try {
    await classifyErrorTests();
    backoffTests();
    await retryTests();
    await adapterTests();
    await registryTests();
    await dispatchTests();
  } finally {
    try {
      await clearTestData();
    } catch (cleanupErr) {
      logger.warn('Cleanup failed (non-fatal)', cleanupErr);
    }
    await mongoose.connection.close();
    await disconnectDatabase();
  }
  logger.info(`\n--- Notification Service Tests Summary ---`);
  logger.info(`  passed: ${passed}`);
  logger.info(`  failed: ${failed}`);
  if (failed > 0) process.exit(1);
}

main().catch(async (err) => {
  logger.error('test-notification-service crashed', err);
  try {
    await disconnectDatabase();
  } catch {
    // ignore
  }
  process.exit(1);
});
