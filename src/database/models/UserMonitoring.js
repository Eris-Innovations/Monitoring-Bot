import { mongoose } from '../index.js';

const { Schema } = mongoose;

export const MONITORING_LEVELS = ['low', 'medium', 'high'];
export const PRESENCE_STATUSES = ['online', 'idle', 'dnd', 'offline'];

const statusCountsSchema = new Schema(
  {
    online: { type: Number, default: 0, min: 0 },
    idle: { type: Number, default: 0, min: 0 },
    dnd: { type: Number, default: 0, min: 0 },
    offline: { type: Number, default: 0, min: 0 },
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

export const UserMonitoring =
  mongoose.models.UserMonitoring || mongoose.model('UserMonitoring', userMonitoringSchema);
