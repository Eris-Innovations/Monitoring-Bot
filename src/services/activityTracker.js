import { ActivityType } from 'discord.js';
import { config } from '../config/index.js';
import { logger } from '../utils/logger.js';
import { ActivityLog, UserMonitoring } from '../database/models/index.js';
import { AppSessionTracker } from './appSessionTracker.js';
import { isApplicationAllowed, loadFilterFromOptions } from './applicationFilter.js';

// Discord.js exposes the activity-type enum as numeric constants:
//   Playing(0), Streaming(1), Listening(2), Watching(3), Custom(4), Competing(5).
// We canonicalize to lowercase strings for storage/config; CUSTOM is included
// here for completeness but rejected by the default config (it's status text,
// not a true activity).
export const ACTIVITY_TYPE_NAMES = Object.freeze({
  [ActivityType.Playing]: 'playing',
  [ActivityType.Streaming]: 'streaming',
  [ActivityType.Listening]: 'listening',
  [ActivityType.Watching]: 'watching',
  [ActivityType.Custom]: 'custom',
  [ActivityType.Competing]: 'competing',
});

// Per-type config switch lookup. Matches keys in config.activity.
const TYPE_CONFIG_KEY = Object.freeze({
  playing: 'trackPlaying',
  streaming: 'trackStreaming',
  listening: 'trackListening',
  watching: 'trackWatching',
  competing: 'trackCompeting',
  custom: 'trackCustom',
});

/** Map Discord's numeric activity type to our canonical lowercase string. */
export function classifyActivityType(activityType) {
  return ACTIVITY_TYPE_NAMES[activityType] ?? null;
}

/** Bound a string to `max` chars; passthrough null/undefined. */
function truncate(value, max) {
  if (value === null || value === undefined) return null;
  const str = String(value);
  return str.length > max ? str.slice(0, max) : str;
}

/**
 * Stable identity key for an activity. Discord's `applicationId` is the most
 * reliable signal (Spotify, VS Code, League, etc. all have one), but a few
 * activities (custom, hand-rolled bots) don't. Fall back to `${type}:${name}`
 * which is stable enough for diffing within a single presence update.
 */
export function makeActivityKey(activity) {
  if (!activity) return null;
  if (activity.applicationId) return `app:${activity.applicationId}`;
  const typeName =
    classifyActivityType(activity.type) ??
    (typeof activity.type === 'string' ? activity.type : 'unknown');
  return `${typeName}:${activity.name ?? 'unknown'}`;
}

function activityStartedAt(activity) {
  const ts = activity?.timestamps?.start ?? activity?.createdTimestamp ?? null;
  if (ts === null || ts === undefined) return null;
  const d = ts instanceof Date ? ts : new Date(ts);
  return Number.isFinite(d.getTime()) ? d : null;
}

/**
 * Convert a raw discord.js Activity into the compact shape we persist in
 * `users_monitoring.currentActivities[]` and `activity_logs.metadata`.
 * Filters out CUSTOM by default — opt in via config.activity.trackCustom.
 */
export function summarizeActivity(activity, { maxStringLength = 256, seenAt } = {}) {
  if (!activity) return null;
  const typeName = classifyActivityType(activity.type);
  if (!typeName) return null;
  return {
    type: typeName,
    key: makeActivityKey(activity),
    name: truncate(activity.name, maxStringLength),
    applicationId: activity.applicationId ?? null,
    details: truncate(activity.details, maxStringLength),
    state: truncate(activity.state, maxStringLength),
    url: truncate(activity.url, maxStringLength),
    startedAt: activityStartedAt(activity),
    seenAt: seenAt ?? new Date(),
  };
}

/**
 * Pure diff: given old and new activity arrays, return:
 *   - `started`: activities present in new but not in old
 *   - `ended`:   activities present in old but not in new
 * Both lists are summaries (post-`summarizeActivity`). Identity is by
 * `makeActivityKey`. Mid-activity updates (same key, changed details) are
 * deliberately NOT surfaced — they'd thrash the DB; consumers can sample
 * via the `currentActivities` snapshot if they want live state.
 */
