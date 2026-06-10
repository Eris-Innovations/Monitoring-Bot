/**
 * DAM-16: Template registry for presence status alerts.
 *
 * Four target statuses → four channel templates → four DM templates,
 * keyed by the status the user just transitioned TO. The DM variant
 * is opt-in (`notificationPreferences.presenceAlerts.dmEnabled`) and
 * reads as a self-confirmation ("we noticed you went offline"); the
 * channel variant is a third-person announcement for observers.
 *
 * All templates use the same placeholder vocabulary so admins can
 * customize one set of vars and tune all variants. See
 * `buildStatusVars` for the placeholder map.
 */

export const TEMPLATE_KEYS = Object.freeze({
  STATUS_ONLINE_CHANNEL: 'statusOnlineChannel',
  STATUS_ONLINE_DM: 'statusOnlineDm',
  STATUS_OFFLINE_CHANNEL: 'statusOfflineChannel',
  STATUS_OFFLINE_DM: 'statusOfflineDm',
  STATUS_IDLE_CHANNEL: 'statusIdleChannel',
  STATUS_IDLE_DM: 'statusIdleDm',
  STATUS_DND_CHANNEL: 'statusDndChannel',
  STATUS_DND_DM: 'statusDndDm',
});

// Default templates. The `{awayLine}` placeholder includes its own
// leading separator when relevant (e.g. "after 2h offline"), or an
// empty string when the previous status was unknown — same trick we
// use in alertTemplates to avoid dangling separators.
const DEFAULT_TEMPLATES = {
  [TEMPLATE_KEYS.STATUS_ONLINE_CHANNEL]: {
    title: '🟢 Back online',
    body: '**{displayName}** is back online in **{guildName}**{awayLine}.',
    footer: 'Returned {currentAtTimestamp}',
  },
  [TEMPLATE_KEYS.STATUS_ONLINE_DM]: {
    title: '🟢 Welcome back',
    body:
      "Hi {username}, we've recorded you as online in **{guildName}** " +
      'at {currentAtTimestamp}{awayLine}. You can manage these DMs in ' +
      'your notification preferences.',
    footer: 'Monitored by {botName}',
  },
  [TEMPLATE_KEYS.STATUS_OFFLINE_CHANNEL]: {
    title: '🔴 Now offline',
    body: '**{displayName}** went offline in **{guildName}**{sessionLine}.',
    footer: 'Last seen {currentAtTimestamp}',
  },
  [TEMPLATE_KEYS.STATUS_OFFLINE_DM]: {
    title: '🔴 Marked offline',
    body:
      "Hi {username}, we've recorded you as offline in **{guildName}** " +
      'at {currentAtTimestamp}{sessionLine}.',
    footer: 'Monitored by {botName}',
  },
  [TEMPLATE_KEYS.STATUS_IDLE_CHANNEL]: {
    title: '🟡 Now idle',
    body: '**{displayName}** is idle in **{guildName}**.',
    footer: 'Detected {currentAtTimestamp}',
  },
  [TEMPLATE_KEYS.STATUS_IDLE_DM]: {
    title: '🟡 Marked idle',
    body:
      "Hi {username}, we've noticed you've been inactive in **{guildName}** " +
      'and marked you as idle at {currentAtTimestamp}.',
    footer: 'Monitored by {botName}',
  },
  [TEMPLATE_KEYS.STATUS_DND_CHANNEL]: {
    title: '🌙 Do not disturb',
    body: '**{displayName}** switched to do-not-disturb in **{guildName}**.',
    footer: 'Effective {currentAtTimestamp}',
  },
  [TEMPLATE_KEYS.STATUS_DND_DM]: {
    title: '🌙 Do not disturb enabled',
    body:
      "Hi {username}, we've recorded you as do-not-disturb in **{guildName}** " +
      'at {currentAtTimestamp}.',
    footer: 'Monitored by {botName}',
  },
};

// Map (status, surface) → template key for buildMessage lookups.
const TEMPLATE_KEY_BY_STATUS_SURFACE = Object.freeze({
  online: {
    channel: TEMPLATE_KEYS.STATUS_ONLINE_CHANNEL,
    dm: TEMPLATE_KEYS.STATUS_ONLINE_DM,
  },
  offline: {
    channel: TEMPLATE_KEYS.STATUS_OFFLINE_CHANNEL,
    dm: TEMPLATE_KEYS.STATUS_OFFLINE_DM,
  },
  idle: {
    channel: TEMPLATE_KEYS.STATUS_IDLE_CHANNEL,
    dm: TEMPLATE_KEYS.STATUS_IDLE_DM,
  },
  dnd: {
    channel: TEMPLATE_KEYS.STATUS_DND_CHANNEL,
    dm: TEMPLATE_KEYS.STATUS_DND_DM,
  },
});

