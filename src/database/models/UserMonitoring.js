import { mongoose } from '../index.js';

const { Schema } = mongoose;

export const MONITORING_LEVELS = ['low', 'medium', 'high'];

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
  },
  {
    timestamps: true,
    collection: 'users_monitoring',
  },
);

userMonitoringSchema.index({ discordUserId: 1, guildId: 1 }, { unique: true });
userMonitoringSchema.index({ guildId: 1, monitoringEnabled: 1 });

export const UserMonitoring =
  mongoose.models.UserMonitoring || mongoose.model('UserMonitoring', userMonitoringSchema);
