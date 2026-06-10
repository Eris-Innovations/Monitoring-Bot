/**
 * DAM-21 permission framework tests.
 *
 * Three concern areas:
 *
 *   1. Pure roles helpers — hasAdministrator, isGuildOwner,
 *      memberRoleIds, memberHasAnyRole, resolveAllowedRoleIds.
 *   2. PermissionDeniedError + renderPermissionDenied — error shape
 *      + embed render for every reason; hint footer surfacing.
 *   3. runPermissionGuard — full decision matrix:
 *        - admin pass (Administrator perm)
 *        - admin pass (owner bypass)
 *        - admin pass (role allowlist)
 *        - admin reject (no perm + not owner + no role)
 *        - admin reject (DM invocation)
 *        - user pass (default + requireSelf with self target)
 *        - user reject (requireSelf with other target)
 *        - guildOnly reject (DM invocation)
 *
 * No Mongo — the permissions module is pure (reads config + the
 * interaction surface) so there's nothing to persist.
 */

import { PermissionFlagsBits } from 'discord.js';
import {
  PERMISSION_REASONS,
  PermissionDeniedError,
  hasAdministrator,
  isGuildOwner,
  isPermissionError,
  memberHasAnyRole,
  memberRoleIds,
  normalizePermission,
  renderPermissionDenied,
  resolveAllowedRoleIds,
  runPermissionGuard,
} from '../src/permissions/index.js';
import { logger } from '../src/utils/logger.js';

let passed = 0;
let failed = 0;
function check(label, ok, details) {
  if (ok) {
    passed += 1;
    logger.info(`  PASS  ${label}`);
  } else {
    failed += 1;
    logger.error(`  FAIL  ${label}`, details);
  }
}

// ── Fakes ────────────────────────────────────────────────────────────────────

function makeBits(flags) {
  // Minimal stand-in for PermissionsBitField: `.has(flag)` returns
  // true iff flag is present in the flags set. The guard only
  // touches `.has`, so a Set + closure suffices.
  const set = new Set(Array.isArray(flags) ? flags : [flags]);
  return {
    has: (f) => set.has(f),
  };
}

function makeMember({ id, isAdmin = false, roleIds = [] }) {
  return {
    id,
    permissions: isAdmin ? makeBits(PermissionFlagsBits.Administrator) : makeBits([]),
    roles: {
      cache: new Map(roleIds.map((rid) => [rid, { id: rid }])),
    },
  };
}

function makeGuild({ id, ownerId }) {
  return { id, ownerId };
}

function makeInteraction({
  inGuild = true,
  guild = null,
  member = null,
  user = { id: 'invoker' },
  targetUser = null,
} = {}) {
  return {
    inGuild: () => inGuild,
    guild,
    member,
    user,
    options: {
      getUser: (name, _required) => (name === 'user' ? targetUser : null),
    },
  };
}

// ── 1. Pure role helpers ─────────────────────────────────────────────────────

