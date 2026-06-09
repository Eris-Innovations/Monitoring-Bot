import { mongoose } from '../index.js';

const { Schema } = mongoose;

export const PRESENCE_STATUSES = ['online', 'idle', 'dnd', 'offline'];

const activitySchema = new Schema(
  {
    name: { type: String, required: true },
    type: { type: Number },
    details: { type: String, default: null },
    state: { type: String, default: null },
  },
  { _id: false },
);

const clientStatusSchema = new Schema(
  {
    desktop: { type: String, enum: PRESENCE_STATUSES, default: null },
    mobile: { type: String, enum: PRESENCE_STATUSES, default: null },
    web: { type: String, enum: PRESENCE_STATUSES, default: null },
  },
  { _id: false },
);

const presenceLogSchema = new Schema(
  {
    discordUserId: { type: String, required: true, trim: true },
    guildId: { type: String, required: true, trim: true },

    username: { type: String, trim: true, default: null },
    isBot: { type: Boolean, default: false },

    previousStatus: { type: String, enum: PRESENCE_STATUSES, default: null },
    currentStatus: { type: String, enum: PRESENCE_STATUSES, required: true },

    previousActivities: { type: [activitySchema], default: [] },
    currentActivities: { type: [activitySchema], default: [] },

    clientStatus: { type: clientStatusSchema, default: () => ({}) },

    timestamp: { type: Date, required: true, default: () => new Date() },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
    collection: 'presence_logs',
  },
);

presenceLogSchema.index({ discordUserId: 1, timestamp: -1 });
presenceLogSchema.index({ guildId: 1, timestamp: -1 });
presenceLogSchema.index({ currentStatus: 1, timestamp: -1 });
presenceLogSchema.index({ discordUserId: 1, guildId: 1, timestamp: -1 });

export const PresenceLog =
  mongoose.models.PresenceLog || mongoose.model('PresenceLog', presenceLogSchema);
