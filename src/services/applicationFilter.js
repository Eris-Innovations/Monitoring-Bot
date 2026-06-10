import { config } from '../config/index.js';

/**
 * DAM-13: Application-level filter applied to activity summaries.
 *
 * Sits between the DAM-11 type filter (`trackPlaying`/`trackStreaming`/...)
 * and persistence. The DAM-11 filter decides WHICH CATEGORIES to admit;
 * this filter decides WHICH SPECIFIC APPS within those categories.
 *
 * Four modes:
 *   - 'all'        — monitor-all-apps (default). Everything passes.
 *   - 'game-only'  — only PLAYING activities with a Discord-registered
 *                    applicationId. Filters out custom "Playing X" status
 *                    text (no applicationId) and all non-PLAYING types.
 *   - 'allowlist'  — only apps in the allowlist pass.
 *   - 'blocklist'  — all apps EXCEPT those in the blocklist pass.
 *
 * Entries in allowlist/blocklist match (case-insensitively) against:
 *   - the activity summary's `applicationId`
 *   - the activity summary's `name`
 *   - the activity summary's `key` (e.g. `app:401518684763586560` or
 *     `playing:Visual Studio Code`)
 *
 * The filter is PURE — no I/O, no side effects. Compile it once at
 * service-startup time and reuse the loaded shape on every call.
 */

export const APP_FILTER_MODES = Object.freeze(['all', 'game-only', 'allowlist', 'blocklist']);

/**
 * Normalize an entry to its canonical comparable form. Used for both the
 * load step (so the precomputed Set is in canonical form) and the lookup
 * step (so summary fields can be canonicalized on the way in).
 */
export function normalizeFilterEntry(value) {
  if (value === null || value === undefined) return null;
  const str = String(value).trim();
  return str ? str.toLowerCase() : null;
}

/**
 * Compile a raw options object (from `config.appFilter` or test fixtures)
 * into the loaded filter shape. Invalid modes fall back to 'all'. List
 * entries are normalized and de-duplicated into Sets for O(1) lookup.
 */
export function loadFilterFromOptions(options = {}) {
  const mode = APP_FILTER_MODES.includes(options.mode) ? options.mode : 'all';
  const allowlist = new Set();
  for (const entry of options.allowlist ?? []) {
    const norm = normalizeFilterEntry(entry);
    if (norm) allowlist.add(norm);
  }
  const blocklist = new Set();
  for (const entry of options.blocklist ?? []) {
    const norm = normalizeFilterEntry(entry);
    if (norm) blocklist.add(norm);
  }
  return { mode, allowlist, blocklist };
}

/**
 * Returns true iff ANY of the summary's identifiers (id / name / key)
 * appear in the given Set. We try all three rather than picking one so
 * users can list apps however they prefer.
 */
function matchesList(summary, listSet) {
  if (listSet.size === 0) return false;
  const candidates = [
    normalizeFilterEntry(summary.applicationId),
    normalizeFilterEntry(summary.name),
    normalizeFilterEntry(summary.key),
  ];
  for (const candidate of candidates) {
    if (candidate && listSet.has(candidate)) return true;
  }
  return false;
}

/**
 * Decide whether this activity summary passes the filter. The summary
 * shape is the same one produced by `summarizeActivity` in DAM-11.
 *
 * Mode-by-mode logic:
 *   - 'all'        → always true
 *   - 'game-only'  → summary.type === 'playing' AND summary.applicationId
 *                    is not null/undefined (Discord-registered games)
 *   - 'allowlist'  → matchesList(summary, allowlist)
 *                    NOTE: an empty allowlist means NOTHING passes (correct
 *                    by definition — "allow only these specific apps")
 *   - 'blocklist'  → !matchesList(summary, blocklist)
 *                    NOTE: an empty blocklist is equivalent to 'all'
 */
export function isApplicationAllowed(summary, filter) {
  if (!summary) return false;
  switch (filter.mode) {
    case 'all':
      return true;
    case 'game-only':
      // `summarizeActivity` normalizes applicationId to either a non-empty
      // string or null — strict equality is safe here.
      return summary.type === 'playing' && summary.applicationId !== null;
    case 'allowlist':
      return matchesList(summary, filter.allowlist);
    case 'blocklist':
      return !matchesList(summary, filter.blocklist);
    default:
      // Defensive: an unknown mode should not silently drop everything.
      // loadFilterFromOptions guarantees this branch is unreachable, but
      // a hand-constructed filter could land here.
      return true;
  }
}

/** Convenience: a singleton compiled from `config.appFilter`. */
let defaultFilter = null;
export function getApplicationFilter() {
  if (!defaultFilter) defaultFilter = loadFilterFromOptions(config.appFilter);
  return defaultFilter;
}
export function resetApplicationFilterSingleton() {
  defaultFilter = null;
}
