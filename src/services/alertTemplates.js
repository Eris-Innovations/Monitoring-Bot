/**
 * DAM-14: Template registry for application launch alerts.
 *
 * Two surfaces, two templates:
 *   - APP_LAUNCH_CHANNEL — public announcement posted to the configured
 *     channel ("User X just opened Spotify"). Public-facing, mentions the
 *     user's display name.
 *   - APP_LAUNCH_DM      — opt-in private confirmation to the launcher
 *     themselves ("We've recorded you started Spotify..."). Audit-style,
 *     reassurance about what the bot is tracking.
 *
 * Both render through the same `renderTemplate` placeholder engine so the
 * variable map (`buildLaunchVars`) is shared. Env overrides let operators
 * customize tone / language without code changes.
 */

export const TEMPLATE_KEYS = Object.freeze({
  APP_LAUNCH_CHANNEL: 'appLaunchChannel',
  APP_LAUNCH_DM: 'appLaunchDm',
});

const DEFAULT_TEMPLATES = {
  [TEMPLATE_KEYS.APP_LAUNCH_CHANNEL]: {
    title: 'Application launched',
    body: '**{displayName}** just started **{appName}** in **{guildName}**.{detailsLine}{stateLine}',
    footer: 'Started {startedAtTimestamp}',
  },
  [TEMPLATE_KEYS.APP_LAUNCH_DM]: {
    title: 'Application tracked',
    body:
      "Hi {username}, we've recorded that you started **{appName}** at " +
      '{startedAtTimestamp}. This session will show up in your activity ' +
      'summary on **{guildName}**. You can disable these DMs in your ' +
      'notification preferences.',
    footer: 'Monitored by {botName}',
  },
};

function pickEnvTemplate(envKey, fallback) {
  const value = process.env[envKey];
  if (value === undefined || value === '') return fallback;
  return value;
}

/**
 * Resolves the active template. Precedence (first non-empty wins):
 *   1. `overrides` object (DAM-19: per-guild override pre-resolved by the
 *      caller from `guild_settings.templates.appLaunch`)
 *   2. Environment variable
 *   3. Built-in default
 *
 * `overrides` shape matches the per-guild field names exactly so the
 * service layer can pass through the schema doc untouched:
 *
 *   { channelTitle, channelBody, channelFooter, dmTitle, dmBody, dmFooter }
 *
 * Env keys:
 *   - APP_ALERT_LAUNCH_CHANNEL_TITLE / _BODY / _FOOTER
 *   - APP_ALERT_LAUNCH_DM_TITLE      / _BODY / _FOOTER
 *
 * Pure: never reads from the DB. Per-guild overrides arrive
 * pre-resolved on `overrides` so this stays callable from the
 * synchronous `buildMessage` path of the notification framework.
 */
export function getTemplate(key = TEMPLATE_KEYS.APP_LAUNCH_CHANNEL, { overrides = null } = {}) {
  const base = DEFAULT_TEMPLATES[key];
  if (!base) throw new Error(`Unknown alert template: ${key}`);

  const pick = (overrideField, envKey, fallback) => {
    const o = overrides?.[overrideField];
    if (typeof o === 'string' && o.length > 0) return o;
    return pickEnvTemplate(envKey, fallback);
  };

  if (key === TEMPLATE_KEYS.APP_LAUNCH_CHANNEL) {
    return {
      title: pick('channelTitle', 'APP_ALERT_LAUNCH_CHANNEL_TITLE', base.title),
      body: pick('channelBody', 'APP_ALERT_LAUNCH_CHANNEL_BODY', base.body),
      footer: pick('channelFooter', 'APP_ALERT_LAUNCH_CHANNEL_FOOTER', base.footer),
    };
  }
  if (key === TEMPLATE_KEYS.APP_LAUNCH_DM) {
    return {
      title: pick('dmTitle', 'APP_ALERT_LAUNCH_DM_TITLE', base.title),
      body: pick('dmBody', 'APP_ALERT_LAUNCH_DM_BODY', base.body),
      footer: pick('dmFooter', 'APP_ALERT_LAUNCH_DM_FOOTER', base.footer),
    };
  }
  return { ...base };
}

/**
 * Substitutes `{placeholder}` tokens in `text` using `vars`. Unknown
 * placeholders are left intact so misconfigured templates don't silently
 * swallow text. Mirrors reminderTemplates.renderTemplate so behavior is
 * identical across notification surfaces.
 */
export function renderTemplate(text, vars) {
  if (typeof text !== 'string') return text;
  return text.replace(/\{([a-zA-Z][a-zA-Z0-9_]*)\}/g, (_match, name) => {
    const value = vars?.[name];
    if (value === undefined || value === null) return `{${name}}`;
    return String(value);
  });
}

/**
 * Format a Date into Discord's relative-time markup, `<t:UNIX:R>`. The
 * client renders this as "5 minutes ago" / "in 2 hours" depending on the
 * viewer's locale. Falls back to ISO if `date` is invalid.
 */
export function formatRelativeTimestamp(date) {
  const ts = date instanceof Date ? date.getTime() : new Date(date ?? Date.now()).getTime();
  if (!Number.isFinite(ts)) return '';
  return `<t:${Math.floor(ts / 1000)}:R>`;
}

/**
 * Build the placeholder map used by app-launch alerts. Accepts the same
 * summary shape produced by DAM-11's `summarizeActivity` plus the
 * resolved Discord User / GuildMember / Guild objects.
 *
 * The two `detailsLine` / `stateLine` placeholders include their own
 * leading newline+separator when present, otherwise empty string. This
 * lets templates render `**X**{detailsLine}{stateLine}` without leaving
 * dangling separators when the fields are absent.
 */
export function buildLaunchVars({ summary, user, member, guild, botUser, session }) {
  const startedAtDate =
    session?.startedAt instanceof Date
      ? session.startedAt
      : summary?.startedAt instanceof Date
        ? summary.startedAt
        : new Date();

  const appName = summary?.name ?? '(unknown application)';
  const detailsLine = summary?.details ? `\n> ${summary.details}` : '';
  const stateLine = summary?.state ? `\n> ${summary.state}` : '';

  return {
    username: user?.username ?? 'there',
    displayName: member?.displayName ?? user?.globalName ?? user?.username ?? 'there',
    userId: user?.id ?? '',
    guildName: guild?.name ?? 'this server',
    guildId: guild?.id ?? '',
    appName,
    applicationId: summary?.applicationId ?? '',
    activityType: summary?.type ?? '',
    details: summary?.details ?? '',
    state: summary?.state ?? '',
    detailsLine,
    stateLine,
    url: summary?.url ?? '',
    startedAt: startedAtDate.toISOString(),
    startedAtTimestamp: formatRelativeTimestamp(startedAtDate),
    sessionId: session?.id ? String(session.id) : '',
    botName: botUser?.username ?? 'Monitoring Bot',
  };
}
