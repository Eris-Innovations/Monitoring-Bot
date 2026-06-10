/**
 * DAM-24: Report Scheduler.
 *
 * Periodically generates server reports and posts them into a Discord
 * channel with the report as an attached CSV/JSON file. Schedules are
 * environment-driven for v1 (no admin command surface for managing
 * them — those can layer on later via `/monitor schedule …`).
 *
 * Configuration shape (env REPORT_SCHEDULES_JSON):
 *
 *   [
 *     { "name": "daily-server",
 *       "scope": "server",
 *       "guildId": "123",
 *       "channelId": "456",
 *       "intervalMs": 86400000,
 *       "windowMs": 86400000,
 *       "format": "csv",
 *       "enabled": true }
 *   ]
 *
 * Each schedule fires every `intervalMs` and builds a report over the
 * preceding `windowMs` (defaults to `intervalMs`). Format may be
 * 'csv', 'json', or 'embed'. 'embed' posts only the inline embed
 * (no attachment); 'csv'/'json' post an embed summary + attached file.
 *
 * Lifecycle:
 *   - `start(client)` reads `config.reports.schedules`, kicks off
 *     `setInterval()` for each enabled schedule, and stores them on
 *     `this._timers`. `client` (a discord.js Client) is captured so
 *     channel fetches work.
 *   - `stop()` clears all timers; idempotent.
 *   - `runNow(name, { client })` runs a single named schedule
 *     immediately — used by tests + future admin commands.
 *
 * Failure handling: a schedule that throws during channel post is
 * logged but never crashes the scheduler. Subsequent runs are
 * unaffected.
 *
 * Why interval-based (not cron-string)? Two reasons:
 *   1. Reports are operational, not calendar-pinned. "Once every 24h"
 *      is the dominant use case; running at exactly midnight UTC is
 *      a marginal nicety not worth a cron dep.
 *   2. We avoid pulling in a parser (`node-cron`, `cron-parser`) for
 *      a feature that mostly needs setInterval-tier scheduling.
 */

import { getActivityReportsService } from './activityReportsService.js';
import { config } from '../config/index.js';
import { logger as defaultLogger } from '../utils/logger.js';
import { buildResponseEmbed } from '../utils/commandHelpers.js';

const VALID_FORMATS = new Set(['csv', 'json', 'embed']);
const MIN_INTERVAL_MS = 60_000; // 1 minute — anything below is almost certainly a typo

export class ReportScheduler {
  constructor({
    reportsService = getActivityReportsService(),
    log = defaultLogger,
    now = () => Date.now(),
  } = {}) {
    this.reports = reportsService;
    this.logger = log;
    this.now = now;
    this._timers = new Map(); // name → NodeJS.Timeout
    this._schedules = new Map(); // name → normalised schedule
    this._client = null;
    this._stats = { runs: 0, errors: 0, lastError: null };
  }

  /**
   * Boot the scheduler. Accepts the discord.js client (needed to
   * fetch channels) and an optional `schedules` override (used by
   * tests to skip env parsing). Each schedule that fails validation
   * is skipped with a log line — start() never throws on malformed
   * schedules so a typo in one entry doesn't take the bot down.
   *
   * Idempotent: calling start() twice is a no-op (the timers are
   * already running). Use `restart(client)` if you need to reload.
   */
  start(client, schedules = null) {
    if (this._timers.size > 0) {
      this.logger.warn('ReportScheduler.start: already running; ignoring.');
      return { started: 0 };
    }
    this._client = client;
    const raw = schedules ?? this._readSchedulesFromConfig();
    let started = 0;
    for (const entry of raw) {
      const normalised = normaliseSchedule(entry, this.logger);
      if (!normalised) continue;
      if (!normalised.enabled) {
        this.logger.info(`ReportScheduler: schedule '${normalised.name}' is disabled, skipping.`);
        this._schedules.set(normalised.name, normalised);
        continue;
      }
      this._schedules.set(normalised.name, normalised);
      const timer = setInterval(() => {
        this._tick(normalised).catch((err) => {
          // _tick already logs — defensive double-catch on the
          // setInterval callback so an unhandled rejection here
          // doesn't kill the process.
          this.logger.error(`ReportScheduler: unexpected error in tick`, err);
        });
      }, normalised.intervalMs);
      // Don't keep the event loop alive solely for the scheduler —
      // when the process is otherwise quiescent (e.g. all Discord
      // sockets closed), node should exit. The scheduler is a
      // background utility, not a reason to stay running.
      timer.unref?.();
      this._timers.set(normalised.name, timer);
      started++;
      this.logger.info(
        `ReportScheduler: started '${normalised.name}' (every ${normalised.intervalMs}ms)`,
      );
    }
    return { started };
  }

