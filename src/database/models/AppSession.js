import { mongoose } from '../index.js';
import { RICH_ACTIVITY_TYPES } from './UserMonitoring.js';

const { Schema } = mongoose;

/**
 * DAM-12: one document per "application launch" — created when an activity
 * starts and closed (endedAt + durationMs set) when the matching activity
 * ends. Sessions can remain open (endedAt: null) for as long as the user
 * is currently engaged. Closed sessions are immutable.
 *
 * `applicationKey` is the stable identity from `makeActivityKey`
 * (`app:<applicationId>` when Discord provides one, `<type>:<name>`
 * fallback). It's what we key opens/closes against so a missing
 * applicationId doesn't break the join.
 *
 * `startedAt` is Discord's `activity.timestamps.start` when available
 * (the user's actual launch time) — falls back to our `firstSeenAt` for
 * activities without a Discord timestamp.
 */
const appSessionSchema = new Schema(
  {
    discordUserId: { type: String, required: true, trim: true },
    guildId: { type: String, required: true, trim: true },

    applicationKey: { type: String, required: true, trim: true },
    applicationId: { type: String, default: null },
    applicationName: { type: String, required: true, maxlength: 256 },
    activityType: { type: String, enum: RICH_ACTIVITY_TYPES, required: true },

    startedAt: { type: Date, required: true },
    endedAt: { type: Date, default: null },
    durationMs: { type: Number, default: null, min: 0 },

    firstSeenAt: { type: Date, required: true },
    lastSeenAt: { type: Date, required: true },

    details: { type: String, default: null, maxlength: 512 },
    state: { type: String, default: null, maxlength: 512 },
    url: { type: String, default: null, maxlength: 1024 },

    // How the session was opened/closed. 'inferred_*' values let us
    // distinguish a clean lifecycle from one we patched up on restart.
    startedBySource: {
      type: String,
      enum: ['presence_update', 'backfill', 'inferred_open'],
      default: 'presence_update',
    },
    endedReason: {
      type: String,
      enum: [null, 'closed', 'inferred_close', 'guild_left'],
      default: null,
    },
  },
  {
    timestamps: true,
    collection: 'app_sessions',
  },
);

// Quickly find the OPEN session for a user+app (endedAt: null).
appSessionSchema.index(
  { discordUserId: 1, applicationKey: 1, endedAt: 1, startedAt: -1 },
  { name: 'user_app_open_session' },
);
appSessionSchema.index({ guildId: 1, applicationName: 1, startedAt: -1 });
appSessionSchema.index({ guildId: 1, startedAt: -1 });

export const AppSession =
  mongoose.models.AppSession || mongoose.model('AppSession', appSessionSchema);
