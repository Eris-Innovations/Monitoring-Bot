import { mongoose } from '../index.js';

const { Schema } = mongoose;

export const MONITORING_LEVELS = ['low', 'medium', 'high'];
export const PRESENCE_STATUSES = ['online', 'idle', 'dnd', 'offline'];
export const RICH_ACTIVITY_TYPES = ['playing', 'streaming', 'listening', 'watching', 'competing'];

const statusCountsSchema = new Schema(
  {
    online: { type: Number, default: 0, min: 0 },
    idle: { type: Number, default: 0, min: 0 },
    dnd: { type: Number, default: 0, min: 0 },
    offline: { type: Number, default: 0, min: 0 },
  },
  { _id: false },
);

// DAM-11: lifetime per-type counters of `activity_started` events.
const activityCountsSchema = new Schema(
  {
    playing: { type: Number, default: 0, min: 0 },
    streaming: { type: Number, default: 0, min: 0 },
    listening: { type: Number, default: 0, min: 0 },
    watching: { type: Number, default: 0, min: 0 },
    competing: { type: Number, default: 0, min: 0 },
  },
  { _id: false },
);

// DAM-11: a single in-flight rich-presence activity. We store a COMPACT
// summary (no images / parties / timestamps blob) so the array stays small
// even for users with many concurrent activities. The full payload is in
// `activity_logs` if anyone needs it.
const currentActivitySchema = new Schema(
  {
    type: { type: String, enum: RICH_ACTIVITY_TYPES, required: true },
    key: { type: String, required: true },
    name: { type: String, default: null },
    applicationId: { type: String, default: null },
    details: { type: String, default: null },
    state: { type: String, default: null },
    url: { type: String, default: null },
    startedAt: { type: Date, default: null },
    seenAt: { type: Date, required: true },
  },
  { _id: false },
);

// DAM-14: per-user notification preferences for application launch alerts.
// Lives ALONGSIDE the global config — alerts fire only when BOTH the global
// switch and the per-user pref permit. `mutedApps` is a soft per-app silence
// that's distinct from DAM-13's tracking filter (we still track, we just
// don't broadcast). Entries are matched (case-insensitive) against the
// activity's applicationId / name / applicationKey, same shape as DAM-13.
const appAlertsPreferenceSchema = new Schema(
  {
    channelEnabled: { type: Boolean, default: true },
    dmEnabled: { type: Boolean, default: false },
    mutedApps: { type: [String], default: [] },
  },
  { _id: false },
);

// DAM-16: per-user preferences for presence status alerts (online/offline/
// idle/dnd). `mutedTransitions` is a list of TARGET statuses to suppress —
// e.g. `['idle']` means "don't alert when I go idle, but still alert on
// online/offline". Empty list = all globally-enabled transitions notify.
const presenceAlertsPreferenceSchema = new Schema(
  {
    channelEnabled: { type: Boolean, default: true },
    dmEnabled: { type: Boolean, default: false },
    mutedTransitions: { type: [String], default: [] },
  },
  { _id: false },
);

const notificationPreferencesSchema = new Schema(
  {
    appAlerts: { type: appAlertsPreferenceSchema, default: () => ({}) },
    presenceAlerts: { type: presenceAlertsPreferenceSchema, default: () => ({}) },
  },
  { _id: false },
);

const workSessionSchema = new Schema(
  {
    startedAt: { type: Date, required: true },
    startedStatus: { type: String, enum: PRESENCE_STATUSES, default: null },
    breakStartedAt: { type: Date, default: null },
    totalBreakMs: { type: Number, default: 0, min: 0 },
    breakCount: { type: Number, default: 0, min: 0 },
  },
  { _id: false },
);

