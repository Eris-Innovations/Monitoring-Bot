/**
 * DAM-19 / DAM-20: shared helpers for the admin + user slash command suites.
 *
 * Three concern areas live here:
 *
 *   1. Duration parsing — admins type "30m" / "1h30m" / "60s" in
 *      slash-command options; we convert that to milliseconds with
 *      clear errors on malformed input.
 *
 *   2. Timestamp / duration formatting — Discord-native `<t:UNIX:R>`
 *      relative times for embed bodies + human-readable elapsed
 *      strings for "active for 2h 15m" style fields.
 *
 *   3. UserMonitoring upsert helper — most admin commands need a
 *      doc-by-(guildId, discordUserId), creating one if missing.
 *      Centralising prevents 11 subcommands writing 11 subtly
 *      different upsert paths.
 *
 * All helpers are PURE except `getOrCreateMonitoring`, which writes
 * to Mongo.
 */

import { UserMonitoring } from '../database/models/index.js';
import { EmbedBuilder } from 'discord.js';

// ── Duration parsing ────────────────────────────────────────────────────────

const DURATION_UNITS = Object.freeze({
  ms: 1,
  s: 1_000,
  m: 60_000,
  min: 60_000,
  h: 3_600_000,
  hr: 3_600_000,
  d: 86_400_000,
});

const DURATION_RE = /(\d+(?:\.\d+)?)(ms|min|hr|[smhd])/gi;

/**
 * Parse a duration string into milliseconds.
 *
 * Accepts:
 *   - plain integer/decimal → interpreted as milliseconds
 *   - one or more `<number><unit>` segments, e.g. "1h30m", "15min", "750ms"
 *
 * Returns null on invalid input. Callers convert null into a friendly
 * "couldn't parse `30g`, try `30m`" reply.
 *
 * Examples:
 *   parseDurationMs('30m')       → 1_800_000
 *   parseDurationMs('1h30m')     → 5_400_000
 *   parseDurationMs('500')       → 500
 *   parseDurationMs('1.5h')      → 5_400_000
 *   parseDurationMs('off' / '')  → null
 */
export function parseDurationMs(input) {
  if (input === null || input === undefined) return null;
  const raw = String(input).trim().toLowerCase();
  if (!raw) return null;
  // Plain integer / float → ms.
  if (/^\d+(\.\d+)?$/.test(raw)) {
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
  }
  // Segmented form. Walk all matches; if there's leftover text after
  // matching, it's invalid (catches typos like "30g").
  let total = 0;
  let consumed = 0;
  let m;
  // Reset regex state — DURATION_RE is module-level so it carries
  // lastIndex between calls otherwise.
  DURATION_RE.lastIndex = 0;
  while ((m = DURATION_RE.exec(raw)) !== null) {
    const value = Number(m[1]);
    const unit = DURATION_UNITS[m[2].toLowerCase()];
    if (!Number.isFinite(value) || !unit) return null;
    total += value * unit;
    consumed += m[0].length;
  }
  if (consumed === 0 || consumed !== raw.length) return null;
  return Math.round(total);
}

/**
 * Format a millisecond duration as a human-readable string.
 *   formatDurationHuman(0)              → '0s'
 *   formatDurationHuman(1500)           → '1s'
 *   formatDurationHuman(60_000)         → '1m'
 *   formatDurationHuman(5_400_000)      → '1h 30m'
 *   formatDurationHuman(90_000_000)     → '1d 1h'
 *
 * Always returns the two largest non-zero units (or just one if the
 * value fits) — enough resolution for command summaries without
 * clutter ("1d 0h 23m 15s" is rarely what you want in an embed).
 */
