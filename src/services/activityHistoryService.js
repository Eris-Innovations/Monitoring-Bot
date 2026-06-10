/**
 * DAM-23: Activity History query layer.
 *
 * Reusable read layer for `activity_logs` with:
 *
 *   - Per-user OR guild-wide scope (single optional `discordUserId`)
 *   - `activityType` filter (single type or array)
 *   - Inclusive date range (`since`, `until` — either or both)
 *   - Page-based pagination (`page` + `pageSize`)
 *   - Structured response with the metadata commands need to render
 *     a "Page 2 of 5" footer + nav hints
 *
 * Pure query layer — never touches Discord, never writes. Commands
 * compose this with their own embed-building. The same service is
 * used by `/monitor logs`, `/activity history`, and the
 * `activityReportsService` (which uses the count helpers).
 *
 * Why a class and not a bag of free functions? Because dependency
 * injection — tests pass an in-memory model stub; production uses
 * the real Mongoose model. The class encapsulates the injection
 * point cleanly. The exported `getActivityHistoryService()` returns
 * a singleton wired to the real model.
 */

import { ActivityLog } from '../database/models/index.js';
import { config } from '../config/index.js';
import { logger as defaultLogger } from '../utils/logger.js';

const HARD_PAGE_SIZE_FLOOR = 1;
const HARD_PAGE_SIZE_CEIL = 100;

export class ActivityHistoryService {
  constructor({
    activityLogModel = ActivityLog,
    options = config.activityHistory,
    log = defaultLogger,
  } = {}) {
    this.Model = activityLogModel;
    this.options = options ?? {};
    this.logger = log;
  }

  /**
   * The core query method. All parameters are optional except
   * `guildId` — without it we'd accidentally cross guilds. Returns
   * an envelope object even when there are zero rows (no nulls).
   *
   * Resolution rules:
   *   - `page` is 1-indexed; values < 1 are clamped to 1.
   *   - `pageSize` is clamped to [HARD_PAGE_SIZE_FLOOR, HARD_PAGE_SIZE_CEIL]
   *     and additionally floor-clamped by the configured default when
   *     not supplied.
   *   - `since` / `until` accept Date objects, ISO strings, or epoch
   *     ms numbers; falsy values mean "no bound on that side".
   *   - `type` accepts a string or string[]; an empty array is
   *     equivalent to no filter.
   *   - When sorting, we order by timestamp DESC (newest first) which
   *     matches command-line `tail`-style intuition. Callers wanting
   *     oldest-first pass `sort: 'asc'`.
   *
   * Returns:
   *   {
   *     rows,              // array of plain rows (lean)
   *     total,             // matching count (across all pages)
   *     page,              // 1-indexed page actually returned
   *     pageSize,          // effective page size
   *     totalPages,        // ceil(total / pageSize); 0 when total=0
   *     hasNextPage,
   *     hasPrevPage,
   *     filter,            // echo of the parsed filter for telemetry
   *   }
   */
  async query({
    guildId,
    discordUserId = null,
    type = null,
    since = null,
    until = null,
    page = 1,
    pageSize = null,
    sort = 'desc',
  } = {}) {
    if (!guildId) {
      throw new Error('activityHistoryService.query: guildId is required');
    }
    const sizeDefault = this.options?.defaultPageSize ?? 10;
    const sizeMax = Math.min(this.options?.maxPageSize ?? HARD_PAGE_SIZE_CEIL, HARD_PAGE_SIZE_CEIL);
    const effectivePageSize = clampPageSize(pageSize ?? sizeDefault, sizeMax);
    const safePage = Math.max(1, Math.floor(page) || 1);

    const filter = { guildId };
    if (discordUserId) filter.discordUserId = discordUserId;
    if (type) {
      filter.activityType = Array.isArray(type) ? { $in: type } : type;
    }
    const sinceDate = toDate(since);
    const untilDate = toDate(until);
    if (sinceDate || untilDate) {
      filter.timestamp = {};
      if (sinceDate) filter.timestamp.$gte = sinceDate;
      if (untilDate) filter.timestamp.$lte = untilDate;
    }

    // `countDocuments` is cheaper than scanning when we have the
    // (guildId, timestamp) index. Running it in parallel with the
    // find shaves a round-trip in the happy path.
    const sortDir = sort === 'asc' ? 1 : -1;
    const [total, rows] = await Promise.all([
      this.Model.countDocuments(filter),
      this.Model.find(filter)
        .sort({ timestamp: sortDir })
        .skip((safePage - 1) * effectivePageSize)
        .limit(effectivePageSize)
        .lean(),
    ]);

    const totalPages = total === 0 ? 0 : Math.ceil(total / effectivePageSize);
    // If the caller asked for a page past the end (e.g. they're
    // navigating with stale state), clamp the returned `page` field
    // to the last available page so footers don't display nonsense.
    // We DO NOT re-run the query against the clamped page — the
    // `rows` array is empty in that case and the response reflects
    // it. Pagination clients should compare `page > totalPages` to
    // detect over-shoot.
    const clampedPage = totalPages === 0 ? safePage : Math.min(safePage, totalPages);

    return {
      rows,
      total,
      page: clampedPage,
      pageSize: effectivePageSize,
      totalPages,
      hasNextPage: clampedPage < totalPages,
      hasPrevPage: clampedPage > 1,
      filter: {
        guildId,
        discordUserId,
        type,
        since: sinceDate?.toISOString() ?? null,
        until: untilDate?.toISOString() ?? null,
        sort,
      },
    };
  }

