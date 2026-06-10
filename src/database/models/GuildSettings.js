/**
 * DAM-19: per-guild configuration overrides set via slash commands.
 *
 * Why a separate collection vs cramming into `users_monitoring`?
 *
 *   - Cardinality: one document per guild (vs many per guild). Cleaner
 *     indexes and no per-user replication of the same channel ID.
 *   - Permission boundary: writes here come exclusively from admin
 *     slash commands (`/monitor setchannel`, `/monitor setmessage`),
 *     whereas users_monitoring is mutated by every presence event.
 *     Separating audit surfaces makes review easier.
 *   - Cache scope: alert services need fast per-guild reads. A
 *     guild-keyed collection is a natural fit for a tiny TTL cache.
 *
 * Schema scope (v1):
 *
 *   - alerts.appChannelId       — guild-scoped override for the
 *                                  channel APP launch alerts post to.
 *                                  When null, the alert service falls
 *                                  back to config.appAlerts.channelId
 *                                  (the env var).
 *   - alerts.presenceChannelId  — same, for presence status alerts.
 *   - templates.appLaunch       — guild-scoped overrides for the
 *                                  app_launch template fields
 *                                  (channelTitle/Body/Footer +
 *                                  dmTitle/Body/Footer). Any field
 *                                  null → fall back to env var → default.
 *   - templates.presenceStatus  — guild-scoped overrides for presence
 *                                  alert templates (one set per status
 *                                  × surface = 8 fields total).
 *   - updatedBy                 — Discord user ID of the last admin
 *                                  who edited any field. Useful for
 *                                  audit traceability without writing
 *                                  to activity_logs on every edit.
 *
 * Edits write a full sub-document at a time (e.g. setchannel writes
 * the whole `alerts` sub-doc) so partial-update bugs can't leave the
 * collection in a torn state.
 */

import { mongoose } from '../index.js';

const { Schema } = mongoose;

const alertsSchema = new Schema(
  {
    appChannelId: { type: String, default: null, trim: true },
    presenceChannelId: { type: String, default: null, trim: true },
  },
  { _id: false },
);

const appLaunchTemplateSchema = new Schema(
  {
    channelTitle: { type: String, default: null, trim: true, maxlength: 256 },
    channelBody: { type: String, default: null, trim: true, maxlength: 2000 },
    channelFooter: { type: String, default: null, trim: true, maxlength: 256 },
    dmTitle: { type: String, default: null, trim: true, maxlength: 256 },
    dmBody: { type: String, default: null, trim: true, maxlength: 2000 },
    dmFooter: { type: String, default: null, trim: true, maxlength: 256 },
  },
  { _id: false },
);

const presenceStatusTemplateSchema = new Schema(
  {
    onlineChannelTitle: { type: String, default: null, trim: true, maxlength: 256 },
    onlineChannelBody: { type: String, default: null, trim: true, maxlength: 2000 },
    offlineChannelTitle: { type: String, default: null, trim: true, maxlength: 256 },
    offlineChannelBody: { type: String, default: null, trim: true, maxlength: 2000 },
    idleChannelTitle: { type: String, default: null, trim: true, maxlength: 256 },
    idleChannelBody: { type: String, default: null, trim: true, maxlength: 2000 },
    dndChannelTitle: { type: String, default: null, trim: true, maxlength: 256 },
    dndChannelBody: { type: String, default: null, trim: true, maxlength: 2000 },
  },
  { _id: false },
);

const templatesSchema = new Schema(
  {
    appLaunch: { type: appLaunchTemplateSchema, default: () => ({}) },
    presenceStatus: { type: presenceStatusTemplateSchema, default: () => ({}) },
  },
  { _id: false },
);

const guildSettingsSchema = new Schema(
  {
    guildId: { type: String, required: true, trim: true },
    alerts: { type: alertsSchema, default: () => ({}) },
    templates: { type: templatesSchema, default: () => ({}) },
    updatedBy: { type: String, default: null, trim: true },
  },
  {
    timestamps: true,
    collection: 'guild_settings',
  },
);

guildSettingsSchema.index({ guildId: 1 }, { unique: true });

export const GuildSettings =
  mongoose.models.GuildSettings || mongoose.model('GuildSettings', guildSettingsSchema);

/**
 * Valid template field keys exposed via `/monitor setmessage`. The
 * command validates the field name against this so admins get a clear
 * error on typos instead of a silent no-op write.
 */
export const APP_LAUNCH_TEMPLATE_FIELDS = Object.freeze([
  'channelTitle',
  'channelBody',
  'channelFooter',
  'dmTitle',
  'dmBody',
  'dmFooter',
]);

export const PRESENCE_STATUS_TEMPLATE_FIELDS = Object.freeze([
  'onlineChannelTitle',
  'onlineChannelBody',
  'offlineChannelTitle',
  'offlineChannelBody',
  'idleChannelTitle',
  'idleChannelBody',
  'dndChannelTitle',
  'dndChannelBody',
]);