  stop() {
    for (const [, t] of this._timers) clearInterval(t);
    this._timers.clear();
  }

  /**
   * Reload schedules — convenience for an admin command (future)
   * that mutates the config and wants a hot-reload without bouncing
   * the bot.
   */
  restart(client, schedules = null) {
    this.stop();
    this._schedules.clear();
    return this.start(client, schedules);
  }

  /**
   * Fire a single named schedule now. Used by tests and admin
   * commands. Returns the post result (or null if the schedule
   * doesn't exist / is disabled).
   */
  async runNow(name, { client = this._client } = {}) {
    const schedule = this._schedules.get(name);
    if (!schedule) {
      this.logger.warn(`ReportScheduler.runNow: unknown schedule '${name}'`);
      return null;
    }
    return this._tick(schedule, { client, force: true });
  }

  stats() {
    return { ...this._stats, active: this._timers.size, configured: this._schedules.size };
  }

  // ── Internals ────────────────────────────────────────────────────────

  /**
   * Single firing of a schedule. Builds the report, posts to the
   * channel, and updates stats. All errors are caught + logged.
   *
   * The `force` flag is informational only — semantics are the same
   * whether the call came from setInterval or runNow.
   */
  async _tick(schedule, { client = this._client, force = false } = {}) {
    this._stats.runs += 1;
    try {
      const until = new Date(this.now());
      const since = new Date(until.getTime() - schedule.windowMs);

      let report;
      if (schedule.scope === 'server') {
        report = await this.reports.buildServerReport({
          guildId: schedule.guildId,
          since,
          until,
        });
      } else if (schedule.scope === 'user') {
        report = await this.reports.buildUserReport({
          guildId: schedule.guildId,
          discordUserId: schedule.discordUserId,
          since,
          until,
        });
      } else {
        // normaliseSchedule rejects this, but guard anyway.
        throw new Error(`unsupported scope '${schedule.scope}'`);
      }

      const embed = buildResponseEmbed({
        level: 'info',
        title: schedule.scope === 'user' ? 'Scheduled user report' : 'Scheduled server report',
        description:
          `Schedule: \`${schedule.name}\`\n` +
          `Window: <t:${Math.floor(since.getTime() / 1000)}:f> → <t:${Math.floor(until.getTime() / 1000)}:f>\n` +
          `Total events: **${report.total}**`,
        fields: this.reports.toEmbedFields(report).slice(0, 4),
        footer: force ? 'on-demand run' : 'scheduled run',
      });

      const payload = { embeds: [embed] };
      if (schedule.format !== 'embed') {
        const att = this.reports.createReportAttachment(report, {
          format: schedule.format,
          name: `${schedule.name}-${until.toISOString().replace(/[:.]/g, '-')}.${schedule.format}`,
        });
        payload.files = [att];
      }

      if (!client) {
        this.logger.warn(
          `ReportScheduler: schedule '${schedule.name}' fired without a client; ` +
            'skipping channel post.',
        );
        return { report, posted: false };
      }
      const channel = await this._resolveChannel(client, schedule.channelId);
      if (!channel) {
        this.logger.warn(
          `ReportScheduler: schedule '${schedule.name}' could not resolve channel ` +
            `${schedule.channelId}; skipping post.`,
        );
        return { report, posted: false };
      }
      const msg = await channel.send(payload);
      this.logger.info(
        `ReportScheduler: '${schedule.name}' posted report (events=${report.total}, msgId=${msg?.id ?? 'n/a'})`,
      );
      return { report, posted: true, messageId: msg?.id ?? null };
    } catch (err) {
      this._stats.errors += 1;
      this._stats.lastError = err?.message ?? String(err);
      this.logger.error(`ReportScheduler: schedule '${schedule.name}' failed`, err);
      return { posted: false, error: err };
    }
  }

