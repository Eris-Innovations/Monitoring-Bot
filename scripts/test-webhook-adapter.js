/**
 * DAM-17 webhook adapter & end-to-end integration tests.
 *
 * Three tiers:
 *   1. Pure formatters  (no fetch, no Mongo)        — discord / slack / generic
 *   2. Webhook adapter  (mocked fetch, no Mongo)    — canDeliver, success, 4xx,
 *                                                     5xx, 429+Retry-After,
 *                                                     timeout, network, sanitization
 *   3. Framework integration (mocked fetch + Mongo) — dispatch through the real
 *      NotificationService writing real audit rows. Confirms the
 *      deliveryResult.metadata extension is wired and that audit rows store
 *      ONLY the sanitized endpoint (never the token).
 *
 * Mocks: we inject `fetchImpl` rather than monkey-patching globalThis.fetch.
 * The adapter accepts an injected fetch precisely so tests don't have to
 * touch globals.
 */

import { EmbedBuilder } from 'discord.js';
import { connectDatabase, disconnectDatabase, mongoose } from '../src/database/index.js';
import { ActivityLog } from '../src/database/models/index.js';
import {
  buildWebhookBody,
  createWebhookAdapter,
  sanitizeWebhookUrl,
  WEBHOOK_ADAPTER_NAME,
} from '../src/notifications/adapters/webhookAdapter.js';
import {
  discordMarkdownToSlackMrkdwn,
  formatDiscordPayload,
  formatGenericPayload,
  formatSlackPayload,
  pickPrimaryEmbed,
} from '../src/notifications/payloadFormatters/index.js';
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

const GUILD = 'aaaaaaaaaaaaaaaaaaaa';
const USER = 'bbbbbbbbbbbbbbbbbbbb';

// ── Mock fetch ───────────────────────────────────────────────────────────────

/**
 * Build a mock fetch that returns configurable responses based on the
 * URL or call-order. Returns the function plus a `.calls` array for
 * assertions.
 */
function makeMockFetch(responder) {
  const calls = [];
  async function mockFetch(url, init) {
    calls.push({ url, init });
    return responder({ url, init, callIndex: calls.length - 1 });
  }
  mockFetch.calls = calls;
  return mockFetch;
}

/** Build a fake Response object compatible with the adapter's expectations. */
function makeFakeResponse({ status = 200, statusText = 'OK', headers = {}, body = null } = {}) {
  const headersMap = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    headers: {
      get: (name) => headersMap.get(String(name).toLowerCase()) ?? null,
    },
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    json: async () => {
      if (typeof body === 'string') return JSON.parse(body);
      return body;
    },
  };
}

/**
 * Build a fetch that throws an AbortError (simulating timeout) when
 * called. The adapter installs its OWN AbortController and timer, so
 * the easiest way to simulate a timeout in tests is to have the mock
 * fetch never resolve until the controller aborts, then throw an
 * AbortError to mimic real fetch behavior.
 */
function makeTimeoutFetch() {
  return async (_url, init) => {
    return new Promise((_resolve, reject) => {
      const { signal } = init;
      if (signal.aborted) {
        const err = new Error('aborted');
        err.name = 'AbortError';
        return reject(err);
      }
      signal.addEventListener('abort', () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      });
    });
  };
}

// ── Sample notification artifacts ────────────────────────────────────────────

function sampleMessage() {
  const embed = new EmbedBuilder()
    .setTitle('User came online')
    .setDescription('**Manah** is now online in **TestGuild**.')
    .setColor(0x57f287)
    .setFooter({ text: 'Monitored by MonBot' })
    .setTimestamp(new Date('2026-01-15T12:00:00.000Z'));
  return { embeds: [embed] };
}

// ── 1. Pure formatter tests ──────────────────────────────────────────────────