export function templateKeyFor(status, surface) {
  return TEMPLATE_KEY_BY_STATUS_SURFACE[status]?.[surface] ?? null;
}

// Env override map. Format: PRESENCE_ALERT_<STATUS>_<SURFACE>_<FIELD>
// e.g. PRESENCE_ALERT_ONLINE_CHANNEL_TITLE. Built dynamically so adding
// a new status / field doesn't require touching this object.
function envKeyFor(templateKey, field) {
  // STATUS_ONLINE_CHANNEL → ['STATUS', 'ONLINE', 'CHANNEL']
  // STATUS_ONLINE_DM      → ['STATUS', 'ONLINE', 'DM']
  // We strip the 'STATUS' prefix and uppercase-snake the rest.
  const parts = templateKey
    .replace(/([A-Z])/g, '_$1')
    .toUpperCase()
    .split('_')
    .filter(Boolean);
  // ['STATUS', 'ONLINE', 'CHANNEL'] → 'PRESENCE_ALERT_ONLINE_CHANNEL_<FIELD>'
  const tail = parts.slice(1).join('_');
  return `PRESENCE_ALERT_${tail}_${field.toUpperCase()}`;
}

function pickEnvTemplate(envKey, fallback) {
  const value = process.env[envKey];
  if (value === undefined || value === '') return fallback;
  return value;
}

/**
 * DAM-19: map (templateKey, field) → guild-settings field name. Only
 * channel-surface overrides are exposed via `/monitor setmessage` in
 * v1 — DM-surface templates remain env-only because DMs are by far
 * the less customized surface and doubling the schema width isn't
 * justified yet.
 *
 * Returns null when the (templateKey, field) pair has no
 * guild-settings equivalent — caller treats null as "no override
 * available, fall back to env".
 */
function guildSettingsFieldFor(templateKey, field) {
  // Only `body` and `title` are exposed for channel-surface keys.
  // Mapping mirrors the GuildSettings.PRESENCE_STATUS_TEMPLATE_FIELDS list.
  if (field !== 'title' && field !== 'body') return null;
  const map = {
    [TEMPLATE_KEYS.STATUS_ONLINE_CHANNEL]:
      field === 'title' ? 'onlineChannelTitle' : 'onlineChannelBody',
    [TEMPLATE_KEYS.STATUS_OFFLINE_CHANNEL]:
      field === 'title' ? 'offlineChannelTitle' : 'offlineChannelBody',
    [TEMPLATE_KEYS.STATUS_IDLE_CHANNEL]: field === 'title' ? 'idleChannelTitle' : 'idleChannelBody',
    [TEMPLATE_KEYS.STATUS_DND_CHANNEL]: field === 'title' ? 'dndChannelTitle' : 'dndChannelBody',
  };
  return map[templateKey] ?? null;
}

/**
 * Resolves the active template. Precedence (first non-empty wins):
 *   1. `overrides` — pre-resolved per-guild values from
 *      `guild_settings.templates.presenceStatus` (DAM-19)
 *   2. Environment variable
 *   3. Built-in default
 *
 * Returns a shallow-cloned `{ title, body, footer }`. Throws on
 * unknown key so a misconfigured caller fails loudly.
 *
 * `overrides` is the raw guild-settings `templates.presenceStatus`
 * subdocument; we look up the field name from the (key, field) map.
 */
export function getTemplate(key, { overrides = null } = {}) {
  const base = DEFAULT_TEMPLATES[key];
  if (!base) throw new Error(`Unknown presence alert template: ${key}`);
  const pick = (field, fallback) => {
    const guildField = guildSettingsFieldFor(key, field);
    if (guildField) {
      const o = overrides?.[guildField];
      if (typeof o === 'string' && o.length > 0) return o;
    }
    return pickEnvTemplate(envKeyFor(key, field), fallback);
  };
  return {
    title: pick('title', base.title),
    body: pick('body', base.body),
    footer: pick('footer', base.footer),
  };
}

