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

export const UserMonitoring =
  mongoose.models.UserMonitoring || mongoose.model('UserMonitoring', userMonitoringSchema);
