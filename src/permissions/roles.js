/**
 * DAM-21: Role-based access helpers.
 *
 * Two access paths to admin commands:
 *
 *   1. Discord native — invoker has the `Administrator` permission.
 *      This is the default for guild owners and any role with the
 *      flag set in role settings. Cannot be removed by us.
 *
 *   2. Role allowlist — operators configure `PERMISSIONS_ADMIN_ROLE_IDS`
 *      (or per-command `allowRoles`) to delegate admin command access
 *      to specific role IDs without granting Discord-wide Administrator.
 *      This is the safer pattern for production servers — moderators
 *      can run /monitor commands without being able to delete channels
 *      or kick members.
 *
 * Helpers below are intentionally pure: they accept already-resolved
 * member + ID lists and return booleans. The guard composes them with
 * permission checks; the renderer attaches the role list to the error
 * for the hint footer.
 */

import { PermissionFlagsBits } from 'discord.js';

/**
 * Pure: does this member have Discord's Administrator permission?
 * Accepts either a GuildMember (with a real PermissionsBitField on
 * `.permissions`) or a permissions snapshot from an interaction's
 * `memberPermissions`. Returns false if we can't tell.
 */
export function hasAdministrator(member) {
  if (!member) return false;
  const perms = member.permissions ?? null;
  if (!perms) return false;
  if (typeof perms.has === 'function') {
    try {
      return perms.has(PermissionFlagsBits.Administrator);
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Pure: is this member the guild's owner? The interaction handler
 * surfaces `guild.ownerId` reliably — we just compare to the
 * member's user ID.
 */
export function isGuildOwner(member, guild) {
  if (!member || !guild) return false;
  const memberId = member.id ?? member.user?.id ?? null;
  if (!memberId) return false;
  return guild.ownerId === memberId;
}

/**
 * Pure: extract the set of role IDs from a member object. Handles
 * both the cached `member.roles.cache` Collection (real GuildMember)
 * and the partial member shape that arrives over the interaction API
 * when the bot doesn't have GUILD_MEMBERS cached (role IDs come as
 * a plain string array on `member.roles`).
 */
export function memberRoleIds(member) {
  if (!member) return [];
  const roles = member.roles;
  if (!roles) return [];
  // Real GuildMember — `.roles.cache` is a discord.js Collection
  // (extends Map). Also accommodates a plain Map for tests.
  if (roles.cache && typeof roles.cache.keys === 'function') {
    try {
      return Array.from(roles.cache.keys());
    } catch {
      // ignore — fall through
    }
  }
  // Plain array shape (raw interaction member).
  if (Array.isArray(roles)) return [...roles];
  // Some discord.js shapes expose a Collection directly on `roles`.
  if (typeof roles.keys === 'function') {
    try {
      return Array.from(roles.keys());
    } catch {
      // ignore
    }
  }
  return [];
}

/**
 * Pure: does any role of `member` appear in `allowedRoleIds`? Empty
 * allowlist → always false (caller decides what to do when no roles
 * are configured; usually that means "rely on Administrator only").
 */
export function memberHasAnyRole(member, allowedRoleIds) {
  if (!Array.isArray(allowedRoleIds) || allowedRoleIds.length === 0) return false;
  const have = new Set(memberRoleIds(member));
  for (const id of allowedRoleIds) {
    if (have.has(id)) return true;
  }
  return false;
}

/**
 * Pure: merge the globally-configured admin role allowlist with a
 * per-command override. Dedups; preserves order (global first, then
 * command-specific). The combined list is what the guard checks
 * against and what the error renderer surfaces in the hint footer.
 */
export function resolveAllowedRoleIds({ globalRoleIds = [], commandRoleIds = [] } = {}) {
  const seen = new Set();
  const out = [];
  for (const list of [globalRoleIds, commandRoleIds]) {
    if (!Array.isArray(list)) continue;
    for (const id of list) {
      if (typeof id !== 'string' || !id) continue;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}