export function diffActivities(oldActivities, newActivities, { maxStringLength = 256 } = {}) {
  const seenAt = new Date();
  const oldList = Array.isArray(oldActivities) ? oldActivities : [];
  const newList = Array.isArray(newActivities) ? newActivities : [];

  const oldByKey = new Map();
  for (const a of oldList) {
    const s = summarizeActivity(a, { maxStringLength, seenAt });
    if (s) oldByKey.set(s.key, s);
  }
  const newByKey = new Map();
  for (const a of newList) {
    const s = summarizeActivity(a, { maxStringLength, seenAt });
    if (s) newByKey.set(s.key, s);
  }

  const started = [];
  for (const [key, s] of newByKey) {
    if (!oldByKey.has(key)) started.push(s);
  }
  const ended = [];
  for (const [key, s] of oldByKey) {
    if (!newByKey.has(key)) ended.push(s);
  }
  // currentActivities snapshot post-transition — useful for the
  // users_monitoring update.
  const current = Array.from(newByKey.values());
  return { started, ended, current };
}

function isTypeEnabled(typeName, options) {
  const configKey = TYPE_CONFIG_KEY[typeName];
  if (!configKey) return false;
  return options[configKey] === true;
}

function buildStartedLog({ discordUserId, guildId, summary, timestamp }) {
  return {
    discordUserId,
    guildId,
    activityType: 'activity_started',
    channelId: null,
    channelName: null,
    content: `${summary.type}: ${summary.name ?? '(unknown)'}`,
    metadata: {
      activityKind: summary.type,
      key: summary.key,
      name: summary.name,
      applicationId: summary.applicationId,
      details: summary.details,
      state: summary.state,
      url: summary.url,
      startedAt: summary.startedAt,
    },
    timestamp,
  };
}

function buildEndedLog({ discordUserId, guildId, summary, timestamp }) {
  const startedAt = summary.startedAt instanceof Date ? summary.startedAt : null;
  const durationMs = startedAt ? Math.max(0, timestamp.getTime() - startedAt.getTime()) : null;
  return {
    discordUserId,
    guildId,
    activityType: 'activity_ended',
    channelId: null,
    channelName: null,
    content: `${summary.type}: ${summary.name ?? '(unknown)'}`,
    metadata: {
      activityKind: summary.type,
      key: summary.key,
      name: summary.name,
      applicationId: summary.applicationId,
      details: summary.details,
      state: summary.state,
      url: summary.url,
      startedAt: summary.startedAt,
      endedAt: timestamp,
      durationMs,
    },
    timestamp,
  };
}

/**
 * Decides whether an activity diff is actionable AND applies the side-effects
 * (activity_logs + users_monitoring updates) for a single presence transition.
 *
 * Designed to be driven from `PresenceTracker.handle()` AFTER the status
 * branch — including for the activity-only-changed case where status is
 * unchanged. The tracker is a thin shell around the pure `diffActivities`
 * helper so it remains highly testable.
 */
export class ActivityTracker {
  constructor({
    userMonitoringModel = UserMonitoring,
    activityLogModel = ActivityLog,
    options = config.activity,
    appSessionTracker,
    appSessionOptions = config.appSessions,
    appFilterOptions = config.appFilter,
    log = logger,
  } = {}) {
    this.UserMonitoring = userMonitoringModel;
    this.ActivityLog = activityLogModel;
    this.options = options;
    this.logger = log;

    // DAM-13: pre-compiled application filter (mode + allowlist/blocklist
    // as Sets). Applied AFTER the per-type filter and BEFORE persistence,
    // so it narrows what gets written to activity_logs, users_monitoring,
    // AND (via the session tracker) app_sessions in one pass.
    this.appFilter = loadFilterFromOptions(appFilterOptions);

    // DAM-12: per-launch session lifecycle. Receives the SAME filtered
    // `started`/`ended` lists we use here, applies its own per-type filter
    // (`appSessions.trackTypes`), and persists to `app_sessions` +
    // `app_activity_records`. Optional — pass `appSessionTracker: null`
    // to disable purely at the wiring level (e.g. in tests).
    this.appSessions =
      appSessionTracker === null
        ? null
        : (appSessionTracker ?? new AppSessionTracker({ options: appSessionOptions, log }));
  }

  /**
   * Filter a list of activity summaries down to those whose `type` is enabled
   * in config. Returns a NEW list (does not mutate). Activities with unknown
   * types are silently dropped.
   */
  filterByConfig(summaries) {
    return summaries.filter((s) => s && isTypeEnabled(s.type, this.options));
  }

  /**
   * DAM-13: narrow a type-filtered list down to only apps that pass the
   * application filter (mode + allowlist/blocklist). Returns a new list.
   */
  filterByApplication(summaries) {
    return summaries.filter((s) => isApplicationAllowed(s, this.appFilter));
  }

