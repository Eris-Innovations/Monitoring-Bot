import 'dotenv/config';

const REQUIRED_VARS = ['DISCORD_TOKEN', 'DISCORD_CLIENT_ID', 'MONGODB_URI', 'MONGODB_DB_NAME'];

function parseBool(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback;
  return ['1', 'true', 'yes', 'y', 'on'].includes(String(value).toLowerCase());
}

function parseInt10(value, fallback) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
}

const VALID_ACTIVITY_TYPES = new Set([
  'playing',
  'streaming',
  'listening',
  'watching',
  'competing',
]);

function parseTypeList(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const types = String(value)
    .toLowerCase()
    .split(',')
    .map((t) => t.trim())
    .filter((t) => VALID_ACTIVITY_TYPES.has(t));
  return types.length > 0 ? types : fallback;
}

/**
 * DAM-13: parses a comma-separated list of arbitrary strings (no enum
 * constraint). Used for application allowlist/blocklist where entries
 * can be applicationIds, names, or keys. Trims, drops empties, dedupes.
 * Returns an empty array for missing/blank input — the caller treats
 * empty list semantics based on `mode`.
 */
function parseStringList(value) {
  if (value === undefined || value === null || value === '') return [];
  const seen = new Set();
  const out = [];
  for (const raw of String(value).split(',')) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

/**
 * DAM-15: parse a jitter fraction. Coerces to a finite number in
 * [0, 1] — values outside the range are clamped, non-numbers fall
 * back to `fallback`. Jitter > 1 is meaningless (would produce
 * negative delays after the math) so the clamp is a hard correctness
 * gate, not a UX nicety.
 */
function clampJitterPct(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  if (n < 0) return 0;
  if (n > 1) return 1;
  return n;
}

const VALID_APP_FILTER_MODES = new Set(['all', 'game-only', 'allowlist', 'blocklist']);

/**
 * DAM-16: parse a comma-separated list of Discord status values, dropping
 * unrecognized entries. Used by presenceAlerts.notify* and presenceAlerts
 * mutedTransitions parsing. Returns an array of validated lowercased
 * statuses, or `fallback` when input is empty / all-invalid.
 */
/**
 * DAM-17: validate a webhook payload-format env var. Unknown values
 * fall back to `fallback` so a typo in env doesn't silently route
 * to the wrong shape — the fallback is always 'discord' in callers.
 */
const VALID_WEBHOOK_FORMATS = new Set(['discord', 'slack', 'generic']);
function parseWebhookFormat(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const v = String(value).trim().toLowerCase();
  return VALID_WEBHOOK_FORMATS.has(v) ? v : fallback;
}

const VALID_STATUSES = new Set(['online', 'idle', 'dnd', 'offline']);
function parseStatusList(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const statuses = String(value)
    .toLowerCase()
    .split(',')
    .map((s) => s.trim())
    .filter((s) => VALID_STATUSES.has(s));
  return statuses.length > 0 ? statuses : fallback;
}

function parseAppFilterMode(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const normalized = String(value).toLowerCase().trim();
  return VALID_APP_FILTER_MODES.has(normalized) ? normalized : fallback;
}

/**
 * DAM-24: parse REPORT_SCHEDULES_JSON. Returns an array on success,
 * empty array on missing/invalid input. We DO NOT throw — a malformed
 * env value should not block bot startup; the scheduler logs the
 * problem at boot. Schedules themselves are further validated by
 * `reportScheduler.normaliseSchedule()` so this layer only verifies
 * the outer shape (must be a JSON array).
 */
function parseSchedules(value) {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    if (!Array.isArray(parsed)) {
      // Log via stderr — `logger` isn't loaded yet at config-init time.
      // eslint-disable-next-line no-console
      console.warn(
        '[config] REPORT_SCHEDULES_JSON must be a JSON array; ignoring (got ' + typeof parsed + ')',
      );
      return [];
    }
    return parsed;
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(`[config] REPORT_SCHEDULES_JSON parse failed: ${err?.message}; ignoring.`);
    return [];
  }
}