  async _resolveChannel(client, channelId) {
    if (!channelId) return null;
    try {
      // Cache hit avoids the API round-trip; miss falls through to
      // a fetch (which handles deleted-but-not-evicted gracefully).
      return (
        client.channels.cache.get(channelId) ?? (await client.channels.fetch(channelId))
      );
    } catch (err) {
      this.logger.warn(
        `ReportScheduler: channel fetch failed for ${channelId} (${err?.code ?? '?'}): ${err?.message}`,
      );
      return null;
    }
  }

  _readSchedulesFromConfig() {
    // Tests bypass this by calling `start(client, schedules)` with
    // their own list, so we don't need a lazy load here. The config
    // module is imported at module-load time alongside the rest of
    // the bot.
    return config?.reports?.schedules ?? [];
  }
}

/**
 * Validate + normalise a single schedule entry. Returns null on
 * invalid input (and logs the reason). Pure — exported for tests.
 */
export function normaliseSchedule(entry, log = defaultLogger) {
  if (!entry || typeof entry !== 'object') {
    log.warn('ReportScheduler: skipping non-object schedule entry');
    return null;
  }
  const { name, scope, guildId, channelId, intervalMs, windowMs, format, discordUserId } = entry;
  if (!name || typeof name !== 'string') {
    log.warn('ReportScheduler: schedule missing `name`; skipping');
    return null;
  }
  if (!guildId || typeof guildId !== 'string') {
    log.warn(`ReportScheduler: schedule '${name}' missing guildId; skipping`);
    return null;
  }
  if (!channelId || typeof channelId !== 'string') {
    log.warn(`ReportScheduler: schedule '${name}' missing channelId; skipping`);
    return null;
  }
  const scopeNormalised = (scope ?? 'server').toLowerCase();
  if (scopeNormalised !== 'server' && scopeNormalised !== 'user') {
    log.warn(`ReportScheduler: schedule '${name}' has unsupported scope '${scope}'; skipping`);
    return null;
  }
  if (scopeNormalised === 'user' && !discordUserId) {
    log.warn(`ReportScheduler: schedule '${name}' (user scope) requires discordUserId; skipping`);
    return null;
  }
  const intervalMsNum = Number(intervalMs);
  if (!Number.isFinite(intervalMsNum) || intervalMsNum < MIN_INTERVAL_MS) {
    log.warn(
      `ReportScheduler: schedule '${name}' has invalid intervalMs ${intervalMs} ` +
        `(min ${MIN_INTERVAL_MS}); skipping`,
    );
    return null;
  }
  const windowMsNum = Number(windowMs) || intervalMsNum;
  const formatNormalised = (format ?? 'csv').toLowerCase();
  if (!VALID_FORMATS.has(formatNormalised)) {
    log.warn(
      `ReportScheduler: schedule '${name}' has unsupported format '${format}'; ` +
        `using 'csv'`,
    );
  }
  return {
    name,
    scope: scopeNormalised,
    guildId,
    channelId,
    discordUserId: discordUserId ?? null,
    intervalMs: intervalMsNum,
    windowMs: windowMsNum,
    format: VALID_FORMATS.has(formatNormalised) ? formatNormalised : 'csv',
    enabled: entry.enabled !== false, // default true
  };
}

// ── singleton ───────────────────────────────────────────────────────────────

let singleton = null;
export function getReportScheduler() {
  if (!singleton) singleton = new ReportScheduler();
  return singleton;
}
export function resetReportSchedulerSingleton() {
  if (singleton) singleton.stop();
  singleton = null;
}
