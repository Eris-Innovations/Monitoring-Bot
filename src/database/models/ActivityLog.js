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

export const ActivityLog =
  mongoose.models.ActivityLog || mongoose.model('ActivityLog', activityLogSchema);
