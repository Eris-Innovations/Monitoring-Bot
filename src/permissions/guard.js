/**
 * DAM-21: Permission middleware.
 *
 * Single entry point: `runPermissionGuard(command, interaction)`. The
 * interaction handler calls this BEFORE the command's `execute`. If
 * the guard passes, it returns silently (the handler proceeds). If
 * the guard rejects, it throws a `PermissionDeniedError`; the handler
 * catches it and renders an ephemeral embed.
 *
 * The decision matrix (first match wins):
 *
 *   guildOnly && !interaction.inGuild()        → NO_GUILD
 *   level === 'admin' && !inGuild()            → NO_GUILD (admin commands
 *                                                  are always guild-scoped)
 *   level === 'admin':
 *      isGuildOwner && allowOwner              → pass
 *      hasAdministrator                        → pass
 *      memberHasAnyRole(allowedRoles)          → pass
 *      otherwise                               → ADMIN_REQUIRED
 *
 *   level === 'user' && requireSelf:
 *      target user (from the `user` option, if any) must equal invoker
 *                                              → NOT_SELF if mismatch
 *
 *   Anything else passes.
 *
 * Why a single function with branching instead of N small middlewares?
 * Because there are only a handful of policy axes (level, guild, owner,
 * role, self) and the matrix above is the entire policy. Pipeline-style
 * middleware would obscure it without buying anything.
 */

import { config } from '../config/index.js';
import { PermissionDeniedError, PERMISSION_REASONS } from './errors.js';
import {
  hasAdministrator,
  isGuildOwner,
  memberHasAnyRole,
  resolveAllowedRoleIds,
} from './roles.js';

const DEFAULT_PERMISSION = Object.freeze({
  level: 'user',
  guildOnly: true,
  allowOwner: true,
});

/**
 * Merge user-supplied permission descriptor with defaults. Exposed for
 * testing — the guard always uses this internally.
 */
export function normalizePermission(spec) {
  return {
    ...DEFAULT_PERMISSION,
    ...(spec ?? {}),
  };
}

/**
 * Main entry point. Throws `PermissionDeniedError` on rejection;
 * returns silently on pass.
 *
 * `interaction` is a discord.js ChatInputCommandInteraction. The guard
 * only reads from it — never mutates state and never replies. The
 * caller renders any error.
 *
 * `command` is the loaded command module — `{ data, execute, permission }`.
 * `options.allowedRoleIds` lets tests inject the global allowlist
 * without depending on the config singleton; production callers leave
 * it undefined to read from `config.permissions.adminRoleIds`.
 */
export async function runPermissionGuard(command, interaction, { allowedRoleIds } = {}) {
  const spec = normalizePermission(command?.permission);
  const isAdminLevel = spec.level === 'admin';

  // Admin commands are inherently guild-scoped — there's no useful
  // semantic for "admin commands in a DM". Force-treat as guildOnly.
  const requireGuild = isAdminLevel || spec.guildOnly !== false;

  if (requireGuild && !interaction.inGuild?.()) {
    throw new PermissionDeniedError(PERMISSION_REASONS.NO_GUILD);
  }

  // Resolve invoker as a GuildMember when we need it for permission
  // checks. The interaction surface gives us a `.member` that's either
  // a real GuildMember (when the bot has cache) or a partial we can
  // still read permissions/roles from.
  const member = interaction.member ?? null;
  if (isAdminLevel) {
    if (!member) {
      throw new PermissionDeniedError(PERMISSION_REASONS.NO_MEMBER);
    }

    const globalRoleIds = allowedRoleIds ?? config?.permissions?.adminRoleIds ?? [];
    const commandRoleIds = Array.isArray(spec.allowRoles) ? spec.allowRoles : [];
    const allowed = resolveAllowedRoleIds({ globalRoleIds, commandRoleIds });

    const ownerOk = spec.allowOwner !== false && isGuildOwner(member, interaction.guild ?? null);
    const adminOk = hasAdministrator(member);
    const roleOk = memberHasAnyRole(member, allowed);

    if (!ownerOk && !adminOk && !roleOk) {
      throw new PermissionDeniedError(PERMISSION_REASONS.ADMIN_REQUIRED, {
        allowedRoles: allowed,
      });
    }
  }

  // Self-only enforcement for user-tier commands that accept a `user`
  // option but should only ever run against the invoker. The convention
  // is: if the command has a `user` option and `requireSelf: true`,
  // either omit the option or pass yourself. Anything else is rejected.
  if (spec.requireSelf) {
    const userOption = interaction.options?.getUser?.('user', false) ?? null;
    if (userOption && userOption.id !== interaction.user?.id) {
      throw new PermissionDeniedError(PERMISSION_REASONS.NOT_SELF);
    }
  }
}
