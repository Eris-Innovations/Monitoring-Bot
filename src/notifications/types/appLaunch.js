import { EmbedBuilder } from 'discord.js';
import { TEMPLATE_KEYS, getTemplate, renderTemplate } from '../../services/alertTemplates.js';

/**
 * DAM-15: notification type for application launches (DAM-14).
 *
 * Registered with the framework by the notification index module
 * (or by AlertService at boot time). The framework calls:
 *
 *   - `buildMessage(payload, adapterName, ctx)`
 *       → `{ embeds: [EmbedBuilder] }` for either 'channel' or 'dm'.
 *   - `buildAuditMetadata(payload, adapterName, ctx)`
 *       → app-specific extra fields merged into the activity_log row.
 *
 * The `payload` shape is what AlertService passes through to dispatch:
 *
 *   { summary, vars, sessionId }
 *
 * `vars` is the buildLaunchVars() output (template variables); we
 * render the channel/DM template against it and wrap in an Embed.
 */

export const APP_LAUNCH_TYPE_KEY = 'app_launch';

function renderEmbed(templateKey, vars, overrides = null) {
  // DAM-19: when `overrides` is set, the per-guild template values
  // pre-resolved by AlertService.notifyAppLaunch take precedence over
  // env/default. See alertTemplates.getTemplate for the precedence chain.
  const tpl = getTemplate(templateKey, { overrides });
  const title = renderTemplate(tpl.title, vars);
  const body = renderTemplate(tpl.body, vars);
  const footer = renderTemplate(tpl.footer, vars);
  const embed = new EmbedBuilder()
    .setTitle(title)
    .setDescription(body)
    .setTimestamp(new Date())
    .setFooter({ text: footer });
  return embed;
}

export const appLaunchType = Object.freeze({
  key: APP_LAUNCH_TYPE_KEY,
  // Channel first, DM second is purely cosmetic — the framework runs
  // them in parallel anyway. Order matters only for audit-row creation
  // timestamps if the same timestamp is used.
  defaultAdapters: ['channel', 'dm'],
  auditTypes: Object.freeze({
    sent: 'app_alert_sent',
    failed: 'app_alert_failed',
  }),

  buildMessage(payload, adapterName /* , ctx */) {
    if (!payload?.vars) {
      throw new TypeError(`${APP_LAUNCH_TYPE_KEY}.buildMessage: payload.vars is required`);
    }
    const templateKey =
      adapterName === 'dm' ? TEMPLATE_KEYS.APP_LAUNCH_DM : TEMPLATE_KEYS.APP_LAUNCH_CHANNEL;
    const embed = renderEmbed(templateKey, payload.vars, payload.templateOverrides ?? null);
    return { embeds: [embed] };
  },

  /**
   * Per-type metadata merged into the activity_log row. AlertService's
   * existing tests look for `applicationKey`, `applicationId`,
   * `applicationName`, `activityType`, `sessionId` here — keep that
   * shape stable.
   */
  buildAuditMetadata(payload, _adapterName /* , ctx */) {
    const summary = payload?.summary ?? {};
    return {
      applicationKey: summary.key ?? null,
      applicationId: summary.applicationId ?? null,
      applicationName: summary.name ?? null,
      activityType: summary.type ?? null,
      sessionId: payload?.sessionId ?? null,
    };
  },
});
