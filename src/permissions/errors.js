/**
 * DAM-21: Permission errors + uniform render helpers.
 *
 * The interaction handler catches these and renders the embed shape
 * below. The error class carries enough structured context that the
 * renderer can produce a clear, specific message without the guard
 * having to know about Discord embeds at all — clean separation
 * between policy (guard) and presentation (renderer).
 *
 * Error categories — pick the most specific that applies:
 *
 *   no-guild           — command requires a guild but was invoked in DM
 *   no-member          — could not resolve invoker's guild member object
 *                        (rare; happens when guild members are not cached
 *                        and the fetch fails)
 *   admin-required     — command is `level: 'admin'`, invoker lacks
 *                        Administrator permission, role allowlist, AND
 *                        owner bypass
 *   role-required      — command is gated by an explicit `allowRoles`
 *                        list and invoker doesn't have any of them
 *   not-self           — command requires the invoker to be the subject
 *                        (e.g. /activity optout for another user)
 *   monitoring-required — invoker is not registered in users_monitoring
 *                         and the command requires an existing record
 *
 * Each reason maps to a friendly, action-oriented message body. The
 * renderer also exposes `severity` (info | warning | error) so future
 * surfaces (DMs, webhook mirrors) can theme accordingly.
 */

import { EmbedBuilder } from 'discord.js';

export const PERMISSION_REASONS = Object.freeze({
  NO_GUILD: 'no-guild',
  NO_MEMBER: 'no-member',
  ADMIN_REQUIRED: 'admin-required',
  ROLE_REQUIRED: 'role-required',
  NOT_SELF: 'not-self',
  MONITORING_REQUIRED: 'monitoring-required',
});

const REASON_MESSAGES = Object.freeze({
  [PERMISSION_REASONS.NO_GUILD]: {
    title: 'Server required',
    body: 'This command can only be used inside a server, not in direct messages.',
    severity: 'info',
  },
  [PERMISSION_REASONS.NO_MEMBER]: {
    title: 'Could not verify membership',
    body:
      'I could not look up your member record in this server. Try again — ' +
      'if it persists, an admin may need to re-invite the bot with the ' +
      '`Members` privileged intent.',
    severity: 'warning',
  },
  [PERMISSION_REASONS.ADMIN_REQUIRED]: {
    title: 'Administrator permission required',
    body:
      'This command is restricted to server administrators. Ask a user ' +
      'with the **Administrator** permission to run it, or have them ' +
      "add your role to the bot's allowlist.",
    severity: 'error',
  },
  [PERMISSION_REASONS.ROLE_REQUIRED]: {
    title: 'Allowed role required',
    body:
      'This command requires a specific role that you do not have. ' +
      'Contact a server administrator to request access.',
    severity: 'error',
  },
  [PERMISSION_REASONS.NOT_SELF]: {
    title: 'You can only run this for yourself',
    body:
      'This is a self-service command. Administrators should use the ' +
      '`/monitor` command suite to manage other users.',
    severity: 'warning',
  },
  [PERMISSION_REASONS.MONITORING_REQUIRED]: {
    title: 'Not yet registered',
    body:
      'You are not currently registered for monitoring in this server. ' +
      'Run `/activity optin` first, or ask an administrator to enable ' +
      'monitoring for you.',
    severity: 'info',
  },
});

/**
 * Thrown by the permission guard. Carries the structured reason plus
 * optional context fields that the renderer surfaces in the embed
 * footer (e.g. which role IDs would have granted access).
 */
export class PermissionDeniedError extends Error {
  constructor(reason, context = {}) {
    if (!REASON_MESSAGES[reason]) {
      throw new Error(`PermissionDeniedError: unknown reason "${reason}"`);
    }
    const info = REASON_MESSAGES[reason];
    super(`${info.title}: ${info.body}`);
    this.name = 'PermissionDeniedError';
    this.reason = reason;
    this.title = info.title;
    this.body = info.body;
    this.severity = info.severity;
    this.context = context ?? {};
  }
}

const SEVERITY_COLORS = Object.freeze({
  info: 0x5865f2, // Discord blurple
  warning: 0xfee75c, // Discord yellow
  error: 0xed4245, // Discord red
});

/**
 * Pure: build an ephemeral reply payload for a PermissionDeniedError.
 * The interaction handler decides whether to call `reply` or
 * `followUp` based on the interaction's existing state.
 */
export function renderPermissionDenied(error, { commandName = null } = {}) {
  if (!(error instanceof PermissionDeniedError)) {
    return {
      embeds: [
        new EmbedBuilder()
          .setColor(SEVERITY_COLORS.error)
          .setTitle('Permission check failed')
          .setDescription('An unexpected permission error occurred.'),
      ],
    };
  }
  const embed = new EmbedBuilder()
    .setColor(SEVERITY_COLORS[error.severity] ?? SEVERITY_COLORS.error)
    .setTitle(error.title)
    .setDescription(error.body);

  // Surface a useful hint where we have one. Examples:
  //   - ADMIN_REQUIRED → list the configured allowed roles (without
  //     resolving names; the user can ask an admin what they map to)
  //   - ROLE_REQUIRED → same
  //   - MONITORING_REQUIRED → no extras (the body already tells them
  //     to opt in)
  const hintLines = [];
  if (commandName) hintLines.push(`Command: \`/${commandName}\``);
  if (
    (error.reason === PERMISSION_REASONS.ADMIN_REQUIRED ||
      error.reason === PERMISSION_REASONS.ROLE_REQUIRED) &&
    Array.isArray(error.context.allowedRoles) &&
    error.context.allowedRoles.length > 0
  ) {
    const roles = error.context.allowedRoles
      .slice(0, 5)
      .map((id) => `<@&${id}>`)
      .join(', ');
    const extra =
      error.context.allowedRoles.length > 5
        ? ` (+${error.context.allowedRoles.length - 5} more)`
        : '';
    hintLines.push(`Allowed roles: ${roles}${extra}`);
  }
  if (hintLines.length > 0) {
    embed.setFooter({ text: hintLines.join(' · ') });
  }
  return { embeds: [embed] };
}

/** Helper used by the interaction handler — keeps it dead-simple there. */
export function isPermissionError(err) {
  return err instanceof PermissionDeniedError;
}