function testRoles() {
  logger.info('— roles: hasAdministrator');
  check('null member → false', hasAdministrator(null) === false);
  check('member without perms → false', hasAdministrator({ permissions: null }) === false);
  check(
    'member with Administrator flag → true',
    hasAdministrator({ permissions: makeBits(PermissionFlagsBits.Administrator) }) === true,
  );
  check(
    'member without Administrator → false',
    hasAdministrator({ permissions: makeBits(PermissionFlagsBits.SendMessages) }) === false,
  );
  check(
    'member with broken perms.has → false (no throw)',
    hasAdministrator({
      permissions: {
        has: () => {
          throw new Error('boom');
        },
      },
    }) === false,
  );

  logger.info('— roles: isGuildOwner');
  check('null member → false', isGuildOwner(null, makeGuild({ id: 'g', ownerId: 'x' })) === false);
  check(
    'matching id → true',
    isGuildOwner({ id: 'u1' }, makeGuild({ id: 'g', ownerId: 'u1' })) === true,
  );
  check(
    'matching via .user.id → true',
    isGuildOwner({ user: { id: 'u1' } }, makeGuild({ id: 'g', ownerId: 'u1' })) === true,
  );
  check(
    'mismatch → false',
    isGuildOwner({ id: 'u2' }, makeGuild({ id: 'g', ownerId: 'u1' })) === false,
  );
  check('no guild → false', isGuildOwner({ id: 'u1' }, null) === false);

  logger.info('— roles: memberRoleIds');
  check('null member → []', Array.isArray(memberRoleIds(null)) && memberRoleIds(null).length === 0);
  check(
    'GuildMember .roles.cache shape',
    JSON.stringify(memberRoleIds(makeMember({ id: 'u', roleIds: ['a', 'b'] }))) ===
      JSON.stringify(['a', 'b']),
  );
  check(
    'raw .roles array shape',
    JSON.stringify(memberRoleIds({ roles: ['a', 'b'] })) === JSON.stringify(['a', 'b']),
  );

  logger.info('— roles: memberHasAnyRole');
  const m = makeMember({ id: 'u', roleIds: ['mod', 'beta'] });
  check('empty allowlist → false', memberHasAnyRole(m, []) === false);
  check('non-array allowlist → false', memberHasAnyRole(m, null) === false);
  check('match → true', memberHasAnyRole(m, ['admin', 'mod']) === true);
  check('no match → false', memberHasAnyRole(m, ['admin', 'staff']) === false);

  logger.info('— roles: resolveAllowedRoleIds');
  check(
    'merges and dedups',
    JSON.stringify(
      resolveAllowedRoleIds({ globalRoleIds: ['a', 'b'], commandRoleIds: ['b', 'c'] }),
    ) === JSON.stringify(['a', 'b', 'c']),
  );
  check(
    'drops empty values',
    JSON.stringify(resolveAllowedRoleIds({ globalRoleIds: ['', 'a', null] })) ===
      JSON.stringify(['a']),
  );
  check('empty input → []', resolveAllowedRoleIds({}).length === 0);
}

// ── 2. Errors + render ───────────────────────────────────────────────────────

function testErrors() {
  logger.info('— errors: PermissionDeniedError');
  const e = new PermissionDeniedError(PERMISSION_REASONS.ADMIN_REQUIRED, {
    allowedRoles: ['r1', 'r2'],
  });
  check('reason set', e.reason === 'admin-required');
  check('severity=error', e.severity === 'error');
  check('title set', e.title === 'Administrator permission required');
  check('body non-empty', typeof e.body === 'string' && e.body.length > 10);
  check('context.allowedRoles preserved', JSON.stringify(e.context.allowedRoles) === '["r1","r2"]');
  check('is Error', e instanceof Error);
  check('is PermissionDeniedError', e instanceof PermissionDeniedError);
  check('isPermissionError() true for instance', isPermissionError(e) === true);
  check('isPermissionError() false for vanilla Error', isPermissionError(new Error('x')) === false);

  let threw = false;
  try {
    // eslint-disable-next-line no-new
    new PermissionDeniedError('not-a-real-reason');
  } catch (err) {
    threw = err.message.includes('unknown reason');
  }
  check('unknown reason throws', threw === true);

  logger.info('— errors: renderPermissionDenied');
  const payload = renderPermissionDenied(e, { commandName: 'monitor' });
  check('returns { embeds: [...] }', Array.isArray(payload.embeds) && payload.embeds.length === 1);
  const embedData = payload.embeds[0].data;
  check('embed title set', embedData?.title === 'Administrator permission required');
  check('embed color red (severity=error)', embedData?.color === 0xed4245);
  check('embed footer mentions command', embedData?.footer?.text?.includes('/monitor') === true);
  check(
    'embed footer surfaces allowed roles',
    embedData?.footer?.text?.includes('<@&r1>') === true &&
      embedData?.footer?.text?.includes('<@&r2>') === true,
  );

  // NO_GUILD has no allowedRoles context → no allowed-roles segment.
  const ng = new PermissionDeniedError(PERMISSION_REASONS.NO_GUILD);
  const ngPayload = renderPermissionDenied(ng);
  check(
    'NO_GUILD embed severity info color (blurple)',
    ngPayload.embeds[0].data?.color === 0x5865f2,
  );
  check(
    'NO_GUILD embed has no allowed-roles footer segment',
    !ngPayload.embeds[0].data?.footer?.text?.includes('Allowed roles'),
  );

  // Non-permission error falls through to a generic embed (defensive).
  const generic = renderPermissionDenied(new Error('boom'));
  check(
    'unknown error type → generic embed',
    generic.embeds[0].data?.title === 'Permission check failed',
  );
}

