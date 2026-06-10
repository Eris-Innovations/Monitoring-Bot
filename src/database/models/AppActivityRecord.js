import { mongoose } from '../index.js';
import { RICH_ACTIVITY_TYPES } from './UserMonitoring.js';

const { Schema } = mongoose;

/**
 * DAM-12: per-(user, guild, application) aggregate maintained alongside
 * the per-session log. Lets us answer questions like "top 10 most-played
 * apps in this guild this month" or "how many hours has user X spent in
 * Spotify" without scanning `app_sessions` every time.
 *
 * Updated atomically by `AppSessionTracker`:
 *   - on session open  → $inc.sessionCount + $set.isCurrentlyActive + bookkeeping
 *   - on session close → $inc.totalDurationMs + $max.longestSessionMs + flip flag
 *
 * `applicationKey` is the same stable identity from `makeActivityKey`,
 * so a row is uniquely keyed by `(discordUserId, guildId, applicationKey)`.
 */
const appActivityRecordSchema = new Schema(
  {
    discordUserId: { type: String, required: true, trim: true },
    guildId: { type: String, required: true, trim: true },
    applicationKey: { type: String, required: true, trim: true },

    applicationId: { type: String, default: null },
    applicationName: { type: String, required: true, maxlength: 256 },
    activityType: { type: String, enum: RICH_ACTIVITY_TYPES, required: true },

    sessionCount: { type: Number, default: 0, min: 0 },
    totalDurationMs: { type: Number, default: 0, min: 0 },
    longestSessionMs: { type: Number, default: 0, min: 0 },

    firstSeenAt: { type: Date, default: null },
    lastSessionStartedAt: { type: Date, default: null },
    lastSessionEndedAt: { type: Date, default: null },

    isCurrentlyActive: { type: Boolean, default: false },
  },
  {
    timestamps: true,
    collection: 'app_activity_records',
  },
);

appActivityRecordSchema.index(
  { discordUserId: 1, guildId: 1, applicationKey: 1 },
  { unique: true, name: 'user_guild_appkey_unique' },
);
appActivityRecordSchema.index({ guildId: 1, totalDurationMs: -1 });
appActivityRecordSchema.index({ guildId: 1, applicationKey: 1, totalDurationMs: -1 });
appActivityRecordSchema.index({ guildId: 1, isCurrentlyActive: 1 });

export const AppActivityRecord =
  mongoose.models.AppActivityRecord || mongoose.model('AppActivityRecord', appActivityRecordSchema);