export function formatDurationHuman(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '0s';
  const totalSec = Math.floor(ms / 1000);
  const d = Math.floor(totalSec / 86400);
  const h = Math.floor((totalSec % 86400) / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const parts = [];
  if (d) parts.push(`${d}d`);
  if (h) parts.push(`${h}h`);
  if (m) parts.push(`${m}m`);
  if (s && parts.length < 2) parts.push(`${s}s`);
  if (parts.length === 0) parts.push('0s');
  return parts.slice(0, 2).join(' ');
}

/**
 * Discord relative timestamp markup (`<t:UNIX:R>`). The client renders
 * this as "5 minutes ago" / "in 2 hours" in the viewer's locale.
 * Returns null for non-Date inputs so callers can choose how to render
 * absent values (vs always-emitting an empty timestamp string).
 */
export function toRelativeTimestamp(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return null;
  return `<t:${Math.floor(date.getTime() / 1000)}:R>`;
}

/**
 * Discord absolute short timestamp (`<t:UNIX:f>`). For "last seen at"
 * fields where relative ("5 minutes ago") is less useful than the
 * actual time-of-day.
 */
export function toShortTimestamp(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return null;
  return `<t:${Math.floor(date.getTime() / 1000)}:f>`;
}

// ── Date / window parsing (DAM-23) ──────────────────────────────────────────

/**
 * Parse a slash-command "date" string. Accepts two forms:
 *
 *   - ISO-8601 date / datetime: "2026-06-01", "2026-06-01T12:00:00Z"
 *   - Relative duration: "24h", "7d" — interpreted as "now minus N"
 *
 * The relative form is what operators reach for first ("logs from
 * the last 24 hours") and ISO is the escape hatch for precise
 * bounds. We attempt ISO first because `parseDurationMs("2026")`
 * returns 2026ms (i.e. valid duration parse), which would silently
 * misinterpret a year-as-date as a tiny duration.
 *
 * Returns a Date or null on failure. The reference timestamp `now`
 * is injectable for tests.
 */
export function parseDateOption(input, { now = () => Date.now() } = {}) {
  if (input === null || input === undefined) return null;
  const raw = String(input).trim();
  if (!raw) return null;

  // ISO heuristic: any string containing '-' or 'T' is likely ISO.
  // We don't want to send pure-digit strings like "24" or "1h" into
  // `new Date()` — JS will happily parse "24" as a year.
  const looksIso = /[-T]/.test(raw);
  if (looksIso) {
    const d = new Date(raw);
    if (Number.isFinite(d.getTime())) return d;
    return null;
  }
  // Relative duration → now - duration.
  const ms = parseDurationMs(raw);
  if (ms === null || ms < 0) return null;
  return new Date(now() - ms);
}

/**
 * Parse the (`since`, `until`) pair from a command. Both strings are
 * optional; either can be null/undefined/blank for "no bound". The
 * `since` argument may be a relative duration (interpreted backwards
 * from `now`); `until` may also be relative (also backwards from
 * `now`, useful for "before yesterday" style bounds).
 *
 * Returns:
 *   { since: Date|null, until: Date|null, error: string|null }
 *
 * Where `error` is a user-facing message describing the first parse
 * failure, or null on success. Callers reply with the error and
 * bail.
 *
 *   parseSinceUntilWindow({ since: '24h' })
 *     → { since: now - 24h, until: null, error: null }
 *
 *   parseSinceUntilWindow({ since: '2026-06-01', until: '2026-06-08' })
 *     → { since: 2026-06-01, until: 2026-06-08, error: null }
 *
 *   parseSinceUntilWindow({ since: 'whenever' })
 *     → { since: null, until: null, error: 'Invalid `since`: …' }
 */
export function parseSinceUntilWindow({ since = null, until = null, now = () => Date.now() } = {}) {
  const result = { since: null, until: null, error: null };
  if (since !== null && since !== undefined && String(since).trim() !== '') {
    const d = parseDateOption(since, { now });
    if (!d) {
      result.error =
        `Invalid \`since\` value \`${since}\`. ` +
        'Use a duration like `24h`, `7d`, or an ISO date like `2026-06-01`.';
      return result;
    }
    result.since = d;
  }
  if (until !== null && until !== undefined && String(until).trim() !== '') {
    const d = parseDateOption(until, { now });
    if (!d) {
      result.error =
        `Invalid \`until\` value \`${until}\`. ` +
        'Use a duration like `1h`, or an ISO date like `2026-06-08`.';
      return result;
    }
    result.until = d;
  }
  // Cross-validate: if both supplied, since must be <= until.
  if (result.since && result.until && result.since > result.until) {
    result.error = '`since` must be earlier than `until`.';
    return result;
  }
  return result;
}

// ── UserMonitoring upsert ───────────────────────────────────────────────────

/**
 * Find-or-create a UserMonitoring document. Used by virtually every
 * admin + user command — gives callers a guaranteed record to mutate
 * without each subcommand re-implementing the upsert.
 *
 * `seed` lets callers set defaults that only apply when the record is
 * newly created (the underlying findOneAndUpdate uses $setOnInsert).
 * Common pattern: pass `seed: { username, displayName }` so a
 * /monitor enable for an unregistered user pulls in their identity at
 * the same time.
 */
export async function getOrCreateMonitoring({
  discordUserId,
  guildId,
  seed = {},
  model = UserMonitoring,
}) {
  if (!discordUserId || !guildId) {
    throw new Error('getOrCreateMonitoring: discordUserId and guildId are required');
  }
  const update = {
    $setOnInsert: {
      discordUserId,
      guildId,
      // Sensible defaults for auto-registration from a slash command:
      // `monitoringEnabled` defaults to TRUE because the explicit
      // intent of `/monitor enable @user` is "I want to monitor this
      // person". For `/activity optin` the same default applies.
      monitoringEnabled: true,
      monitoringLevel: 'medium',
      autoRegistered: true,
      ...seed,
    },
  };
  const doc = await model.findOneAndUpdate({ discordUserId, guildId }, update, {
    new: true,
    upsert: true,
    setDefaultsOnInsert: true,
  });
  return doc;
}

// ── Reply helpers ───────────────────────────────────────────────────────────

const COLOR_BY_LEVEL = Object.freeze({
  info: 0x5865f2,
  success: 0x57f287,
  warning: 0xfee75c,
  error: 0xed4245,
});

/**
 * Build a small consistent embed for command responses. Most commands
 * surface a one-or-two-line summary; an embed gives admins a clean
 * visual signal of success/failure without us having to compose
 * markdown by hand.
 */
export function buildResponseEmbed({ level = 'info', title, description, fields = [], footer }) {
  const embed = new EmbedBuilder()
    .setColor(COLOR_BY_LEVEL[level] ?? COLOR_BY_LEVEL.info)
    .setTitle(title)
    .setDescription(description ?? null);
  if (Array.isArray(fields) && fields.length > 0) {
    embed.addFields(
      fields
        .filter((f) => f && f.name && (f.value ?? '') !== '')
        .map((f) => ({ name: f.name, value: String(f.value), inline: f.inline ?? false })),
    );
  }
  if (footer) embed.setFooter({ text: footer });
  return embed;
}

/**
 * Lightweight wrapper around `interaction.reply` that supplies an
 * embed and the ephemeral flag with one call. Most admin/user
 * command replies should be ephemeral by default — the channel
 * doesn't need to see every `/monitor status` lookup.
 */
export async function replyEmbed(interaction, embedOrOpts, { ephemeral = true } = {}) {
  const embed = embedOrOpts instanceof EmbedBuilder ? embedOrOpts : buildResponseEmbed(embedOrOpts);
  const payload = { embeds: [embed] };
  if (ephemeral) {
    // discord.js v14: `flags: MessageFlags.Ephemeral` is the new shape,
    // but `ephemeral: true` still works and is the path our existing
    // command files use (see ping.js / checkin.js). Keep consistent.
    payload.ephemeral = true;
  }
  if (interaction.deferred || interaction.replied) {
    await interaction.followUp(payload);
  } else {
    await interaction.reply(payload);
  }
}