/**
 * Substitute `{placeholder}` tokens in `text` using `vars`. Unknown
 * placeholders are left intact so misconfigured templates don't
 * silently swallow text. Identical behavior to
 * alertTemplates.renderTemplate (intentional: one mental model for
 * template debugging across the whole notifications subsystem).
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
 * Discord `<t:UNIX:R>` relative-time marker. Identical to
 * alertTemplates' helper — kept here as a local copy so this module
 * has no service-layer imports (notifications-types can pull straight
 * from it without circular concerns).
 */
export function formatRelativeTimestamp(date) {
  const ts = date instanceof Date ? date.getTime() : new Date(date ?? Date.now()).getTime();
  if (!Number.isFinite(ts)) return '';
  return `<t:${Math.floor(ts / 1000)}:R>`;
}

/**
 * Pure: format `ms` as a compact human string ("2h 3m", "45s",
 * "3d 4h"). Used for `{awayDuration}` / `{sessionDuration}` placeholders.
 * Negative / zero / non-finite → null (templates render literal placeholder).
 */
export function formatAwayDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const totalSec = Math.floor(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.floor(totalSec / 60);
  if (totalMin < 60) return `${totalMin}m`;
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  if (hours < 24) return mins ? `${hours}h ${mins}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours ? `${days}d ${remHours}h` : `${days}d`;
}

/**
 * Build the placeholder map used by every presence status alert
 * template. Computes `awayLine` / `sessionLine` with embedded
 * separators (same trick as buildLaunchVars in alertTemplates) so
 * templates can drop them in without dangling text when the
 * corresponding duration is unknown.
 *
 * Inputs:
 *   - transition  : the PresenceTracker transition (has previousStatus,
 *                   currentStatus, timestamp, discordUserId, guildId)
 *   - user        : Discord User-like (.username, .globalName, .id)
 *   - member      : Discord GuildMember-like (.displayName)
 *   - guild       : Discord Guild-like (.name, .id)
 *   - botUser     : client.user — for {botName}
 *   - monitoring  : optional users_monitoring document. Provides
 *                   lastOfflineAt / lastOnlineAt / lastStatusChangeAt
 *                   that feed the duration placeholders.
 */
export function buildStatusVars({ transition, user, member, guild, botUser, monitoring }) {
  const now = transition?.timestamp instanceof Date ? transition.timestamp : new Date();

  // Time-away calculation:
  //   - For "online return"  → ms since lastOfflineAt OR lastStatusChangeAt
  //   - For "offline"        → ms since lastOnlineAt (session length)
  //   - For idle / dnd       → ms since lastStatusChangeAt (time in prev status)
  //
  // When we can't compute (missing monitoring doc, or going from
  // "unknown" status), the corresponding placeholders render empty.
  const target = transition?.currentStatus ?? null;
  let durationMs = null;
  if (monitoring) {
    if (target === 'online' && monitoring.lastOfflineAt) {
      durationMs = now.getTime() - new Date(monitoring.lastOfflineAt).getTime();
    } else if (target === 'offline' && monitoring.lastOnlineAt) {
      durationMs = now.getTime() - new Date(monitoring.lastOnlineAt).getTime();
    } else if (monitoring.lastStatusChangeAt) {
      durationMs = now.getTime() - new Date(monitoring.lastStatusChangeAt).getTime();
    }
  }
  const durationStr = formatAwayDuration(durationMs);

  // `awayLine` is for online-return templates ("after 2h offline").
  // `sessionLine` is for offline templates ("after 45m online").
  // Both render empty when durationStr is null so templates stay clean.
  const awayLine = target === 'online' && durationStr ? ` after ${durationStr} away` : '';
  const sessionLine =
    target === 'offline' && durationStr ? ` (session length: ${durationStr})` : '';

  return {
    username: user?.username ?? 'there',
    displayName: member?.displayName ?? user?.globalName ?? user?.username ?? 'there',
    userId: user?.id ?? '',
    guildName: guild?.name ?? 'this server',
    guildId: guild?.id ?? '',
    previousStatus: transition?.previousStatus ?? 'unknown',
    currentStatus: transition?.currentStatus ?? 'unknown',
    awayDuration: durationStr ?? '',
    awayDurationMs: durationMs ?? 0,
    sessionDuration: durationStr ?? '',
    sessionDurationMs: durationMs ?? 0,
    awayLine,
    sessionLine,
    currentAt: now.toISOString(),
    currentAtTimestamp: formatRelativeTimestamp(now),
    botName: botUser?.username ?? 'Monitoring Bot',
  };
}