async function testFormatters() {
  logger.info('— pure: discordMarkdownToSlackMrkdwn');
  check('non-string → empty', discordMarkdownToSlackMrkdwn(null) === '');
  check(
    '**bold** → *bold*',
    discordMarkdownToSlackMrkdwn('hello **world** foo') === 'hello *world* foo',
  );
  check('preserves non-bold content', discordMarkdownToSlackMrkdwn('plain text') === 'plain text');
  check(
    '<t:1234567890:R> translates to slack date',
    discordMarkdownToSlackMrkdwn('was here <t:1234567890:R>').includes('<!date^1234567890^'),
  );

  logger.info('— pure: pickPrimaryEmbed');
  check('null message → null', pickPrimaryEmbed(null) === null);
  check('empty embeds → null', pickPrimaryEmbed({ embeds: [] }) === null);
  const m = sampleMessage();
  const picked = pickPrimaryEmbed(m);
  check('reads .data from EmbedBuilder', picked?.title === 'User came online');
  check(
    'works on raw embed object',
    pickPrimaryEmbed({ embeds: [{ title: 'raw' }] })?.title === 'raw',
  );

  logger.info('— pure: formatDiscordPayload');
  {
    const body = formatDiscordPayload({
      message: sampleMessage(),
      target: { url: 'x', username: 'TestBot', avatarUrl: 'https://example.com/a.png' },
    });
    check('passes username through', body.username === 'TestBot');
    check('passes avatar_url through', body.avatar_url === 'https://example.com/a.png');
    check('includes embeds array', Array.isArray(body.embeds) && body.embeds.length === 1);
    const e = body.embeds[0];
    check('embed serialized via toJSON title', e.title === 'User came online');
    check('embed serialized via toJSON color', e.color === 0x57f287);
    check('embed footer survived', e.footer?.text === 'Monitored by MonBot');
  }
  {
    const body = formatDiscordPayload({
      message: { content: 'hello', embeds: [] },
      target: { url: 'x' },
    });
    check('content-only payload preserved', body.content === 'hello');
    check('no embeds field when empty', body.embeds === undefined);
  }
  {
    const body = formatDiscordPayload({ message: { embeds: [] }, target: { url: 'x' } });
    check('empty message gets fallback content', body.content === '(empty notification)');
  }

  logger.info('— pure: formatSlackPayload');
  {
    const body = formatSlackPayload({ message: sampleMessage(), target: { url: 'x' } });
    check('text fallback uses title', body.text === 'User came online');
    check('blocks present', Array.isArray(body.blocks) && body.blocks.length === 3);
    check('first block is header', body.blocks[0].type === 'header');
    check(
      'header text is plain_text',
      body.blocks[0].text?.type === 'plain_text' &&
        body.blocks[0].text?.text === 'User came online',
    );
    check('section block uses mrkdwn', body.blocks[1].type === 'section');
    check(
      'description converted to slack mrkdwn',
      body.blocks[1].text.text === '*Manah* is now online in *TestGuild*.',
    );
    check('context block has footer', body.blocks[2].type === 'context');
    check('footer text preserved', body.blocks[2].elements[0].text === 'Monitored by MonBot');
  }
  {
    const body = formatSlackPayload({
      message: { content: 'plain', embeds: [] },
      target: { url: 'x' },
    });
    check('plain-text fallback when no embed', body.text === 'plain');
    check('no blocks for plain-text-only', body.blocks === undefined);
  }
  {
    const longBody = formatSlackPayload({
      message: {
        embeds: [
          {
            data: {
              title: 'x'.repeat(200),
              description: 'y'.repeat(5000),
            },
          },
        ],
      },
      target: { url: 'x' },
    });
    check('header truncated to ~150', longBody.blocks[0].text.text.length <= 150);
    check('section truncated to ~3000', longBody.blocks[1].text.text.length <= 3000);
  }

  logger.info('— pure: formatGenericPayload');
  {
    const body = formatGenericPayload({
      message: sampleMessage(),
      target: { url: 'x', username: 'MyBot' },
      type: 'presence_status',
      payload: { transition: { from: 'idle', to: 'online' } },
    });
    check('type field surfaces notification key', body.type === 'presence_status');
    check('title pulled from embed', body.title === 'User came online');
    check('body pulled from embed description', body.body?.includes('Manah'));
    check('color pulled from embed', body.color === 0x57f287);
    check('footer pulled from embed', body.footer === 'Monitored by MonBot');
    check('original payload included', body.payload?.transition?.to === 'online');
    check('source defaults to target.username', body.source === 'MyBot');
    check('timestamp present', typeof body.timestamp === 'string');
  }
  {
    const body = formatGenericPayload({ message: { embeds: [] }, target: {}, type: null });
    check(
      'null embed → null fields, default source',
      body.title === null && body.source === 'monitoring-bot',
    );
  }

  logger.info('— pure: sanitizeWebhookUrl');
  check(
    'discord url replaces token segment',
    sanitizeWebhookUrl('https://discord.com/api/webhooks/123/abc-secret-token') ===
      'discord.com/api/webhooks/123/<token>',
  );
  check(
    'slack url replaces token segment',
    sanitizeWebhookUrl('https://hooks.slack.com/services/T0/B0/zzzsecret') ===
      'hooks.slack.com/services/T0/B0/<token>',
  );
  check('invalid url → placeholder', sanitizeWebhookUrl('not-a-url') === '<invalid-url>');
  check(
    'host-only url handled',
    sanitizeWebhookUrl('https://example.com/').includes('example.com'),
  );

  logger.info('— pure: buildWebhookBody dispatches by format');
  const m1 = sampleMessage();
  const discordBody = buildWebhookBody({ target: { format: 'discord', url: 'x' }, message: m1 });
  check('format=discord → embeds array', Array.isArray(discordBody.embeds));
  const slackBody = buildWebhookBody({
    target: { format: 'slack', url: 'x' },
    message: sampleMessage(),
  });
  check('format=slack → blocks array', Array.isArray(slackBody.blocks));
  const genericBody = buildWebhookBody({
    target: { format: 'generic', url: 'x' },
    message: sampleMessage(),
    type: 'app_launch',
  });
  check('format=generic → flat shape with type', genericBody.type === 'app_launch');
  const unknownBody = buildWebhookBody({
    target: { format: 'unknown-format', url: 'x' },
    message: sampleMessage(),
  });
  check('unknown format falls back to discord shape', Array.isArray(unknownBody.embeds));
}

