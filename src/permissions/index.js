/**
 * DAM-21: Public entry point for the permissions module.
 *
 * Re-exports the guard, error class + renderer, and role helpers so
 * consumers can `import { runPermissionGuard, ... } from '../permissions/'`
 * without reaching into the submodule files.
 */

export {
  PermissionDeniedError,
  PERMISSION_REASONS,
  renderPermissionDenied,
  isPermissionError,
} from './errors.js';

export {
  hasAdministrator,
  isGuildOwner,
  memberHasAnyRole,
  memberRoleIds,
  resolveAllowedRoleIds,
} from './roles.js';

export { runPermissionGuard, normalizePermission } from './guard.js';