  /**
   * Count-only helper for callers that just need totals (the
   * reports service for "events in window"). Same filter
   * semantics as `query()` but skips the find + skip/limit.
   */
  async count({ guildId, discordUserId = null, type = null, since = null, until = null } = {}) {
    if (!guildId) {
      throw new Error('activityHistoryService.count: guildId is required');
    }
    const filter = { guildId };
    if (discordUserId) filter.discordUserId = discordUserId;
    if (type) filter.activityType = Array.isArray(type) ? { $in: type } : type;
    const sinceDate = toDate(since);
    const untilDate = toDate(until);
    if (sinceDate || untilDate) {
      filter.timestamp = {};
      if (sinceDate) filter.timestamp.$gte = sinceDate;
      if (untilDate) filter.timestamp.$lte = untilDate;
    }
    return this.Model.countDocuments(filter);
  }
}

// ── Pure helpers (exported for tests + commandHelpers consumption) ──────────

/**
 * Coerce one of (Date, ISO string, epoch ms number) into a Date.
 * Returns null for falsy / invalid input. Exposed so commandHelpers
 * can normalize date-option strings consistently.
 */
export function toDate(value) {
  if (!value) return null;
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value : null;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    return new Date(value);
  }
  if (typeof value === 'string') {
    const d = new Date(value);
    return Number.isFinite(d.getTime()) ? d : null;
  }
  return null;
}

/**
 * Build a clean, single-line summary of the active filter for an
 * embed footer. Stable string format so users + tests can rely on it.
 *
 *   "page 2 of 5 · type=idle_timeout · since 2026-06-01"
 */
export function describeFilter({ page, totalPages, type, since, until }) {
  const parts = [];
  if (totalPages > 0) parts.push(`page ${page} of ${totalPages}`);
  if (type) parts.push(`type=${Array.isArray(type) ? type.join('|') : type}`);
  if (since) parts.push(`since ${shortDate(since)}`);
  if (until) parts.push(`until ${shortDate(until)}`);
  return parts.join(' · ');
}

function shortDate(input) {
  const d = toDate(input);
  if (!d) return String(input);
  // YYYY-MM-DD — locale-stable across systems.
  return d.toISOString().slice(0, 10);
}

function clampPageSize(requested, max) {
  const n = Math.floor(Number(requested));
  if (!Number.isFinite(n) || n < HARD_PAGE_SIZE_FLOOR) return HARD_PAGE_SIZE_FLOOR;
  if (n > max) return max;
  return n;
}

// ── singleton ───────────────────────────────────────────────────────────────

let singleton = null;
export function getActivityHistoryService() {
  if (!singleton) singleton = new ActivityHistoryService();
  return singleton;
}
export function resetActivityHistoryServiceSingleton() {
  singleton = null;
}
