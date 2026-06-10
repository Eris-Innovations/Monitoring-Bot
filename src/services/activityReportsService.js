/**
 * DAM-24: Activity Reports service.
 *
 * Builds two report shapes from `activity_logs` + `users_monitoring`:
 *
 *   1. **Server report** — guild-wide breakdown for a time window.
 *      * total events
 *      * counts by activityType (sorted desc)
 *      * top N most-active users
 *      * sub-counters for the headline event classes
 *        (presence_update / idle_timeout / activity_started /
 *         alert_sent variants)
 *
 *   2. **User report** — single-user summary for a window.
 *      * status counts (online/idle/dnd/offline transitions)
 *      * idle timeouts in window
 *      * app launches in window with top apps
 *      * snooze + reminder counters from users_monitoring
 *      * total events
 *
 * Plus three serialisation modes:
 *
 *   - `toEmbedFields(report)` — array of `{ name, value, inline }`
 *     ready to slot into a `buildResponseEmbed({ fields })` call.
 *   - `exportAsJSON(report)` — pretty-printed JSON string.
 *   - `exportAsCSV(report)` — RFC-4180 escaped CSV. Both kinds of
 *     report flatten to a sensible CSV shape (server = type table +
 *     user-table; user = single-row summary).
 *
 * And the bridge to Discord:
 *   - `createReportAttachment(report, { format, name })` returns a
 *     discord.js `AttachmentBuilder` carrying an in-memory Buffer.
 *
 * No Discord coupling in the pure builders — only the attachment
 * helper imports `AttachmentBuilder`, and even that lives behind a
 * function call so server-side tests can avoid it.
 */

import { AttachmentBuilder } from 'discord.js';
import { ActivityLog, UserMonitoring } from '../database/models/index.js';
import { logger as defaultLogger } from '../utils/logger.js';

const HEADLINE_TYPES = Object.freeze([
  'presence_update',
  'idle_timeout',
  'activity_started',
  'activity_ended',
  'app_alert_sent',
  'app_alert_failed',
  'presence_alert_sent',
  'presence_alert_failed',
  'dm_reminder_sent',
  'dm_reminder_failed',
]);

export class ActivityReportsService {
  constructor({
    activityLogModel = ActivityLog,
    userMonitoringModel = UserMonitoring,
    log = defaultLogger,
  } = {}) {
    this.ActivityLog = activityLogModel;
    this.UserMonitoring = userMonitoringModel;
    this.logger = log;
  }

  /**
   * Aggregate report for a guild over `[since, until]`. Either
   * bound may be omitted; common usage is `{ since: <now - 24h> }`.
   *
   * `topUsers` defaults to 5 — Discord embed fields cap around
   * ~1024 chars, and 5 mentions + counts fits comfortably even at
   * triple-digit event counts per user.
   */
  async buildServerReport({ guildId, since = null, until = null, topUsers = 5 } = {}) {
    if (!guildId) throw new Error('activityReportsService.buildServerReport: guildId is required');
    const match = { guildId };
    const sinceDate = since instanceof Date ? since : since ? new Date(since) : null;
    const untilDate = until instanceof Date ? until : until ? new Date(until) : null;
    if (sinceDate || untilDate) {
      match.timestamp = {};
      if (sinceDate) match.timestamp.$gte = sinceDate;
      if (untilDate) match.timestamp.$lte = untilDate;
    }

    // Three parallel aggregations:
    //   - countsByType: { _id, n }
    //   - topUsers: { _id (discordUserId), n }
    //   - total: scalar
    const [countsByType, topUserRows, total] = await Promise.all([
      this.ActivityLog.aggregate([
        { $match: match },
        { $group: { _id: '$activityType', n: { $sum: 1 } } },
        { $sort: { n: -1 } },
      ]),
      this.ActivityLog.aggregate([
        { $match: match },
        { $group: { _id: '$discordUserId', n: { $sum: 1 } } },
        { $sort: { n: -1 } },
        { $limit: Math.max(1, Math.min(20, topUsers)) },
      ]),
      this.ActivityLog.countDocuments(match),
    ]);

    // Build a quick lookup so the headline counts read clean.
    const byTypeMap = Object.fromEntries(countsByType.map((c) => [c._id, c.n]));

    return {
      kind: 'server',
      generatedAt: new Date(),
      window: {
        since: sinceDate ? sinceDate.toISOString() : null,
        until: untilDate ? untilDate.toISOString() : null,
      },
      guildId,
      total,
      countsByType,
      topUsers: topUserRows.map((r) => ({ discordUserId: r._id, count: r.n })),
      headlines: HEADLINE_TYPES.reduce((acc, t) => {
        acc[t] = byTypeMap[t] ?? 0;
        return acc;
      }, {}),
    };
  }