  /**
   * Handle a presence transition (status may or may not have changed). Returns
   * `{ started, ended, current }` of activity summaries that were processed,
   * or `null` if tracking is disabled / nothing to do / pre-flight filter
   * rejected the user.
   */
  async handle({
    discordUserId,
    guildId,
    isBot,
    oldPresence,
    newPresence,
    timestamp = new Date(),
  }) {
    if (!this.options.enabled) return null;
    if (!discordUserId || !guildId) return null;
    if (isBot && !this.options.includeBots) return null;

    const diff = diffActivities(oldPresence?.activities, newPresence?.activities, {
      maxStringLength: this.options.maxStringLength,
    });

    // Two-stage filter: type filter (DAM-11) then application filter
    // (DAM-13). Both are applied to started, ended, AND current so the
    // three lists stay internally consistent — a blocked app never shows
    // up in currentActivities, never increments activityCounts, and never
    // produces an activity_log row.
    const startedFiltered = this.filterByApplication(this.filterByConfig(diff.started));
    const endedFiltered = this.filterByApplication(this.filterByConfig(diff.ended));
    const currentFiltered = this.filterByApplication(this.filterByConfig(diff.current)).slice(
      0,
      this.options.maxConcurrent,
    );

    if (startedFiltered.length === 0 && endedFiltered.length === 0) {
      // Even if start/end is empty, the current set might have changed in
      // membership (e.g. same key, but a type that was previously disabled
      // is now enabled). Re-snapshotting is safe but cheap — only write if
      // something actually changed semantically. Since both lists empty AND
      // diff produced no new keys, skip the DB write entirely.
      return { started: [], ended: [], current: currentFiltered };
    }

    const updateOps = this.buildMonitoringUpdate({
      started: startedFiltered,
      ended: endedFiltered,
      current: currentFiltered,
      timestamp,
    });

    const writes = [];
    for (const summary of startedFiltered) {
      writes.push(
        this.ActivityLog.create(buildStartedLog({ discordUserId, guildId, summary, timestamp })),
      );
    }
    for (const summary of endedFiltered) {
      writes.push(
        this.ActivityLog.create(buildEndedLog({ discordUserId, guildId, summary, timestamp })),
      );
    }
    if (updateOps) {
      writes.push(this.UserMonitoring.updateOne({ discordUserId, guildId }, updateOps));
    }

    // DAM-12: hand the same filtered diff to the session tracker. Its own
    // type-filter (defaults to 'playing' only) decides what becomes a
    // session. We bundle it into the same allSettled batch so a session
    // write failure can't poison the activity log writes.
    if (this.appSessions) {
      writes.push(
        this.appSessions.handleDiff({
          discordUserId,
          guildId,
          started: startedFiltered,
          ended: endedFiltered,
          timestamp,
        }),
      );
    }

    const results = await Promise.allSettled(writes);
    for (const r of results) {
      if (r.status === 'rejected') {
        this.logger.error('activity-tracker: persistence write failed', r.reason);
      }
    }

    if (startedFiltered.length > 0 || endedFiltered.length > 0) {
      const startedDesc = startedFiltered.map((s) => `+${s.type}:${s.name ?? '?'}`).join(', ');
      const endedDesc = endedFiltered.map((s) => `-${s.type}:${s.name ?? '?'}`).join(', ');
      const parts = [startedDesc, endedDesc].filter(Boolean).join(' | ');
      this.logger.info(
        `Activity: user=${discordUserId} guild=${guildId} ${parts || '(no change)'}`,
      );
    }

    return { started: startedFiltered, ended: endedFiltered, current: currentFiltered };
  }

  /**
   * Build the users_monitoring update document. Exposed for testing.
   * Returns null if nothing meaningful to update.
   */
  buildMonitoringUpdate({ started, ended, current, timestamp }) {
    const setOps = { currentActivities: current };
    const incOps = {};

    if (started.length > 0) {
      setOps.lastActivityStartedAt = timestamp;
      const newest = started[started.length - 1];
      setOps.lastActivityType = newest.type;
      setOps.lastActivityName = newest.name ?? null;
      for (const s of started) {
        const key = `activityCounts.${s.type}`;
        incOps[key] = (incOps[key] ?? 0) + 1;
      }
    }
    if (ended.length > 0) {
      setOps.lastActivityEndedAt = timestamp;
    }

    const update = { $set: setOps };
    if (Object.keys(incOps).length > 0) update.$inc = incOps;
    return update;
  }
}

let defaultInstance = null;
export function getActivityTracker() {
  if (!defaultInstance) defaultInstance = new ActivityTracker();
  return defaultInstance;
}
export function resetActivityTrackerSingleton() {
  defaultInstance = null;
}