const userMonitoringSchema = new Schema(
  {
    discordUserId: {
      type: String,
      required: true,
      trim: true,
    },
    guildId: {
      type: String,
      required: true,
      trim: true,
    },
    username: { type: String, trim: true },
    displayName: { type: String, trim: true },

    monitoringEnabled: { type: Boolean, default: true },
    monitoringLevel: {
      type: String,
      enum: MONITORING_LEVELS,
      default: 'medium',
    },
    monitoringReason: { type: String, trim: true, maxlength: 1000 },

    alertChannelId: { type: String, trim: true, default: null },
    addedBy: { type: String, trim: true, default: null },
    notes: { type: String, trim: true, maxlength: 2000, default: '' },
    tags: { type: [String], default: [] },

    // ── Status tracking engine (DAM-5) ───────────────────────────────────
    currentStatus: { type: String, enum: PRESENCE_STATUSES, default: null },
    previousStatus: { type: String, enum: PRESENCE_STATUSES, default: null },
    lastSeenAt: { type: Date, default: null },
    lastOnlineAt: { type: Date, default: null },
    lastOfflineAt: { type: Date, default: null },
    lastStatusChangeAt: { type: Date, default: null },
    statusCounts: { type: statusCountsSchema, default: () => ({}) },
    totalTransitions: { type: Number, default: 0, min: 0 },

    // ── Member lifecycle (DAM-6) ─────────────────────────────────────────
    isInGuild: { type: Boolean, default: false },
    firstSeenAt: { type: Date, default: null },
    joinedAt: { type: Date, default: null },
    leftAt: { type: Date, default: null },
    joinCount: { type: Number, default: 0, min: 0 },
    leaveCount: { type: Number, default: 0, min: 0 },
    isBot: { type: Boolean, default: false },
    autoRegistered: { type: Boolean, default: false },

    // ── Manual work sessions (checkin / break / checkout) ────────────────
    activeWorkSession: { type: workSessionSchema, default: null },
    lastCheckInAt: { type: Date, default: null },
    lastCheckOutAt: { type: Date, default: null },
    sessionCount: { type: Number, default: 0, min: 0 },
    totalSessionMs: { type: Number, default: 0, min: 0 },
    totalBreakMs: { type: Number, default: 0, min: 0 },

    // ── Idle timer (DAM-7) ───────────────────────────────────────────────
    // Optional per-user override of config.idleTimer.defaultTimeoutMs.
    // null/undefined => use the global default. Values are always clamped at
    // runtime by IdleTimerManager.resolveTimeout() against config.idleTimer
    // (minTimeoutMs/maxTimeoutMs), so no schema-level min is enforced here.
    idleTimeoutMs: { type: Number, default: null, min: 1 },
    lastIdleTimeoutAt: { type: Date, default: null },
    idleTimeoutCount: { type: Number, default: 0, min: 0 },

    // ── Reminder cooldown (DAM-19 /monitor setcooldown) ──────────────────
    // Optional per-user override of config.reminders.repeatIntervalMs.
    // null/undefined → use the global. The default-onTimeout handler
    // reads this at fire time so it picks up the latest value without
    // restarting the bot. Same clamping as the global (>=0). 0 disables
    // repeats for this user specifically while keeping the initial DM.
    reminderCooldownMs: { type: Number, default: null, min: 0 },

    // ── Reminder snooze (DAM-10) ─────────────────────────────────────────
    // A user is "currently snoozed" iff snoozedUntil != null && > now. Idle
    // reminders are skipped while snoozed; the session counter is NOT bumped
    // for snoozed fires so the user's quota stays intact for when the snooze
    // expires. snoozedUntil is intentionally NOT cleared on expiry — we leave
    // it for audit history; the time comparison handles it.
    snoozedUntil: { type: Date, default: null },
    snoozedAt: { type: Date, default: null },
    snoozeReason: { type: String, default: null, maxlength: 64 },
    lastSnoozeDurationMs: { type: Number, default: null, min: 0 },
    snoozeCount: { type: Number, default: 0, min: 0 },

    // ── Rich-presence activity tracking (DAM-11) ─────────────────────────
    // What the user is doing right now. Updated on every presence diff,
    // pruned by removing entries that disappeared from `newPresence.activities`.
    // Bounded in practice by Discord (a single user typically has 1-3 active
    // activities) but soft-capped via config.activity.maxConcurrent.
    currentActivities: { type: [currentActivitySchema], default: () => [] },
    activityCounts: { type: activityCountsSchema, default: () => ({}) },
    lastActivityStartedAt: { type: Date, default: null },
    lastActivityEndedAt: { type: Date, default: null },
    lastActivityType: { type: String, enum: [...RICH_ACTIVITY_TYPES, null], default: null },
    lastActivityName: { type: String, default: null, maxlength: 256 },

    // ── Notification preferences (DAM-14) ────────────────────────────────
    notificationPreferences: {
      type: notificationPreferencesSchema,
      default: () => ({}),
    },
  },
  {
    timestamps: true,
    collection: 'users_monitoring',
  },
);

userMonitoringSchema.index({ discordUserId: 1, guildId: 1 }, { unique: true });
userMonitoringSchema.index({ guildId: 1, monitoringEnabled: 1 });
userMonitoringSchema.index({ guildId: 1, currentStatus: 1 });
userMonitoringSchema.index({ guildId: 1, lastSeenAt: -1 });
userMonitoringSchema.index({ guildId: 1, isInGuild: 1 });
userMonitoringSchema.index({ guildId: 1, joinedAt: -1 });
userMonitoringSchema.index({ discordUserId: 1, snoozedUntil: 1 });
userMonitoringSchema.index({ guildId: 1, lastActivityStartedAt: -1 });
userMonitoringSchema.index({ guildId: 1, 'currentActivities.type': 1 });
// DAM-14: cheap lookup for "which users have opted into channel/DM alerts"
// when bulk-resolving preferences.
userMonitoringSchema.index({ guildId: 1, 'notificationPreferences.appAlerts.channelEnabled': 1 });
// DAM-16: mirror index for presence alerts.
userMonitoringSchema.index({
  guildId: 1,
  'notificationPreferences.presenceAlerts.channelEnabled': 1,
});

export const UserMonitoring =
  mongoose.models.UserMonitoring || mongoose.model('UserMonitoring', userMonitoringSchema);