  /**
   * Per-user summary report. Pulls activity_logs counts in the window
   * AND lifetime counters from `users_monitoring` (the lifetime
   * counters give context that the windowed logs alone don't —
   * e.g. "snooze count this window: 0; total ever: 12").
   */
  async buildUserReport({ discordUserId, guildId, since = null, until = null, topApps = 5 } = {}) {
    if (!discordUserId || !guildId) {
      throw new Error('activityReportsService.buildUserReport: discordUserId + guildId required');
    }
    const match = { discordUserId, guildId };
    const sinceDate = since instanceof Date ? since : since ? new Date(since) : null;
    const untilDate = until instanceof Date ? until : until ? new Date(until) : null;
    if (sinceDate || untilDate) {
      match.timestamp = {};
      if (sinceDate) match.timestamp.$gte = sinceDate;
      if (untilDate) match.timestamp.$lte = untilDate;
    }

    const presenceMatch = { ...match, activityType: 'presence_update' };
    const appLaunchMatch = { ...match, activityType: 'activity_started' };

    const [
      total,
      byType,
      statusCounts,
      topAppRows,
      userDoc,
    ] = await Promise.all([
      this.ActivityLog.countDocuments(match),
      this.ActivityLog.aggregate([
        { $match: match },
        { $group: { _id: '$activityType', n: { $sum: 1 } } },
        { $sort: { n: -1 } },
      ]),
      // Group presence_update rows by currentStatus.
      this.ActivityLog.aggregate([
        { $match: presenceMatch },
        { $group: { _id: '$metadata.currentStatus', n: { $sum: 1 } } },
      ]),
      this.ActivityLog.aggregate([
        { $match: appLaunchMatch },
        {
          $group: {
            _id: {
              key: '$metadata.applicationKey',
              name: '$metadata.applicationName',
            },
            n: { $sum: 1 },
          },
        },
        { $sort: { n: -1 } },
        { $limit: Math.max(1, Math.min(20, topApps)) },
      ]),
      this.UserMonitoring.findOne({ discordUserId, guildId })
        .select({
          totalTransitions: 1,
          idleTimeoutCount: 1,
          snoozeCount: 1,
          statusCounts: 1,
          activityCounts: 1,
          lastSeenAt: 1,
          lastOnlineAt: 1,
          currentStatus: 1,
          monitoringEnabled: 1,
          monitoringLevel: 1,
        })
        .lean(),
    ]);

    // Map status counts to a stable shape. Mongo's $group keys are
    // dynamic; we re-key into a known structure with zeroed defaults.
    const statusMap = { online: 0, idle: 0, dnd: 0, offline: 0 };
    for (const row of statusCounts) {
      if (row._id && row._id in statusMap) statusMap[row._id] = row.n;
    }

    return {
      kind: 'user',
      generatedAt: new Date(),
      window: {
        since: sinceDate ? sinceDate.toISOString() : null,
        until: untilDate ? untilDate.toISOString() : null,
      },
      guildId,
      discordUserId,
      monitoringEnabled: userDoc?.monitoringEnabled ?? null,
      monitoringLevel: userDoc?.monitoringLevel ?? null,
      currentStatus: userDoc?.currentStatus ?? null,
      lastSeenAt: userDoc?.lastSeenAt ?? null,
      lastOnlineAt: userDoc?.lastOnlineAt ?? null,
      total,
      countsByType: byType,
      statusCountsInWindow: statusMap,
      topApps: topAppRows.map((r) => ({
        applicationKey: r._id?.key ?? null,
        applicationName: r._id?.name ?? null,
        count: r.n,
      })),
      // Lifetime counters from users_monitoring — give context the
      // window alone doesn't.
      lifetime: {
        totalTransitions: userDoc?.totalTransitions ?? 0,
        idleTimeoutCount: userDoc?.idleTimeoutCount ?? 0,
        snoozeCount: userDoc?.snoozeCount ?? 0,
        statusCounts: userDoc?.statusCounts ?? null,
        activityCounts: userDoc?.activityCounts ?? null,
      },
    };
  }

