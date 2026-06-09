export const TEMPLATE_KEYS = Object.freeze({
  IDLE_REMINDER: 'idleReminder',
});

const DEFAULT_TEMPLATES = {
  [TEMPLATE_KEYS.IDLE_REMINDER]: {
    title: 'Idle reminder',
    body:
      "Hi {username}, you've been idle on **{guildName}** for about {idleDuration} " +
      '(threshold: {timeoutDuration}). Just a friendly nudge in case you stepped away — ' +
      'set your status back to online when you return.',
    footer: 'Monitored by FiminiCo Monitoring Bot',
  },
};

function pickEnvTemplate(envKey, fallback) {
  const value = process.env[envKey];
  if (value === undefined || value === '') return fallback;
  return value;
}

/**
 * Resolves the active template, applying env-var overrides where present.
 * Pure: takes process.env via closure but returns a plain object.
 */
export function getTemplate(key = TEMPLATE_KEYS.IDLE_REMINDER) {
  const base = DEFAULT_TEMPLATES[key];
  if (!base) throw new Error(`Unknown reminder template: ${key}`);

  if (key === TEMPLATE_KEYS.IDLE_REMINDER) {
    return {
      title: pickEnvTemplate('REMINDER_IDLE_TITLE', base.title),
      body: pickEnvTemplate('REMINDER_IDLE_BODY', base.body),
      footer: pickEnvTemplate('REMINDER_IDLE_FOOTER', base.footer),
    };
  }
  return { ...base };
}

/**
 * Substitutes `{placeholder}` tokens in `text` using `vars`. Unknown placeholders
 * are left as-is so misconfigured templates don't silently swallow text.
 */
export function renderTemplate(text, vars) {
  if (typeof text !== 'string') return text;
  return text.replace(/\{([a-zA-Z][a-zA-Z0-9_]*)\}/g, (_match, name) => {
    const value = vars?.[name];
    if (value === undefined || value === null) return `{${name}}`;
    return String(value);
  });
}

const SECOND_MS = 1000;
const MINUTE_MS = 60 * SECOND_MS;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** Returns "5 seconds" / "12 minutes" / "3 hours" / "2 days" style strings. */
export function formatDuration(ms) {
  const value = Math.max(0, Number(ms) || 0);
  if (value < MINUTE_MS) {
    const s = Math.max(1, Math.round(value / SECOND_MS));
    return `${s} second${s === 1 ? '' : 's'}`;
  }
  if (value < HOUR_MS) {
    const m = Math.round(value / MINUTE_MS);
    return `${m} minute${m === 1 ? '' : 's'}`;
  }
  if (value < DAY_MS) {
    const h = Math.round(value / HOUR_MS);
    return `${h} hour${h === 1 ? '' : 's'}`;
  }
  const d = Math.round(value / DAY_MS);
  return `${d} day${d === 1 ? '' : 's'}`;
}

/** Builds the placeholder map used by idle reminder DMs. */
export function buildIdleReminderVars({
  user,
  member,
  guild,
  timeoutMs,
  idleSince,
  firedAt,
  botUser,
  reminderCount,
  maxReminders,
}) {
  const firedAtDate = firedAt instanceof Date ? firedAt : new Date(firedAt ?? Date.now());
  const idleSinceDate =
    idleSince instanceof Date ? idleSince : idleSince ? new Date(idleSince) : firedAtDate;
  const idleForMs = Math.max(0, firedAtDate.getTime() - idleSinceDate.getTime());
  const firedUnix = Math.floor(firedAtDate.getTime() / 1000);

  const safeReminderCount = Number.isFinite(reminderCount) && reminderCount > 0 ? reminderCount : 1;
  const safeMaxReminders = Number.isFinite(maxReminders) && maxReminders > 0 ? maxReminders : 1;

  return {
    username: user?.username ?? 'there',
    displayName: member?.displayName ?? user?.globalName ?? user?.username ?? 'there',
    userId: user?.id ?? '',
    guildName: guild?.name ?? 'this server',
    guildId: guild?.id ?? '',
    idleDuration: formatDuration(idleForMs),
    idleDurationMs: idleForMs,
    timeoutDuration: formatDuration(timeoutMs ?? 0),
    timeoutMs: timeoutMs ?? 0,
    firedAt: firedAtDate.toISOString(),
    firedAtTimestamp: `<t:${firedUnix}:R>`,
    botName: botUser?.username ?? 'Monitoring Bot',
    reminderCount: safeReminderCount,
    maxReminders: safeMaxReminders,
  };
}