// ── 3. Guard ─────────────────────────────────────────────────────────────────

async function expectThrow(label, fn, expectedReason) {
  let caught = null;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  if (!caught) {
    check(label, false, 'expected throw');
    return;
  }
  if (!(caught instanceof PermissionDeniedError)) {
    check(label, false, `expected PermissionDeniedError, got ${caught?.name}`);
    return;
  }
  check(label, caught.reason === expectedReason, `expected ${expectedReason}, got ${caught.reason}`);
}

async function expectPass(label, fn) {
  let caught = null;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  check(label, !caught, caught?.message ?? null);
}

async function testGuard() {
  logger.info('— guard: normalizePermission defaults');
  const norm = normalizePermission({});
  check('default level=user', norm.level === 'user');
  check('default guildOnly=true', norm.guildOnly === true);
  check('default allowOwner=true', norm.allowOwner === true);
  const noSpec = normalizePermission(null);
  check('null spec normalizes', noSpec.level === 'user');

  logger.info('— guard: admin commands');
  const adminCmd = { permission: { level: 'admin' } };
  // Admin perm → pass
  await expectPass('admin: has Administrator → pass', () =>
    runPermissionGuard(
      adminCmd,
      makeInteraction({
        guild: makeGuild({ id: 'g', ownerId: 'someone-else' }),
        member: makeMember({ id: 'u1', isAdmin: true }),
      }),
      { allowedRoleIds: [] },
    ),
  );
  // Owner bypass → pass
  await expectPass('admin: owner bypass → pass', () =>
    runPermissionGuard(
      adminCmd,
      makeInteraction({
        guild: makeGuild({ id: 'g', ownerId: 'u1' }),
        member: makeMember({ id: 'u1', isAdmin: false }),
        user: { id: 'u1' },
      }),
      { allowedRoleIds: [] },
    ),
  );
  // Role allowlist (global) → pass
  await expectPass('admin: role in global allowlist → pass', () =>
    runPermissionGuard(
      adminCmd,
      makeInteraction({
        guild: makeGuild({ id: 'g', ownerId: 'someone-else' }),
        member: makeMember({ id: 'u1', isAdmin: false, roleIds: ['mod'] }),
      }),
      { allowedRoleIds: ['mod'] },
    ),
  );
  // Role allowlist (per-command) → pass
  await expectPass('admin: role in per-command allowlist → pass', () =>
    runPermissionGuard(
      { permission: { level: 'admin', allowRoles: ['beta-mod'] } },
      makeInteraction({
        guild: makeGuild({ id: 'g', ownerId: 'someone-else' }),
        member: makeMember({ id: 'u1', isAdmin: false, roleIds: ['beta-mod'] }),
      }),
      { allowedRoleIds: [] },
    ),
  );
  // No perms, not owner, no roles → reject ADMIN_REQUIRED
  await expectThrow(
    'admin: no perms + not owner + no roles → ADMIN_REQUIRED',
    () =>
      runPermissionGuard(
        adminCmd,
        makeInteraction({
          guild: makeGuild({ id: 'g', ownerId: 'someone-else' }),
          member: makeMember({ id: 'u1', isAdmin: false }),
        }),
        { allowedRoleIds: ['some-role'] },
      ),
    PERMISSION_REASONS.ADMIN_REQUIRED,
  );
  // Owner-bypass disabled → still rejects even for owner
  await expectThrow(
    'admin: owner bypass disabled, owner without admin → ADMIN_REQUIRED',
    () =>
      runPermissionGuard(
        { permission: { level: 'admin', allowOwner: false } },
        makeInteraction({
          guild: makeGuild({ id: 'g', ownerId: 'u1' }),
          member: makeMember({ id: 'u1', isAdmin: false }),
          user: { id: 'u1' },
        }),
        { allowedRoleIds: [] },
      ),
    PERMISSION_REASONS.ADMIN_REQUIRED,
  );
  // DM invocation → NO_GUILD
  await expectThrow(
    'admin: DM invocation → NO_GUILD',
    () =>
      runPermissionGuard(
        adminCmd,
        makeInteraction({ inGuild: false, member: null }),
        { allowedRoleIds: [] },
      ),
    PERMISSION_REASONS.NO_GUILD,
  );
  // No member resolved → NO_MEMBER
  await expectThrow(
    'admin: no member resolved → NO_MEMBER',
    () =>
      runPermissionGuard(
        adminCmd,
        makeInteraction({
          guild: makeGuild({ id: 'g', ownerId: 'x' }),
          member: null,
        }),
        { allowedRoleIds: [] },
      ),
    PERMISSION_REASONS.NO_MEMBER,
  );
  // Error context surfaces the allowed roles (so the renderer can show them)
  let caught = null;
  try {
    await runPermissionGuard(
      { permission: { level: 'admin', allowRoles: ['beta-mod'] } },
      makeInteraction({
        guild: makeGuild({ id: 'g', ownerId: 'x' }),
        member: makeMember({ id: 'u1', isAdmin: false }),
      }),
      { allowedRoleIds: ['mod'] },
    );
  } catch (err) {
    caught = err;
  }
  check(
    'admin reject error.context.allowedRoles includes global + per-command',
    Array.isArray(caught?.context?.allowedRoles) &&
      caught.context.allowedRoles.includes('mod') &&
      caught.context.allowedRoles.includes('beta-mod'),
  );

  logger.info('— guard: user commands');
  // Defaults: user level + guildOnly=true.
  await expectPass('user: in guild → pass', () =>
    runPermissionGuard(
      { permission: { level: 'user' } },
      makeInteraction({
        guild: makeGuild({ id: 'g', ownerId: 'x' }),
        member: makeMember({ id: 'u1' }),
      }),
    ),
  );
  await expectThrow(
    'user: DM invocation → NO_GUILD',
    () => runPermissionGuard({ permission: { level: 'user' } }, makeInteraction({ inGuild: false })),
    PERMISSION_REASONS.NO_GUILD,
  );

  // requireSelf — user-target option must equal invoker.
  await expectPass('user requireSelf: no target → pass (self by default)', () =>
    runPermissionGuard(
      { permission: { level: 'user', requireSelf: true } },
      makeInteraction({
        guild: makeGuild({ id: 'g', ownerId: 'x' }),
        member: makeMember({ id: 'u1' }),
        user: { id: 'u1' },
        targetUser: null,
      }),
    ),
  );
  await expectPass('user requireSelf: target=invoker → pass', () =>
    runPermissionGuard(
      { permission: { level: 'user', requireSelf: true } },
      makeInteraction({
        guild: makeGuild({ id: 'g', ownerId: 'x' }),
        member: makeMember({ id: 'u1' }),
        user: { id: 'u1' },
        targetUser: { id: 'u1' },
      }),
    ),
  );
  await expectThrow(
    'user requireSelf: target ≠ invoker → NOT_SELF',
    () =>
      runPermissionGuard(
        { permission: { level: 'user', requireSelf: true } },
        makeInteraction({
          guild: makeGuild({ id: 'g', ownerId: 'x' }),
          member: makeMember({ id: 'u1' }),
          user: { id: 'u1' },
          targetUser: { id: 'u2' },
        }),
      ),
    PERMISSION_REASONS.NOT_SELF,
  );

  // guildOnly: false → DM allowed.
  await expectPass('guildOnly=false: DM invocation passes', () =>
    runPermissionGuard(
      { permission: { level: 'user', guildOnly: false } },
      makeInteraction({ inGuild: false }),
    ),
  );

  // No permission descriptor → defaults apply (user + guildOnly).
  await expectPass('no descriptor: defaults to user/guildOnly', () =>
    runPermissionGuard(
      {},
      makeInteraction({
        guild: makeGuild({ id: 'g', ownerId: 'x' }),
        member: makeMember({ id: 'u1' }),
      }),
    ),
  );
}

// ── Runner ──────────────────────────────────────────────────────────────────

async function main() {
  logger.info('Starting DAM-21 permission tests');
  testRoles();
  testErrors();
  await testGuard();
  logger.info(`Results: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((err) => {
  logger.error('test-permissions crashed', err);
  process.exitCode = 1;
});