  // ── Serialisation ──────────────────────────────────────────────────────

  /**
   * Convert a report into an array of embed fields. Used by the
   * `/monitor report` command to render reports inline (when format
   * is 'embed'). Keeps the visual treatment consistent with the
   * other admin commands.
   */
  toEmbedFields(report) {
    if (report.kind === 'server') return toServerEmbedFields(report);
    if (report.kind === 'user') return toUserEmbedFields(report);
    return [];
  }

  exportAsJSON(report) {
    return JSON.stringify(report, null, 2);
  }

  /**
   * CSV export. RFC-4180 escaped: fields containing comma, quote,
   * CR, or LF are wrapped in double quotes; embedded quotes are
   * doubled.
   *
   * Server report shape:
   *   meta header (kind, window, guildId, total)
   *   blank line
   *   "Counts by type" table
   *   blank line
   *   "Top users" table
   *
   * User report shape:
   *   meta header + lifetime stats
   *   blank line
   *   "Counts by type" table
   *   blank line
   *   "Status counts in window"
   *   blank line
   *   "Top apps"
   */
  exportAsCSV(report) {
    if (report.kind === 'server') return serverCSV(report);
    if (report.kind === 'user') return userCSV(report);
    return '';
  }

  /**
   * Wrap a serialised report in a discord.js AttachmentBuilder
   * carrying an in-memory Buffer. Channel post code attaches it via
   * `interaction.reply({ files: [att] })` / `channel.send({ files })`.
   *
   * `name` defaults to `report-<kind>-<timestamp>.<ext>`. Override
   * for scheduled reports that want a stable filename.
   */
  createReportAttachment(report, { format = 'csv', name = null } = {}) {
    const body = format === 'json' ? this.exportAsJSON(report) : this.exportAsCSV(report);
    const ext = format === 'json' ? 'json' : 'csv';
    const buf = Buffer.from(body, 'utf-8');
    const filename =
      name ??
      `report-${report.kind}-${new Date(report.generatedAt ?? Date.now())
        .toISOString()
        .replace(/[:.]/g, '-')}.${ext}`;
    return new AttachmentBuilder(buf, { name: filename });
  }
}

// ── Pure helpers ────────────────────────────────────────────────────────────

function toServerEmbedFields(report) {
  return [
    {
      name: 'By type',
      value: report.countsByType.length
        ? report.countsByType
            .slice(0, 12)
            .map((c) => `\`${c._id}\` — ${c.n}`)
            .join('\n')
        : '—',
    },
    {
      name: 'Top users',
      value: report.topUsers.length
        ? report.topUsers.map((u) => `<@${u.discordUserId}> — ${u.count}`).join('\n')
        : '—',
    },
    {
      name: 'Highlights',
      value:
        `Presence transitions: ${report.headlines.presence_update}\n` +
        `Idle timeouts: ${report.headlines.idle_timeout}\n` +
        `App launches: ${report.headlines.activity_started}\n` +
        `Alerts sent: ${report.headlines.app_alert_sent + report.headlines.presence_alert_sent}\n` +
        `Reminders sent: ${report.headlines.dm_reminder_sent}`,
    },
  ];
}