// ── 2. Webhook adapter unit tests ────────────────────────────────────────────

async function testAdapterUnit() {
  logger.info('— adapter: canDeliver');
  const adapter = createWebhookAdapter({ fetchImpl: makeMockFetch(() => makeFakeResponse()) });
  check('canDeliver(string url)', adapter.canDeliver('https://example.com/hook') === true);
  check('canDeliver(http string)', adapter.canDeliver('http://example.com') === true);
  check('canDeliver(envelope)', adapter.canDeliver({ url: 'https://example.com' }) === true);
  check('canDeliver(non-http)', adapter.canDeliver('ftp://x') === false);
  check('canDeliver(null)', adapter.canDeliver(null) === false);
  check('canDeliver(empty)', adapter.canDeliver({}) === false);
  check(
    'describe(envelope)',
    adapter.describe({ url: 'https://discord.com/api/webhooks/1/tok' }).includes('<token>'),
  );

  logger.info('— adapter: successful delivery (json response)');
  {
    const fetchImpl = makeMockFetch(() =>
      makeFakeResponse({
        status: 200,
        headers: { 'content-type': 'application/json', 'x-request-id': 'r1' },
        body: { id: 'msg_42', type: 0 },
      }),
    );
    const a = createWebhookAdapter({ fetchImpl });
    const result = await a.deliver(
      { url: 'https://discord.com/api/webhooks/123/secret-token', format: 'discord' },
      sampleMessage(),
    );
    check('returns message id from response', result.messageId === 'msg_42');
    check(
      'returns sanitized endpoint as channelId',
      result.channelId === 'discord.com/api/webhooks/123/<token>',
    );
    check(
      'metadata.endpoint sanitized',
      result.metadata.endpoint === 'discord.com/api/webhooks/123/<token>',
    );
    check('metadata.format recorded', result.metadata.format === 'discord');
    check('metadata.httpStatus recorded', result.metadata.httpStatus === 200);
    check(
      'response headers captured (request-id only)',
      result.metadata.responseHeaders['x-request-id'] === 'r1',
    );

    const call = fetchImpl.calls[0];
    check('fetch posted to URL', call.url === 'https://discord.com/api/webhooks/123/secret-token');
    check('method=POST', call.init.method === 'POST');
    check('content-type header', call.init.headers['Content-Type'] === 'application/json');
    check('user-agent header set', typeof call.init.headers['User-Agent'] === 'string');
    const sent = JSON.parse(call.init.body);
    check('payload body has embeds', Array.isArray(sent.embeds));
  }

  logger.info('— adapter: extra headers + username forwarded');
  {
    const fetchImpl = makeMockFetch(() => makeFakeResponse({ status: 204, body: '' }));
    const a = createWebhookAdapter({ fetchImpl });
    const r = await a.deliver(
      {
        url: 'https://example.com/hook',
        format: 'generic',
        username: 'CustomBot',
        headers: { Authorization: 'Bearer xyz', 'X-Custom': 'on' },
      },
      sampleMessage(),
    );
    check('204 still success', r.metadata.httpStatus === 204);
    check('no message id when non-json', r.messageId === null);
    const headers = fetchImpl.calls[0].init.headers;
    check('Authorization header forwarded', headers.Authorization === 'Bearer xyz');
    check('custom header forwarded', headers['X-Custom'] === 'on');
    const sent = JSON.parse(fetchImpl.calls[0].init.body);
    check('source picks up username for generic format', sent.source === 'CustomBot');
  }

  logger.info('— adapter: 4xx permanent error');
  {
    const fetchImpl = makeMockFetch(() =>
      makeFakeResponse({ status: 400, statusText: 'Bad Request', body: '{"error":"invalid"}' }),
    );
    const a = createWebhookAdapter({ fetchImpl });
    let thrown;
    try {
      await a.deliver({ url: 'https://example.com/hook' }, sampleMessage());
    } catch (err) {
      thrown = err;
    }
    check('throws on 4xx', thrown instanceof Error);
    check('status attached', thrown?.status === 400);
    check('response body captured for audit', typeof thrown?.responseBody === 'string');
    check('response body capped at 500 chars', (thrown?.responseBody?.length ?? 0) <= 500);
  }

  logger.info('— adapter: 5xx transient error');
  {
    const fetchImpl = makeMockFetch(() =>
      makeFakeResponse({ status: 503, statusText: 'Unavailable' }),
    );
    const a = createWebhookAdapter({ fetchImpl });
    let thrown;
    try {
      await a.deliver({ url: 'https://example.com/hook' }, sampleMessage());
    } catch (err) {
      thrown = err;
    }
    check('throws on 5xx', thrown?.status === 503);
  }

  logger.info('— adapter: 429 with Retry-After');
  {
    const fetchImpl = makeMockFetch(() =>
      makeFakeResponse({ status: 429, headers: { 'retry-after': '2.5' } }),
    );
    const a = createWebhookAdapter({ fetchImpl });
    let thrown;
    try {
      await a.deliver({ url: 'https://example.com/hook' }, sampleMessage());
    } catch (err) {
      thrown = err;
    }
    check('429 throws with status', thrown?.status === 429);
    check(
      '429 throws with headers (so classifyError can read Retry-After)',
      typeof thrown?.headers?.get === 'function' && thrown.headers.get('retry-after') === '2.5',
    );
  }

  logger.info('— adapter: timeout reshapes to ETIMEDOUT');
  {
    const a = createWebhookAdapter({ fetchImpl: makeTimeoutFetch() });
    let thrown;
    try {
      await a.deliver({ url: 'https://example.com/hook', timeoutMs: 50 }, sampleMessage());
    } catch (err) {
      thrown = err;
    }
    check('throws on timeout', thrown instanceof Error);
    check('timeout error has code=ETIMEDOUT', thrown?.code === 'ETIMEDOUT');
  }

  logger.info('— adapter: network failure propagated for classifyError');
  {
    const networkErr = new TypeError('fetch failed');
    networkErr.cause = { code: 'ECONNRESET' };
    const fetchImpl = makeMockFetch(() => {
      throw networkErr;
    });
    const a = createWebhookAdapter({ fetchImpl });
    let thrown;
    try {
      await a.deliver({ url: 'https://example.com/hook' }, sampleMessage());
    } catch (err) {
      thrown = err;
    }
    check('network error propagates', thrown === networkErr);
  }

  logger.info('— adapter: invalid target rejected pre-fetch');
  {
    const fetchImpl = makeMockFetch(() => makeFakeResponse());
    const a = createWebhookAdapter({ fetchImpl });
    let thrown;
    try {
      await a.deliver({}, sampleMessage());
    } catch (err) {
      thrown = err;
    }
    check('missing url throws synchronously', thrown?.code === 'INVALID_TARGET');
    check('no fetch was issued', fetchImpl.calls.length === 0);
  }

  logger.info('— adapter: timeoutMs floor enforced');
  {
    // The adapter clamps timeoutMs to a 100ms minimum; we can't observe
    // that directly via the timer but we can confirm a successful call
    // with a very low requested value doesn't crash and still posts.
    const fetchImpl = makeMockFetch(() => makeFakeResponse({ status: 200, body: '' }));
    const a = createWebhookAdapter({ fetchImpl });
    const r = await a.deliver({ url: 'https://example.com/hook', timeoutMs: 1 }, sampleMessage());
    check('low timeoutMs clamped, still delivered', r.metadata.httpStatus === 200);
  }
}