function loadConfig() {
  const missing = REQUIRED_VARS.filter((key) => !process.env[key]);
  if (missing.length > 0) {
    throw new Error(
      `Missing required environment variables: ${missing.join(', ')}. ` +
        `Copy .env.example to .env and fill in the values.`,
    );
  }

  return Object.freeze({
    discord: {
      token: process.env.DISCORD_TOKEN,
      clientId: process.env.DISCORD_CLIENT_ID,
      guildId: process.env.DISCORD_GUILD_ID || null,
      autoDeployCommands: parseBool(process.env.AUTO_DEPLOY_COMMANDS, false),
      presence: {
        status: process.env.BOT_PRESENCE_STATUS || 'online',
        activity: process.env.BOT_PRESENCE_ACTIVITY || 'monitoring activity',
        activityType: process.env.BOT_PRESENCE_ACTIVITY_TYPE || 'Watching',
      },
    },
    mongo: {
      uri: process.env.MONGODB_URI,
      dbName: process.env.MONGODB_DB_NAME,
    },
    startup: {
      loginMaxAttempts: parseInt10(process.env.LOGIN_MAX_ATTEMPTS, 5),
      loginInitialDelayMs: parseInt10(process.env.LOGIN_INITIAL_DELAY_MS, 2000),
      loginMaxDelayMs: parseInt10(process.env.LOGIN_MAX_DELAY_MS, 30_000),
    },
    presence: {
      enabled: parseBool(process.env.PRESENCE_TRACKING_ENABLED, true),
      trackAllUsers: parseBool(process.env.PRESENCE_TRACK_ALL_USERS, false),
      includeBots: parseBool(process.env.PRESENCE_INCLUDE_BOTS, false),
      monitoredCacheTtlMs: parseInt10(process.env.PRESENCE_MONITORED_CACHE_TTL_MS, 60_000),
    },
    reminders: {
      enabled: parseBool(process.env.REMINDERS_ENABLED, true),
      // When false, DMs are skipped but failure/skipped rows still go into activity_logs
      // (for audit). Useful in CI/staging where you want to exercise the flow without
      // actually pinging users.
      dryRun: parseBool(process.env.REMINDERS_DRY_RUN, false),
      // DAM-9: how often to repeat the DM while the user remains idle. 0 disables
      // repeats — only the initial reminder fires (i.e. DAM-8 behaviour).
      repeatIntervalMs: Math.max(
        0,
        parseInt10(process.env.REMINDER_REPEAT_INTERVAL_MS, 5 * 60 * 1000),
      ),
      // DAM-9: maximum DM reminders per idle session. Clamped to >=1 so the initial
      // DM always has a chance to fire. The session counter resets when the user
      // transitions out of idle.
      maxPerSession: Math.max(1, parseInt10(process.env.REMINDER_MAX_PER_SESSION, 3)),
    },
    notifications: {
      // DAM-15: shared retry policy for the notification framework
      // (src/notifications). Applies to every delivery attempt routed
      // through `notificationService.dispatch()` — currently DAM-14
      // app launch alerts, future: any new notification type added to
      // the registry. The reminder DM path (DAM-8/9/10) also opts into
      // this policy via the `deliverWithRetry` helper.
      //
      // Retry is taken ONLY for classifyError() results with
      // category='transient' (429, 5xx, network errors). Permanent
      // errors (50007 DM blocked, 10003 unknown channel, etc.) fail
      // on the first attempt — no point hammering Discord.
      retry: {
        // 1 = no retries, just classify + fail. Cap is intentionally
        // small: when Discord is genuinely down, more retries don't
        // help and just delay error surfacing.
        maxAttempts: Math.max(1, parseInt10(process.env.NOTIFICATION_RETRY_MAX_ATTEMPTS, 3)),
        // Initial sleep before retry #2. Doubles per attempt.
        baseDelayMs: Math.max(0, parseInt10(process.env.NOTIFICATION_RETRY_BASE_DELAY_MS, 500)),
        // Ceiling on the exponential backoff. Effectively the longest
        // pause before any retry (even for a 30s Retry-After hint,
        // which we honor but clamp here).
        maxDelayMs: Math.max(0, parseInt10(process.env.NOTIFICATION_RETRY_MAX_DELAY_MS, 10_000)),
        // Symmetric jitter as a fraction of the computed delay. 0.2 =
        // ±20%. Spreads retries when many clients hit the same 429.
        jitterPct: clampJitterPct(process.env.NOTIFICATION_RETRY_JITTER_PCT, 0.2),
      },
      // DAM-17: defaults for the webhook adapter. Per-call targets can
      // override `timeoutMs` / `format` individually, but these are
      // the values picked up when a notification routes to 'webhook'
      // without specifying them.
      webhook: {
        // Hard cap on a single webhook POST. AbortController-driven —
        // a hung receiver doesn't pin the dispatch worker forever.
        // Minimum clamped to 100ms to avoid pathological configs.
        timeoutMs: Math.max(100, parseInt10(process.env.WEBHOOK_TIMEOUT_MS, 10_000)),
        // Sent as `User-Agent` on every webhook request. Useful for
        // log-grepping on the receiver side. Operators can swap in
        // their own identifier without touching code.
        userAgent: process.env.WEBHOOK_USER_AGENT || 'Monitoring-Bot/1.0 (+notifications)',
        // Default payload shape when a target doesn't specify one.
        // Discord webhooks are by far the most common in this stack,
        // hence the default. Other valid values: 'slack', 'generic'.
        defaultFormat: parseWebhookFormat(process.env.WEBHOOK_DEFAULT_FORMAT, 'discord'),
      },
    },
    snooze: {
      enabled: parseBool(process.env.SNOOZE_ENABLED, true),
      // When true, the bot adds a clickable react-emoji to every reminder DM.
      // Reacting back applies the snooze.
      reactEnabled: parseBool(process.env.SNOOZE_REACT_ENABLED, true),
      emoji: process.env.SNOOZE_EMOJI || '🔕',
      defaultDurationMs: Math.max(1, parseInt10(process.env.SNOOZE_DEFAULT_MS, 30 * 60 * 1000)),
      minDurationMs: Math.max(1, parseInt10(process.env.SNOOZE_MIN_MS, 60 * 1000)),
      maxDurationMs: Math.max(1, parseInt10(process.env.SNOOZE_MAX_MS, 24 * 60 * 60 * 1000)),
    },
    idleTimer: {
      enabled: parseBool(process.env.IDLE_TIMER_ENABLED, true),
      // Default idle timeout when users_monitoring.idleTimeoutMs is unset.
      defaultTimeoutMs: parseInt10(process.env.IDLE_TIMER_DEFAULT_MS, 15 * 60 * 1000),
      // Floor — anything below is clamped up. Prevents accidentally setting
      // 0 (= no timer) or absurdly short timers that would spam alerts.
      minTimeoutMs: parseInt10(process.env.IDLE_TIMER_MIN_MS, 1_000),
      // Ceiling — anything above is clamped down. Defaults to 24h.
      maxTimeoutMs: parseInt10(process.env.IDLE_TIMER_MAX_MS, 24 * 60 * 60 * 1000),
    },
    activity: {
      // DAM-11: rich-presence activity tracking. Master switch.
      enabled: parseBool(process.env.ACTIVITY_TRACKING_ENABLED, true),
      // Per-type toggles. All on by default per AC. CUSTOM (= Discord's
      // "Custom Status" text) is OFF by default because it's not really an
      // "activity" in the application sense.
      trackPlaying: parseBool(process.env.ACTIVITY_TRACK_PLAYING, true),
      trackStreaming: parseBool(process.env.ACTIVITY_TRACK_STREAMING, true),
      trackListening: parseBool(process.env.ACTIVITY_TRACK_LISTENING, true),
      trackWatching: parseBool(process.env.ACTIVITY_TRACK_WATCHING, true),
      trackCompeting: parseBool(process.env.ACTIVITY_TRACK_COMPETING, true),
      trackCustom: parseBool(process.env.ACTIVITY_TRACK_CUSTOM, false),
      // Bots typically don't have rich presence anyway, but keep the door
      // open. Defaults to false to mirror the presence filter.
      includeBots: parseBool(process.env.ACTIVITY_INCLUDE_BOTS, false),
      // Safety cap on any user-controlled string we persist (activity.name,
      // details, state, applicationId). Discord enforces ~128 server-side
      // but no harm in defending again.
      maxStringLength: Math.max(16, parseInt10(process.env.ACTIVITY_MAX_STRING_LENGTH, 256)),
      // Soft cap on `currentActivities[]` length. Discord users typically
      // have 1-3 concurrent activities; cap defends against pathological
      // payloads.
      maxConcurrent: Math.max(1, parseInt10(process.env.ACTIVITY_MAX_CONCURRENT, 10)),
    },
    appSessions: {
      // DAM-12: per-launch session tracking + per-app aggregates. Builds on
      // the DAM-11 activity diff — a type disabled at the activity level
      // can't have a session opened for it (no event reaches this tracker).
      enabled: parseBool(process.env.APP_SESSION_TRACKING_ENABLED, true),
      // Comma-separated list of activity types to track sessions for.
      // 'playing' only by default — matches the AC's "app launch / close"
      // semantic. Add 'streaming', 'listening', 'watching', 'competing' to
      // opt in to those types.
      trackTypes: parseTypeList(process.env.APP_SESSION_TRACK_TYPES, ['playing']),
      // When true (default), a `started` event for an app that already has
      // an open session for the same user refreshes `lastSeenAt` instead of
      // creating a duplicate. Critical for bot-restart resilience: Discord
      // re-sends presence on connect and would otherwise inflate sessionCount.
      dedupOpen: parseBool(process.env.APP_SESSION_DEDUP_OPEN, true),
      // Auto-close sessions older than this on the next presence update. 0
      // disables the cleanup (open sessions live until naturally closed).
      // Useful guard against bot crashes that miss the close event.
      autocloseStaleMs: Math.max(0, parseInt10(process.env.APP_SESSION_AUTOCLOSE_STALE_MS, 0)),
    },
    appAlerts: {
      // DAM-14: channel + DM notifications on application launch. Triggered
      // by AppSessionTracker.openSession() AFTER a successful NEW session
      // create — never on the dedup-refresh path, so bot restarts that
      // re-receive presence for already-running apps stay silent.
      //
      // OFF by default: alerts can be spammy in busy servers, so opting in
      // is intentional. Both global + per-user flags must agree before
      // anything is sent. Failures are logged to activity_logs (app_alert_*)
      // and never block session creation.
      enabled: parseBool(process.env.APP_ALERTS_ENABLED, false),
      // Channel-level switch (global). Even when on, individual users can
      // opt out via notificationPreferences.appAlerts.channelEnabled.
      channelEnabled: parseBool(process.env.APP_ALERTS_CHANNEL_ENABLED, true),
      // The channel to post launch announcements in. Single channel for
      // v1; multi-channel routing can layer on top later via
      // users_monitoring.alertChannelId.
      channelId: process.env.APP_ALERTS_CHANNEL_ID || null,
      // Default value of notificationPreferences.appAlerts.dmEnabled when a
      // user is first auto-registered. Existing users keep their current
      // preference. DM alerts go to the SUBJECT user (the one launching the
      // app) as an audit/confirmation message — opt-in.
      dmDefault: parseBool(process.env.APP_ALERTS_DM_DEFAULT, false),
      // Suppress repeat alerts for the same (user, app) within this window.
      // Defends against rapid open/close cycles (e.g. app crash + auto-
      // restart). 0 disables. In-memory only; cleared on bot restart.
      dedupWindowMs: Math.max(0, parseInt10(process.env.APP_ALERTS_DEDUP_WINDOW_MS, 60_000)),
      // Which activity types should fire alerts. Subset of the 5 rich-
      // presence types. Default 'playing' only — matches DAM-12 sessions
      // and the AC's "app launch" semantic.
      trackTypes: parseTypeList(process.env.APP_ALERTS_TRACK_TYPES, ['playing']),
      // Bots typically don't broadcast rich presence anyway, but keep the
      // option for completeness. Defaults to false.
      includeBots: parseBool(process.env.APP_ALERTS_INCLUDE_BOTS, false),
      // DAM-17: optional outbound webhook mirror for app launch alerts.
      // When set, the channel surface ALSO POSTs the same notification
      // to this URL (Discord webhook, Slack incoming, custom receiver).
      // Per-user channel opt-outs suppress the webhook too — webhooks
      // are a server-level broadcast, gated by the same privacy
      // decision as the in-Discord channel announcement.
      webhookUrl: process.env.APP_ALERTS_WEBHOOK_URL || null,
      webhookFormat: parseWebhookFormat(process.env.APP_ALERTS_WEBHOOK_FORMAT, 'discord'),
    },
    presenceAlerts: {
      // DAM-16: channel + DM notifications on PRESENCE STATUS transitions
      // (online return, offline, idle, dnd). Fires from
      // PresenceTracker.recordTransition() on every persisted transition,
      // fire-and-forget. Like DAM-14 alerts: never blocks the existing
      // write fanout (presence_logs / users_monitoring / activity_logs).
      //
      // OFF by default. The notifyOnline / notifyOffline / notifyIdle /
      // notifyDnd flags individually gate which target statuses produce
      // alerts when the master switch is on.
      enabled: parseBool(process.env.PRESENCE_ALERTS_ENABLED, false),
      // Channel-level switch. Even when on, per-user
      // notificationPreferences.presenceAlerts.channelEnabled can opt out.
      channelEnabled: parseBool(process.env.PRESENCE_ALERTS_CHANNEL_ENABLED, true),
      // Channel for notifications. Single channel for v1, mirroring
      // appAlerts. Leave blank to disable channel surface entirely.
      channelId: process.env.PRESENCE_ALERTS_CHANNEL_ID || null,
      // Default `notificationPreferences.presenceAlerts.dmEnabled` for
      // newly auto-registered users. Existing users keep their setting.
      // DMs go to the SUBJECT user (the one whose status changed) as a
      // self-confirmation — most users won't want this so default off.
      dmDefault: parseBool(process.env.PRESENCE_ALERTS_DM_DEFAULT, false),
      // Per-target-status toggles. Re-derived into the `enabledTransitions`
      // set used by the gating layer. Defaults match the AC:
      //   - online (return): on
      //   - offline: on
      //   - idle / dnd (activity alerts): off (noisier, opt-in)
      notifyOnline: parseBool(process.env.PRESENCE_ALERTS_NOTIFY_ONLINE, true),
      notifyOffline: parseBool(process.env.PRESENCE_ALERTS_NOTIFY_OFFLINE, true),
      notifyIdle: parseBool(process.env.PRESENCE_ALERTS_NOTIFY_IDLE, false),
      notifyDnd: parseBool(process.env.PRESENCE_ALERTS_NOTIFY_DND, false),
      // Or set explicitly via a comma-separated list. Overrides the
      // individual toggles above when present (empty = use toggles).
      // Useful for ops to pin "exactly these" without flipping four flags.
      trackTransitions: parseStatusList(process.env.PRESENCE_ALERTS_TRANSITIONS, null),
      // Suppress repeat alerts for the same (user, target-status) inside
      // this window. Defends against flapping (network blip → offline →
      // online cycles in seconds). In-memory only, cleared on restart.
      dedupWindowMs: Math.max(0, parseInt10(process.env.PRESENCE_ALERTS_DEDUP_WINDOW_MS, 30_000)),
      // Whether to alert on bot status changes. Almost never useful —
      // bots are usually permanently online — so default off.
      includeBots: parseBool(process.env.PRESENCE_ALERTS_INCLUDE_BOTS, false),
      // DAM-17: outbound webhook mirror — same semantics as appAlerts.
      // Set the URL to enable; format defaults to 'discord' so the
      // most common case (mirroring presence alerts into another
      // Discord server's webhook) needs zero extra configuration.
      webhookUrl: process.env.PRESENCE_ALERTS_WEBHOOK_URL || null,
      webhookFormat: parseWebhookFormat(process.env.PRESENCE_ALERTS_WEBHOOK_FORMAT, 'discord'),
    },
    appFilter: {
      // DAM-13: which applications get tracked. Applied AFTER the DAM-11
      // per-type filter and BEFORE persistence — so it gates activity_logs,
      // users_monitoring.currentActivities/activityCounts, AND app_sessions
      // / app_activity_records (DAM-12) in one pass.
      //
      // Modes:
      //   'all'        — monitor-all-apps mode: pass everything through (default)
      //   'game-only'  — only PLAYING activities with a Discord-registered
      //                  applicationId (i.e. real games / store apps)
      //   'allowlist'  — only apps matching APP_FILTER_ALLOWLIST
      //   'blocklist'  — everything except apps matching APP_FILTER_BLOCKLIST
      //
      // Allowlist / blocklist entries can be applicationIds, names, or
      // applicationKeys (e.g. `app:401518684763586560`). Matching is
      // case-insensitive.
      mode: parseAppFilterMode(process.env.APP_FILTER_MODE, 'all'),
      allowlist: parseStringList(process.env.APP_FILTER_ALLOWLIST),
      blocklist: parseStringList(process.env.APP_FILTER_BLOCKLIST),
    },
    members: {
      enabled: parseBool(process.env.MEMBER_TRACKING_ENABLED, true),
      autoRegisterOnJoin: parseBool(process.env.AUTO_REGISTER_NEW_MEMBERS, true),
      // When auto-registering, should monitoringEnabled default to true?
      // Off by default — auto-register creates the record, mods opt-in to monitor.
      enableMonitoringOnRegistration: parseBool(process.env.AUTO_MONITOR_NEW_MEMBERS, false),
      includeBots: parseBool(process.env.MEMBER_INCLUDE_BOTS, false),
      // If true, guildMemberRemove deletes the record + associated logs.
      // Default false: keep audit history, just set isInGuild=false + leftAt.
      hardDeleteOnLeave: parseBool(process.env.MEMBER_HARD_DELETE_ON_LEAVE, false),
    },
    // DAM-22: activity logging service. Centralized config for the
    // optimization layer that sits on top of raw ActivityLog writes.
    activityLogging: {
      // TTL retention. Mongo's TTL monitor sweeps every ~60s, so
      // expired docs are usually gone within a minute of `timestamp +
      // retentionDays`. Set to 0 to DISABLE retention entirely (the
      // migration creates the index with expireAfterSeconds=0 which
      // makes Mongo not expire — different from "no index"; the
      // service has a small helper to drop the index in that case).
      retentionDays: parseInt10(process.env.ACTIVITY_LOG_RETENTION_DAYS, 90),
      // Per-write batching. When false, every typed call goes
      // straight to `ActivityLog.create()` (same as today). When
      // true, writes are buffered in memory and flushed on timer or
      // when the buffer hits `maxBatchSize`. Tradeoff: lower
      // throughput cost (single insertMany vs many individual
      // creates) for a small window where in-memory rows are
      // unpersisted; we drain the buffer on graceful shutdown.
      batchingEnabled: parseBool(process.env.ACTIVITY_LOG_BATCHING_ENABLED, false),
      // Buffer flush triggers — whichever fires first wins.
      // `maxBatchSize` is a hard cap to bound memory; we never
      // accumulate more than this before flushing.
      maxBatchSize: parseInt10(process.env.ACTIVITY_LOG_BATCH_SIZE, 100),
      flushIntervalMs: parseInt10(process.env.ACTIVITY_LOG_FLUSH_INTERVAL_MS, 5_000),
      // Sampling: drop high-volume `presence_update` rows for
      // monitoringLevel='low' users. Other event types (idle, app
      // launch, alerts) are NEVER sampled — they're too rare and
      // too important. Sampling is opt-in because operators may
      // want full audit fidelity.
      samplingEnabled: parseBool(process.env.ACTIVITY_LOG_SAMPLING_ENABLED, false),
      // When samplingEnabled, drop this fraction of presence_update
      // rows for low-level users. 0=keep all, 1=drop all. Default
      // 0.75 keeps 1 in 4 transitions as a reasonable signal.
      samplingDropRatio: (() => {
        const raw = parseFloat(process.env.ACTIVITY_LOG_SAMPLING_DROP_RATIO);
        if (!Number.isFinite(raw) || raw < 0 || raw > 1) return 0.75;
        return raw;
      })(),
    },
    // DAM-23: User Activity History — defaults for paginated queries
    // routed through ActivityHistoryService. The service hard-caps
    // page size at 100 internally; these env knobs only narrow the
    // default and the operator-facing maximum surfaced by slash
    // commands. Operators rarely need to raise these — the embed
    // footprint is the practical UX limit, not the query throughput.
    activityHistory: {
      defaultPageSize: Math.max(1, parseInt10(process.env.HISTORY_DEFAULT_PAGE_SIZE, 10)),
      maxPageSize: Math.max(1, parseInt10(process.env.HISTORY_MAX_PAGE_SIZE, 25)),
    },
    // DAM-24: Activity Reports — scheduled report definitions.
    //
    // Operators provide a JSON array via REPORT_SCHEDULES_JSON. Each
    // entry shape (validated at boot by reportScheduler.normaliseSchedule):
    //
    //   {
    //     "name": "daily-server",        // unique identifier
    //     "scope": "server" | "user",    // report type
    //     "guildId": "...",              // required
    //     "channelId": "...",            // where to post
    //     "discordUserId": "...",        // required for scope=user
    //     "intervalMs": 86400000,        // how often to fire
    //     "windowMs": 86400000,          // report window (defaults to intervalMs)
    //     "format": "csv" | "json" | "embed",
    //     "enabled": true
    //   }
    //
    // A malformed JSON value disables ALL schedules (we can't trust
    // the rest of it) and logs a warning at boot. Operators get a
    // chance to fix the env without deploying code.
    reports: {
      schedules: parseSchedules(process.env.REPORT_SCHEDULES_JSON),
    },
    // DAM-21: permission policy for admin/user command suites.
    permissions: {
      // Role IDs granted admin command access without needing Discord's
      // Administrator permission. Useful for delegating to moderator
      // roles in production. Empty = Administrator-only (plus guild
      // owner if `allowOwner` is on at the command level).
      adminRoleIds: parseStringList(process.env.PERMISSIONS_ADMIN_ROLE_IDS, []),
      // When true (default), the guild owner ALWAYS passes admin
      // checks regardless of Administrator flag / role allowlist.
      // Turn off only if your guild owner is a service account that
      // should not be doing live bot administration.
      allowOwnerBypass: parseBool(process.env.PERMISSIONS_OWNER_BYPASS, true),
      // When a permission failure happens, render the embed
      // ephemerally (only the invoker sees it). Set to false to make
      // permission errors visible to the channel — useful in audit-
      // heavy servers where admins want public "you can't do that"
      // visibility, but the default is ephemeral for friendlier UX.
      ephemeralErrors: parseBool(process.env.PERMISSIONS_EPHEMERAL_ERRORS, true),
    },
    env: process.env.NODE_ENV || 'development',
    logLevel: process.env.LOG_LEVEL || 'info',
  });
}

export const config = loadConfig();