function toUserEmbedFields(report) {
  const s = report.statusCountsInWindow;
  return [
    {
      name: 'Status transitions (in window)',
      value:
        `Online: ${s.online}\nIdle: ${s.idle}\nDND: ${s.dnd}\nOffline: ${s.offline}\n` +
        `Total: ${s.online + s.idle + s.dnd + s.offline}`,
      inline: true,
    },
    {
      name: 'Headline counts',
      value: report.countsByType.length
        ? report.countsByType
            .slice(0, 8)
            .map((c) => `\`${c._id}\` — ${c.n}`)
            .join('\n')
        : '—',
      inline: true,
    },
    {
      name: 'Top apps',
      value: report.topApps.length
        ? report.topApps
            .map(
              (a) =>
                `${a.applicationName ?? a.applicationKey ?? '_unknown_'} — ${a.count}`,
            )
            .join('\n')
        : '—',
    },
    {
      name: 'Lifetime',
      value:
        `Transitions: ${report.lifetime.totalTransitions}\n` +
        `Idle timeouts: ${report.lifetime.idleTimeoutCount}\n` +
        `Snoozes: ${report.lifetime.snoozeCount}`,
    },
  ];
}

/**
 * CSV cell escape. Pure helper exposed for tests.
 * RFC 4180:
 *   - Fields containing comma / quote / CR / LF must be quoted.
 *   - Embedded quotes are doubled.
 *   - Other characters pass through.
 */
export function csvEscape(value) {
  if (value === null || value === undefined) return '';
  const s = String(value);
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function csvRow(cells) {
  return cells.map(csvEscape).join(',');
}

function serverCSV(report) {
  const lines = [];
  lines.push(csvRow(['kind', report.kind]));
  lines.push(csvRow(['guildId', report.guildId]));
  lines.push(csvRow(['generatedAt', report.generatedAt?.toISOString?.() ?? '']));
  lines.push(csvRow(['since', report.window?.since ?? '']));
  lines.push(csvRow(['until', report.window?.until ?? '']));
  lines.push(csvRow(['total', report.total]));
  lines.push('');
  lines.push(csvRow(['activityType', 'count']));
  for (const c of report.countsByType) {
    lines.push(csvRow([c._id, c.n]));
  }
  lines.push('');
  lines.push(csvRow(['discordUserId', 'count']));
  for (const u of report.topUsers) {
    lines.push(csvRow([u.discordUserId, u.count]));
  }
  return lines.join('\n');
}

function userCSV(report) {
  const s = report.statusCountsInWindow;
  const lines = [];
  lines.push(csvRow(['kind', report.kind]));
  lines.push(csvRow(['guildId', report.guildId]));
  lines.push(csvRow(['discordUserId', report.discordUserId]));
  lines.push(csvRow(['generatedAt', report.generatedAt?.toISOString?.() ?? '']));
  lines.push(csvRow(['since', report.window?.since ?? '']));
  lines.push(csvRow(['until', report.window?.until ?? '']));
  lines.push(csvRow(['monitoringEnabled', report.monitoringEnabled]));
  lines.push(csvRow(['monitoringLevel', report.monitoringLevel ?? '']));
  lines.push(csvRow(['currentStatus', report.currentStatus ?? '']));
  lines.push(csvRow(['total', report.total]));
  lines.push('');
  lines.push(csvRow(['statusInWindow', 'count']));
  lines.push(csvRow(['online', s.online]));
  lines.push(csvRow(['idle', s.idle]));
  lines.push(csvRow(['dnd', s.dnd]));
  lines.push(csvRow(['offline', s.offline]));
  lines.push('');
  lines.push(csvRow(['activityType', 'count']));
  for (const c of report.countsByType) {
    lines.push(csvRow([c._id, c.n]));
  }
  lines.push('');
  lines.push(csvRow(['applicationKey', 'applicationName', 'count']));
  for (const a of report.topApps) {
    lines.push(csvRow([a.applicationKey ?? '', a.applicationName ?? '', a.count]));
  }
  lines.push('');
  lines.push(csvRow(['lifetimeStat', 'value']));
  lines.push(csvRow(['totalTransitions', report.lifetime.totalTransitions]));
  lines.push(csvRow(['idleTimeoutCount', report.lifetime.idleTimeoutCount]));
  lines.push(csvRow(['snoozeCount', report.lifetime.snoozeCount]));
  return lines.join('\n');
}

// ── singleton ───────────────────────────────────────────────────────────────

let singleton = null;
export function getActivityReportsService() {
  if (!singleton) singleton = new ActivityReportsService();
  return singleton;
}
export function resetActivityReportsServiceSingleton() {
  singleton = null;
}
