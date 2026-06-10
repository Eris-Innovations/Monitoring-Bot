import { mongoose } from '../index.js';

const { Schema } = mongoose;

export const ACTIVITY_TYPES = [
  'checkin',
  'checkout',
  'break_start',
  'break_end',
  'message_create',
  'message_edit',
  'message_delete',
  'voice_join',
  'voice_leave',
  'voice_move',
  'member_join',
  'member_leave',
  'member_update',
  'role_update',
  'nickname_change',
  'reaction_add',
  'reaction_remove',
  'presence_update',
  'idle_timeout',
  'dm_reminder_sent',
  'dm_reminder_failed',
  'dm_reminder_snoozed',
  'reminder_snoozed',
  'activity_started',
  'activity_ended',
  'app_alert_sent',
  'app_alert_failed',
  'app_alert_skipped',
  'presence_alert_sent',
  'presence_alert_failed',
  'presence_alert_skipped',
];

const activityLogSchema = new Schema(
  {
    discordUserId: { type: String, required: true, trim: true },
    guildId: { type: String, required: true, trim: true },
    activityType: { type: String, required: true, enum: ACTIVITY_TYPES },

    channelId: { type: String, trim: true, default: null },
    channelName: { type: String, trim: true, default: null },

    content: { type: String, maxlength: 4000, default: '' },
    metadata: { type: Schema.Types.Mixed, default: {} },

    timestamp: { type: Date, required: true, default: () => new Date() },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
    collection: 'activity_logs',
  },
);

activityLogSchema.index({ discordUserId: 1, timestamp: -1 });
activityLogSchema.index({ guildId: 1, timestamp: -1 });
activityLogSchema.index({ activityType: 1, timestamp: -1 });

// DAM-22: TTL index for automatic retention. expireAfterSeconds is
// patched at boot time by the activity-logging service to match
// `config.activityLogging.retentionDays` — we declare it with a
// placeholder 0 here so Mongo's createIndexes recognizes the field
// shape, then the service issues a `collMod` to set the real value.
// This indirection keeps the env var as the single source of truth
// (changing it doesn't require a code edit + redeploy of the schema).
activityLogSchema.index(
  { timestamp: 1 },
  { name: 'timestamp_ttl', expireAfterSeconds: 0, background: true },
);

export const ActivityLog =
  mongoose.models.ActivityLog || mongoose.model('ActivityLog', activityLogSchema);

/**
 * DAM-22: Pure helper that strips null / undefined / empty-string
 * fields from a metadata object before persistence. Mongo stores
 * `null` as a real BSON value (taking up bytes per row); for a
 * high-cardinality collection that compounds. Use this to shape
 * metadata before passing to ActivityLog.create / insertMany.
 *
 * Returns a NEW object — the input is untouched. Top-level only;
 * nested objects/arrays are passed through as-is so callers can
 * still store structured data when they need to.
 */
export function pruneMetadata(meta) {
  if (!meta || typeof meta !== 'object') return {};
  const out = {};
  for (const [k, v] of Object.entries(meta)) {
    if (v === null || v === undefined) continue;
    if (typeof v === 'string' && v.length === 0) continue;
    out[k] = v;
  }
  return out;
}