// ── 3. Framework integration (uses Mongo) ────────────────────────────────────

async function clearAudit() {
  await ActivityLog.deleteMany({ guildId: GUILD });
}

async function testFrameworkIntegration() {
  logger.info('— integration: dispatch to webhook surface writes sanitized audit row');
  await clearAudit();

  const fetchImpl = makeMockFetch(() =>
    makeFakeResponse({
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: { id: 'msg_999' },
    }),
  );

  const service = new NotificationService({
    log: logger,
    activityLogModel: ActivityLog,
    retryOptions: { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0, jitterPct: 0 },
  });
  service.registerAdapter(createWebhookAdapter({ fetchImpl }));
  service.registerType({
    key: 'integration_webhook',
    defaultAdapters: [WEBHOOK_ADAPTER_NAME],
    auditTypes: { sent: 'app_alert_sent', failed: 'app_alert_failed' },
    buildMessage: () => sampleMessage(),
    buildAuditMetadata: () => ({ appName: 'TestApp' }),
  });

  const result = await service.dispatch({
    type: 'integration_webhook',
    payload: { foo: 'bar' },
    recipient: {
      webhook: {
        url: 'https://discord.com/api/webhooks/77/SECRET-TOKEN',
        format: 'discord',
        username: 'IntegrationBot',
      },
    },
    correlation: { discordUserId: USER, guildId: GUILD, sessionId: 'sess-1' },
    timestamp: new Date('2026-02-01T10:00:00.000Z'),
  });

  check('dispatch reports webhook surface sent', result.anySent === true);
  check('surface webhook delivered=true', result.surfaces.webhook?.delivered === true);

  const sentRows = await ActivityLog.find({
    guildId: GUILD,
    activityType: 'app_alert_sent',
  }).lean();
  check('exactly one sent audit row written', sentRows.length === 1);

  const row = sentRows[0] ?? {};
  check('audit row surface=webhook', row.metadata?.surface === 'webhook');
  check(
    'audit row endpoint sanitized (NO secret)',
    row.metadata?.endpoint === 'discord.com/api/webhooks/77/<token>',
  );
  check(
    'audit row endpoint does NOT contain the secret token',
    !JSON.stringify(row.metadata ?? {}).includes('SECRET-TOKEN'),
  );
  check('audit row httpStatus recorded', row.metadata?.httpStatus === 200);
  check('audit row format recorded', row.metadata?.format === 'discord');
  check('audit row correlation sessionId propagated', row.metadata?.sessionId === 'sess-1');
  check('audit row typeMeta merged (appName)', row.metadata?.appName === 'TestApp');
  check('audit row messageId from response', row.metadata?.messageId === 'msg_999');

  logger.info('— integration: 5xx triggers retry within framework, then writes failed row');
  await clearAudit();

  let calls = 0;
  const flakyFetch = makeMockFetch(() => {
    calls += 1;
    return makeFakeResponse({ status: 503 });
  });
  const svc2 = new NotificationService({
    log: logger,
    activityLogModel: ActivityLog,
    retryOptions: { maxAttempts: 2, baseDelayMs: 0, maxDelayMs: 0, jitterPct: 0 },
  });
  svc2.registerAdapter(createWebhookAdapter({ fetchImpl: flakyFetch }));
  svc2.registerType({
    key: 'integration_webhook',
    defaultAdapters: [WEBHOOK_ADAPTER_NAME],
    auditTypes: { sent: 'app_alert_sent', failed: 'app_alert_failed' },
    buildMessage: () => sampleMessage(),
  });

  const result2 = await svc2.dispatch({
    type: 'integration_webhook',
    payload: {},
    recipient: { webhook: { url: 'https://example.com/hook' } },
    correlation: { discordUserId: USER, guildId: GUILD },
    timestamp: new Date(),
  });

  check('all attempts failed → anySent=false', result2.anySent === false);
  check('retried both attempts', calls === 2);
  const failedRows = await ActivityLog.find({
    guildId: GUILD,
    activityType: 'app_alert_failed',
  }).lean();
  check('one failed audit row written', failedRows.length === 1);
  const failed1 = failedRows[0] ?? {};
  check('failed row attempts=2', failed1.metadata?.attempts === 2);
  check('failed row retried=true', failed1.metadata?.retried === true);
  check('failed row httpStatus=503', failed1.metadata?.httpStatus === 503);
  check('failed row reason=http-503', failed1.metadata?.reason === 'http-503');

  logger.info('— integration: 4xx fails immediately (no retry)');
  await clearAudit();

  let calls400 = 0;
  const badFetch = makeMockFetch(() => {
    calls400 += 1;
    return makeFakeResponse({ status: 400, body: '{"error":"invalid form"}' });
  });
  const svc3 = new NotificationService({
    log: logger,
    activityLogModel: ActivityLog,
    retryOptions: { maxAttempts: 3, baseDelayMs: 0, maxDelayMs: 0, jitterPct: 0 },
  });
  svc3.registerAdapter(createWebhookAdapter({ fetchImpl: badFetch }));
  svc3.registerType({
    key: 'integration_webhook',
    defaultAdapters: [WEBHOOK_ADAPTER_NAME],
    auditTypes: { sent: 'app_alert_sent', failed: 'app_alert_failed' },
    buildMessage: () => sampleMessage(),
  });

  await svc3.dispatch({
    type: 'integration_webhook',
    payload: {},
    recipient: { webhook: { url: 'https://example.com/hook' } },
    correlation: { discordUserId: USER, guildId: GUILD },
    timestamp: new Date(),
  });

  check('4xx did not retry (single fetch call)', calls400 === 1);
  const failed4 = await ActivityLog.find({
    guildId: GUILD,
    activityType: 'app_alert_failed',
  }).lean();
  check('one failed row for 4xx', failed4.length === 1);
  check('failed row httpStatus=400', failed4[0]?.metadata?.httpStatus === 400);
  check('failed row reason=http-400', failed4[0]?.metadata?.reason === 'http-400');

  logger.info('— integration: fan-out (dm + webhook) — each gets its own audit row');
  await clearAudit();

  const fetchFanout = makeMockFetch(() =>
    makeFakeResponse({
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: { id: 'm1' },
    }),
  );
  const svc4 = new NotificationService({
    log: logger,
    activityLogModel: ActivityLog,
    retryOptions: { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0, jitterPct: 0 },
  });
  // Minimal dm adapter for this test
  svc4.registerAdapter({
    name: 'dm',
    category: 'direct',
    canDeliver: (t) => !!t?.send,
    deliver: async (target /*, message */) => {
      await target.send({ embeds: [] });
      return { messageId: 'dm_1', channelId: 'dm_channel' };
    },
    describe: () => 'dm:test',
  });
  svc4.registerAdapter(createWebhookAdapter({ fetchImpl: fetchFanout }));
  svc4.registerType({
    key: 'integration_webhook',
    defaultAdapters: ['dm', WEBHOOK_ADAPTER_NAME],
    auditTypes: { sent: 'app_alert_sent', failed: 'app_alert_failed' },
    buildMessage: () => sampleMessage(),
  });

  const fakeUser = {
    send: async () => ({ id: 'dm_1', channelId: 'dm_channel' }),
  };
  await svc4.dispatch({
    type: 'integration_webhook',
    payload: {},
    recipient: {
      dm: fakeUser,
      webhook: { url: 'https://example.com/hook', format: 'generic' },
    },
    correlation: { discordUserId: USER, guildId: GUILD },
    timestamp: new Date(),
  });

  const fanoutRows = await ActivityLog.find({
    guildId: GUILD,
    activityType: 'app_alert_sent',
  }).lean();
  check('two sent rows written (dm + webhook)', fanoutRows.length === 2);
  const surfaces = new Set(fanoutRows.map((r) => r.metadata?.surface));
  check('both surfaces present', surfaces.has('dm') && surfaces.has('webhook'));
  const webhookRow = fanoutRows.find((r) => r.metadata?.surface === 'webhook');
  check('webhook fanout row format=generic', webhookRow?.metadata?.format === 'generic');
}

// ── Runner ──────────────────────────────────────────────────────────────────

async function main() {
  logger.info('Starting DAM-17 webhook adapter tests');

  // Pure tier — no IO.
  await testFormatters();
  await testAdapterUnit();

  // Integration tier — needs Mongo for ActivityLog writes.
  await connectDatabase();
  try {
    await testFrameworkIntegration();
  } finally {
    await ActivityLog.deleteMany({ guildId: GUILD });
    await disconnectDatabase();
    await mongoose.disconnect().catch(() => {});
  }

  logger.info(`Results: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((err) => {
  logger.error('test-webhook-adapter crashed', err);
  process.exitCode = 1;
});
