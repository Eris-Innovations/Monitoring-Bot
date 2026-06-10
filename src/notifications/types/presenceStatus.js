import { EmbedBuilder } from 'discord.js';
import {
  getTemplate,
  renderTemplate,
  templateKeyFor,
} from '../../services/presenceAlertTemplates.js';

/**
 * DAM-16: registered notification type for presence status transitions.
 *
 * Payload shape (built by PresenceAlertService.notifyStatusChange):
 *
 *   {
 *     transition: { previousStatus, currentStatus, timestamp,
 *                   discordUserId, guildId, isBot? },
 *     vars:       <buildStatusVars(...)>,
 *   }
 *
 * The notification framework calls:
 *   - `buildMessage(payload, adapterName, ctx)` → `{ embeds: [embed] }`
 *   - `buildAuditMetadata(payload, adapterName, ctx)` → audit extras
 *
 * Audit row activity types (DAM-16 enum additions):
 *   - `presence_alert_sent`
 *   - `presence_alert_failed`
 *
 * The service writes its own `presence_alert_skipped` rows for cases
 * where it never even attempts delivery (opt-out, mute, dedup, etc.).
 */

export const PRESENCE_STATUS_TYPE_KEY = 'presence_status';

function renderEmbed(templateKey, vars, color, overrides = null) {
  // DAM-19: per-guild template overrides applied on top of env/default.
  const tpl = getTemplate(templateKey, { overrides });
  const title = renderTemplate(tpl.title, vars);
  const body = renderTemplate(tpl.body, vars);
  const footer = renderTemplate(tpl.footer, vars);
  const embed = new EmbedBuilder()
    .setTitle(title)
    .setDescription(body)
    .setTimestamp(new Date())
    .setFooter({ text: footer });
  if (typeof color === 'number') embed.setColor(color);
  return embed;
}

// Visual cue per target status. Picked from Discord's brand-ish palette;
// users get an instant read on what changed before reading the text.
const COLOR_BY_STATUS = Object.freeze({
  online: 0x57f287, // green
  offline: 0x808080, // grey
  idle: 0xfaa61a, // amber
  dnd: 0xed4245, // red
});

export const presenceStatusType = Object.freeze({
  key: PRESENCE_STATUS_TYPE_KEY,
  // Channel-first by default. DMs are opt-in (most users don't want a
  // DM every time their own status flips), but the service can route
  // either / both per dispatched payload.
  defaultAdapters: ['channel', 'dm'],
  auditTypes: Object.freeze({
    sent: 'presence_alert_sent',
    failed: 'presence_alert_failed',
  }),

  buildMessage(payload, adapterName /* , ctx */) {
    if (!payload?.vars || !payload?.transition?.currentStatus) {
      throw new TypeError(
        `${PRESENCE_STATUS_TYPE_KEY}.buildMessage: payload.vars + transition.currentStatus required`,
      );
    }
    const status = payload.transition.currentStatus;
    const surface = adapterName === 'dm' ? 'dm' : 'channel';
    const templateKey = templateKeyFor(status, surface);
    if (!templateKey) {
      throw new Error(
        `${PRESENCE_STATUS_TYPE_KEY}.buildMessage: no template for status=${status} surface=${surface}`,
      );
    }
    const embed = renderEmbed(
      templateKey,
      payload.vars,
      COLOR_BY_STATUS[status],
      payload.templateOverrides ?? null,
    );
    return { embeds: [embed] };
  },

  /**
   * Per-type metadata merged into activity_logs.metadata. Keep the
   * `previousStatus` / `currentStatus` / duration fields stable —
   * downstream analytics (admin dashboards, "show transitions for
   * user X") rely on them.
   */
  buildAuditMetadata(payload /* , adapterName, ctx */) {
    const t = payload?.transition ?? {};
    const vars = payload?.vars ?? {};
    return {
      previousStatus: t.previousStatus ?? null,
      currentStatus: t.currentStatus ?? null,
      transitionAt: t.timestamp instanceof Date ? t.timestamp.toISOString() : null,
      awayDurationMs: vars.awayDurationMs ?? null,
      sessionDurationMs: vars.sessionDurationMs ?? null,
      isBot: t.isBot ?? false,
    };
  },
});
