# Monitoring-Bot

FiminiCo Discord Monitoring Bot — built on [discord.js v14](https://discord.js.org/), Node.js 18+, and MongoDB.

## Requirements

- **Node.js** `>= 18.0.0` (LTS recommended; tested on Node 24)
- **npm** `>= 9`
- A **MongoDB** cluster (Atlas or self-hosted)
- A Discord application + bot user. See the [Discord Developer Portal](https://discord.com/developers/applications).

## Setup

1. **Install dependencies**

   ```bash
   npm install
   ```

2. **Configure environment variables**

   ```bash
   cp .env.example .env
   ```

   Fill in:
   - `DISCORD_TOKEN`, `DISCORD_CLIENT_ID` (and optionally `DISCORD_GUILD_ID` for fast dev deploys)
   - `MONGODB_URI` — e.g. `mongodb+srv://USER:PASS@CLUSTER.mongodb.net/?appName=discord-bot`
   - `MONGODB_DB_NAME` — defaults to `monitoring_bot`

3. **Run database migrations**

   ```bash
   npm run db:migrate
   ```

4. **(Optional) Seed sample data**

   ```bash
   npm run db:seed
   ```

5. **Deploy slash commands** (run once after adding/changing commands)

   ```bash
   npm run deploy:commands
   ```

6. **Run the bot**

   ```bash
   npm start          # production-style run
   npm run dev        # auto-restarts on file changes
   ```

## Project structure

```
Monitoring-Bot/
├── migrations/                    # migrate-mongo migrations (.cjs)
├── scripts/
│   ├── deploy-commands.js         # Registers slash commands with Discord
│   └── seed.js                    # Seeds sample data
├── src/
│   ├── commands/                  # Slash command modules (auto-loaded)
│   │   ├── monitor.js             # DAM-19: /monitor admin suite (11 subcommands)
│   │   ├── activity.js            # DAM-20: /activity user suite (5 subcommands)
│   │   ├── ping.js / checkin.js / break.js / checkout.js
│   │   └── index.js
│   ├── config/                    # Env loading + validation
│   ├── database/
│   │   ├── index.js               # Mongoose connection (singleton)
│   │   └── models/
│   │       ├── UserMonitoring.js
│   │       ├── ActivityLog.js
│   │       ├── GuildSettings.js   # DAM-19: per-guild channel/template overrides
│   │       └── index.js
│   ├── events/                    # Discord event handlers (auto-loaded)
│   │   ├── ready.js
│   │   ├── interactionCreate.js
│   │   ├── presenceUpdate.js
│   │   ├── messageReactionAdd.js  # DAM-10 react-to-snooze
│   │   ├── error.js / warn.js / invalidated.js
│   │   └── shard*.js              # Reconnection lifecycle handlers
│   ├── services/
│   │   ├── commandDeployer.js          # Shared command registration logic
│   │   ├── presenceTracker.js          # presenceUpdate handler + idle timers
│   │   ├── memberLifecycleTracker.js
│   │   ├── idleTimerManager.js         # In-memory per-user idle timers
│   │   ├── reminderService.js          # DM reminder sender + failure logging
│   │   ├── reminderTemplates.js        # Templates + placeholder rendering
│   │   ├── reminderSessionTracker.js   # Per-user reminder session state (DAM-9)
│   │   ├── snoozeService.js            # Reminder snooze state + react-to-snooze (DAM-10)
│   │   ├── activityTracker.js          # Rich-presence activity detection (DAM-11)
│   │   ├── appSessionTracker.js        # Application launch / session tracking (DAM-12)
│   │   ├── applicationFilter.js        # Allowlist / blocklist / game-only filter (DAM-13)
│   │   ├── alertService.js             # App launch alerts: channel + DM delivery (DAM-14)
│   │   ├── alertTemplates.js           # Templates + buildLaunchVars for app alerts (DAM-14)
│   │   ├── presenceAlertService.js     # Presence status alerts: channel + DM delivery (DAM-16)
│   │   ├── presenceAlertTemplates.js   # Templates + buildStatusVars for presence alerts (DAM-16)
│   │   ├── guildSettingsService.js     # DAM-19: per-guild channel/template overrides + TTL cache
│   │   └── activityLoggingService.js   # DAM-22: centralised audit-row facade (TTL, batching, sampling)
│   ├── permissions/                    # DAM-21: permission framework
│   │   ├── errors.js                   # PermissionDeniedError + renderPermissionDenied
│   │   ├── guard.js                    # runPermissionGuard decision matrix
│   │   ├── roles.js                    # hasAdministrator / isGuildOwner / memberHasAnyRole / ...
│   │   └── index.js                    # Public exports
│   ├── notifications/                  # DAM-15: unified notification framework
│   │   ├── notificationService.js      # Orchestrator: type + adapter registries, dispatch
│   │   ├── retry.js                    # deliverWithRetry: exp-backoff + jitter + Retry-After
│   │   ├── errors.js                   # classifyError: permanent vs transient taxonomy
│   │   ├── adapters/
│   │   │   ├── dmAdapter.js
│   │   │   ├── channelAdapter.js
│   │   │   └── webhookAdapter.js       # DAM-17: outbound HTTP to external services
│   │   ├── payloadFormatters/
│   │   │   └── index.js                # DAM-17: discord/slack/generic body shapes
│   │   ├── types/
│   │   │   ├── appLaunch.js
│   │   │   └── presenceStatus.js       # DAM-16
│   │   └── index.js                    # Singleton + default registrations
│   ├── startup/
│   │   └── validate.js            # Startup validation checks
│   ├── utils/
│   │   ├── logger.js
│   │   ├── retry.js               # Exponential-backoff retry
│   │   └── commandHelpers.js      # DAM-19/20: parseDuration / replyEmbed / getOrCreateMonitoring
│   └── index.js                   # Entry point
├── .env.example
├── eslint.config.js               # ESLint flat config
├── migrate-mongo-config.cjs       # migrate-mongo config
└── package.json
```

## Presence monitoring (DAM-4)

The bot listens for `presenceUpdate` and persists status transitions
(`online` / `idle` / `dnd` / `offline`) to the `presence_logs` collection.

### Privileged intents — required

`GuildPresences` and `GuildMembers` are **privileged gateway intents**. They must be
toggled ON in the Discord Developer Portal:

> _Your App → Bot → Privileged Gateway Intents → enable_ `PRESENCE INTENT` _and_ `SERVER MEMBERS INTENT`.

Bots in 100+ guilds also need these intents whitelisted by Discord (verification flow).

If `PRESENCE_TRACKING_ENABLED=false`, the bot will not request these intents — useful for
non-monitoring deployments or local testing without the privileged toggles.

### How it works

1. `src/events/presenceUpdate.js` (auto-loaded) forwards both old and new presence to
   `src/services/presenceTracker.js`.
2. The tracker:
   - Skips events with no `status` change (Discord also fires `presenceUpdate` on
     activity/client-status changes).
   - Skips bot accounts unless `PRESENCE_INCLUDE_BOTS=true`.
   - By default, only persists transitions for users in `users_monitoring` with
     `monitoringEnabled=true`. Set `PRESENCE_TRACK_ALL_USERS=true` to log everyone.
3. A short-lived in-memory cache (default 60s, configurable via
   `PRESENCE_MONITORED_CACHE_TTL_MS`) prevents hammering MongoDB on busy guilds.

### Status tracking engine (DAM-5)

For every real transition, `PresenceTracker.recordTransition()` fans out **three
parallel writes** via `Promise.allSettled`, so a transient failure on one collection
does not block the others:

| Collection         | Write                                                                                                                                                                                                                                |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `presence_logs`    | New row capturing `previousStatus → currentStatus`, activities, and per-client status.                                                                                                                                               |
| `users_monitoring` | `$set` current/previous status + `lastSeenAt` + `lastStatusChangeAt`; `lastOnlineAt` updated when transitioning to `online`; `lastOfflineAt` when transitioning to `offline`. `$inc` `statusCounts.<status>` and `totalTransitions`. |
| `activity_logs`    | New row with `activityType: 'presence_update'`, human-readable `content`, and full metadata (statuses, activities, clientStatus).                                                                                                    |

Fields added to `users_monitoring`:

| Field                | Type                               | Updated when                            |
| -------------------- | ---------------------------------- | --------------------------------------- |
| `currentStatus`      | `online \| idle \| dnd \| offline` | Every transition                        |
| `previousStatus`     | same enum or `null`                | Every transition                        |
| `lastSeenAt`         | `Date`                             | Every transition                        |
| `lastStatusChangeAt` | `Date`                             | Every transition                        |
| `lastOnlineAt`       | `Date`                             | Only when `currentStatus === 'online'`  |
| `lastOfflineAt`      | `Date`                             | Only when `currentStatus === 'offline'` |
| `statusCounts`       | `{ online, idle, dnd, offline }`   | Counter for the new status, `$inc` by 1 |
| `totalTransitions`   | `number`                           | `$inc` by 1                             |

Indexes added: `(guildId, currentStatus)` and `(guildId, lastSeenAt desc)` — supports
"who is currently online in guild X?" and "who has been seen most recently in guild X?".

### Pure helpers (testable)

`src/services/presenceTracker.js` also exports:

- `buildTransition({ oldPresence, newPresence })` — pure diff, returns `null` for no-op.
- `buildMonitoringUpdate(transition)` — returns the `$set/$inc` document.
- `buildActivityLogEntry(transition)` — returns the `activity_logs` payload.

Use `node scripts/test-presence-tracker.js` for a self-contained 32-assertion smoke test
against the configured MongoDB.

### Sample log line

```
[INFO] Presence: user=100000000000000001 guild=000000000000000001 idle -> online [desktop]
```

## Member lifecycle monitoring (DAM-6)

`src/events/guildMemberAdd.js` and `src/events/guildMemberRemove.js` (auto-loaded) forward
events to `src/services/memberLifecycleTracker.js`. The same `GuildMembers` privileged
intent that presence tracking requires is reused here.

### Join (`guildMemberAdd`)

When `AUTO_REGISTER_NEW_MEMBERS=true` (default):

1. **Upsert** the user into `users_monitoring` — atomic single-document operation, safe for
   first-join and rejoin alike:
   - `$set`: `isInGuild=true`, `joinedAt`, clears `leftAt`, refreshes `username`/`displayName`/`isBot`
   - `$setOnInsert` (only on first ever join): `firstSeenAt`, `autoRegistered=true`,
     `monitoringEnabled=AUTO_MONITOR_NEW_MEMBERS` (default `false`), default monitoring
     fields, `tags: ['auto-registered']`
   - `$inc`: `joinCount += 1`
2. **Insert** a `member_join` row into `activity_logs` with metadata including
   `accountCreatedAt` and `accountAgeMs` (useful for raid/sockpuppet detection).

If `AUTO_REGISTER_NEW_MEMBERS=false`, step 1 is skipped — the activity log row still gets
written, so you retain an audit trail without polluting `users_monitoring`.

### Leave (`guildMemberRemove`) — soft remove by default

The default behaviour is **never delete data** — monitoring history is the whole point
of the bot. On leave, the tracker:

1. `$set` `isInGuild=false`, stamps `leftAt`, forces `currentStatus='offline'`
2. `$inc` `leaveCount += 1`
3. Writes a `member_leave` row to `activity_logs`

The `users_monitoring` row remains intact with its full status history, presence_logs,
and activity_logs. If the user rejoins later, `joinedAt` and `leftAt` are updated but
`firstSeenAt` and lifetime counters are preserved.

### Hard delete (opt-in)

For GDPR-style purges, set `MEMBER_HARD_DELETE_ON_LEAVE=true`. The tracker will then
delete the `users_monitoring` row and all `activity_logs` + `presence_logs` for that
`(discordUserId, guildId)` on every leave. **Use with care** — this is irreversible.

### New fields on `users_monitoring`

| Field            | Type           | Set by                                 |
| ---------------- | -------------- | -------------------------------------- |
| `isInGuild`      | `boolean`      | join → `true`, leave → `false`         |
| `firstSeenAt`    | `Date \| null` | First join only (`$setOnInsert`)       |
| `joinedAt`       | `Date \| null` | Every join (`member.joinedAt`)         |
| `leftAt`         | `Date \| null` | Leave (`now`); cleared on rejoin       |
| `joinCount`      | `number`       | `$inc` on every join                   |
| `leaveCount`     | `number`       | `$inc` on every leave                  |
| `isBot`          | `boolean`      | Set from `member.user.bot`             |
| `autoRegistered` | `boolean`      | `true` if created by auto-registration |

Indexes added: `(guildId, isInGuild)` and `(guildId, joinedAt desc)` — supports
"how many members are currently in guild X?" and "most recent joiners".

### Sample log lines

```
[INFO] Member join: user=700000000000000001 guild=111111111111111111 username="alice" [auto-registered]
[INFO] Member leave: user=700000000000000001 guild=111111111111111111 username="alice"
[INFO] Member leave (hard-delete): user=700000000000000003 guild=111111111111111111
```

Run `node scripts/test-member-lifecycle.js` for a 49-assertion smoke test against
the configured MongoDB.

## Idle timer management (DAM-7)

A monitored user transitioning to `idle` starts an in-memory timer keyed by
`(guildId, discordUserId)`. If the user remains idle for the configured timeout,
the timer fires and:

- writes an `idle_timeout` row to `activity_logs` (with `metadata.timeoutMs` and
  `metadata.idleForMs`)
- `$set lastIdleTimeoutAt` and `$inc idleTimeoutCount` on `users_monitoring`
- logs a `[WARN] Idle timeout:` line

Any transition out of `idle` (to `online`, `dnd`, **or** `offline`) **cancels**
the pending timer for that user. Re-entering `idle` starts a fresh timer.

### Per-user override

Set `users_monitoring.idleTimeoutMs` to override the global default for a specific
user. The value is fetched alongside the monitored-user lookup (cached, default
TTL 60s) so per-user resolution adds no extra DB round-trip per presence event.

```js
// E.g. shorten timeout for a high-priority user
await UserMonitoring.updateOne(
  { discordUserId: '...', guildId: '...' },
  { $set: { idleTimeoutMs: 5 * 60 * 1000 } }, // 5 minutes
);
```

Requested timeouts are clamped at runtime into `[IDLE_TIMER_MIN_MS, IDLE_TIMER_MAX_MS]`,
so a misconfigured `0` won't busy-loop and a runaway `Number.MAX_SAFE_INTEGER`
won't outlive the process.

### Lifetime & shutdown

Timers are **in-memory only** — they do not survive a bot restart. On `SIGINT`/`SIGTERM`,
`resetPresenceTrackerSingleton()` (wired in `src/index.js`) calls
`PresenceTracker.dispose()` which clears all pending timers via `IdleTimerManager.dispose()`.
On restart, the bot re-establishes state from the next round of `presenceUpdate` events.

### Architecture

```
presenceUpdate ─► PresenceTracker.handle()
                       │
                       ├─► recordTransition()   (presence_logs / users_monitoring / activity_logs)
                       │
                       └─► applyIdleTimer(transition, monitoringRecord)
                              │
                              │  currentStatus === 'idle'
                              │      → IdleTimerManager.start({ userId, guildId, timeoutMs })
                              │           replaces any existing timer for this user
                              │
                              │  currentStatus !== 'idle'
                              │      → IdleTimerManager.cancel({ userId, guildId })
                              ▼
                       on timeout fire ─► writes activity_log + updates users_monitoring
```

Run `node scripts/test-idle-timer.js` for a 39-assertion suite (unit tests with a
fake clock + integration tests against MongoDB with short-fuse timers).

## DM reminder notifications (DAM-8)

When an idle timer fires for a monitored user, the bot also sends them a DM as a
gentle nudge. The DM flow is decoupled from the timer logic — it runs as an
opt-out side-effect inside `makeDefaultIdleTimeoutHandler`, so a DM failure
never blocks the `idle_timeout` write.

### Template & placeholders

Templates live in `src/services/reminderTemplates.js`. The idle reminder DM is
rendered as a Discord embed with `title` / `description` / `footer`, each
running through `renderTemplate()` which substitutes `{placeholder}` tokens.
Unknown placeholders are left as-is so misconfigured templates are visible
rather than silently swallowed.

Supported placeholders:

| Placeholder          | Value                                                                |
| -------------------- | -------------------------------------------------------------------- |
| `{username}`         | `user.username`                                                      |
| `{displayName}`      | `member.displayName` (falls back to `globalName`, then `username`)   |
| `{userId}`           | `user.id`                                                            |
| `{guildName}`        | `guild.name`                                                         |
| `{guildId}`          | `guild.id`                                                           |
| `{idleDuration}`     | Human-readable (`"15 minutes"`, `"3 hours"`)                         |
| `{idleDurationMs}`   | Raw ms the user has been idle                                        |
| `{timeoutDuration}`  | Human-readable timeout threshold                                     |
| `{timeoutMs}`        | Raw configured timeout                                               |
| `{firedAt}`          | ISO 8601 timestamp                                                   |
| `{firedAtTimestamp}` | Discord relative timestamp (`<t:UNIX:R>`) for client-local rendering |
| `{botName}`          | The bot's own username                                               |

Override the defaults via env without code changes:

- `REMINDER_IDLE_TITLE`
- `REMINDER_IDLE_BODY`
- `REMINDER_IDLE_FOOTER`

### Failure handling

`ReminderService.sendIdleReminder()` always resolves (never throws). It returns:

| Return shape                                             | When                                              |
| -------------------------------------------------------- | ------------------------------------------------- |
| `{ delivered: true, messageId, vars }`                   | DM sent successfully                              |
| `{ delivered: false, reason: 'disabled' }`               | `REMINDERS_ENABLED=false`                         |
| `{ delivered: false, reason: 'no-client' }`              | Service was called before `setReminderClient()`   |
| `{ delivered: false, reason: 'resolve-failed' }`         | Could not resolve `(guild, user)` via cache/fetch |
| `{ delivered: false, reason: 'bot-target' }`             | Target is a bot account — never DM bots           |
| `{ delivered: false, reason: 'dry-run', vars }`          | `REMINDERS_DRY_RUN=true`                          |
| `{ delivered: false, reason: 'send-failed', errorCode }` | `user.send()` rejected                            |

Discord error codes treated as "user unreachable, do not retry" (logged as
`warn`, not `error`): `50007` (cannot DM this user), `10013` (unknown user),
`10003` (unknown channel), `20026` (cannot DM a bot). All other send errors are
logged as `error`.

### Activity logging

Every send attempt writes one row to `activity_logs`:

| `activityType`       | Written when                                                             |
| -------------------- | ------------------------------------------------------------------------ |
| `dm_reminder_sent`   | DM was successfully delivered (or dry-run, with `metadata.dryRun: true`) |
| `dm_reminder_failed` | Send rejected, target unresolvable, or any other non-skip failure        |

Failure rows include `metadata.errorCode`, `metadata.httpStatus`, and
`metadata.unreachable` so you can dashboard "how many users have DMs off?"
without recomputing classification at query time.

### Configuration knobs

| Env                    | Default      | Purpose                                                  |
| ---------------------- | ------------ | -------------------------------------------------------- |
| `REMINDERS_ENABLED`    | `true`       | Master switch                                            |
| `REMINDERS_DRY_RUN`    | `false`      | Skip `user.send()`; still write a `dm_reminder_sent` row |
| `REMINDER_IDLE_TITLE`  | _(see code)_ | Embed title template                                     |
| `REMINDER_IDLE_BODY`   | _(see code)_ | Embed description template                               |
| `REMINDER_IDLE_FOOTER` | _(see code)_ | Embed footer template                                    |

Run `node scripts/test-reminder-service.js` for a 56-assertion suite covering
pure template rendering, env overrides, error classification, the success
path, all failure paths (`50007`, `10013`, resolve-fail), bot short-circuit,
disabled/dry-run/no-client modes — all against the live MongoDB but with a
mocked Discord client.

## Reminder cooldown & repetition (DAM-9)

DAM-8 sends one DM per idle timeout. DAM-9 builds on top of that to repeat the
DM at a configurable cadence — until the user comes back, or a per-session cap
is reached.

### The session model

The unit of state is an **idle reminder session**, owned by
`src/services/reminderSessionTracker.js`. A session is:

| Lifecycle event                  | Effect                                                                                         |
| -------------------------------- | ---------------------------------------------------------------------------------------------- |
| User transitions **into** idle   | `sessions.start({ userId, guildId, idleSince })` → fresh session with `reminderCount=0`        |
| Each timer fire                  | Handler increments `reminderCount`, sends DM, schedules next fire (or marks `maxReached=true`) |
| User transitions **out of** idle | `sessions.clear({ userId, guildId })` → session removed. Next idle entry starts a fresh count  |
| Bot shutdown                     | `sessions.dispose()` clears all (sessions are in-memory only, like idle timers)                |

Sessions live entirely in process memory — they intentionally do **not** survive
a bot restart, mirroring `IdleTimerManager`'s lifetime. On restart, idle users
get a fresh first-fire window from their next `presenceUpdate`.

### Reminder cadence

```
T=0       user goes idle              → session.start, timer scheduled for idleTimeoutMs
T=15min   timer fires (#1)            → idle_timeout audit row written
                                       → DM reminder #1 sent  (reminderCount=1)
                                       → next timer scheduled for repeatIntervalMs
T=20min   timer fires (#2)            → DM reminder #2 sent  (reminderCount=2)
                                       → next timer scheduled
T=25min   timer fires (#3)            → DM reminder #3 sent  (reminderCount=3 == max)
                                       → session.maxReached=true; NO further repeats
T=30min   user goes online            → session.clear; counter reset
T=45min   user goes idle again        → fresh session with reminderCount=0; cycle restarts
```

Note that **the `idle_timeout` activity_log row is written exactly once per
session** (on the first fire). Subsequent repeats only emit `dm_reminder_sent`
(or `dm_reminder_failed`) rows. This keeps the `idleTimeoutCount` field on
`users_monitoring` semantically a "number of idle events", not "number of DMs".

### Duplicate-fire protection

Every session has an `inFlight: boolean`. The handler:

1. Sets `inFlight = true` at the start
2. Awaits the DM send
3. Sets `inFlight = false` in a `finally`

If a second invocation of the handler arrives while the first is still running
(e.g. a stuck microtask, a test race), it sees `inFlight === true` and bails
without sending or incrementing the count. In normal production flow this
never triggers — `IdleTimerManager` only schedules one timer per `(guild,
user)` key, and async handlers serialize naturally — but it makes the system
forgiving.

There's also a defensive "session was cleared while we were sending" check: if
the user transitions out of idle _during_ the DM send (in the await), the next
scheduling step skips, because `sessionTracker.has()` returns false.

### Configuration knobs

| Env                           | Default          | Purpose                                                                                  |
| ----------------------------- | ---------------- | ---------------------------------------------------------------------------------------- |
| `REMINDER_REPEAT_INTERVAL_MS` | `300000` (5 min) | How long to wait between repeats. `0` disables repeats — only the initial DM fires       |
| `REMINDER_MAX_PER_SESSION`    | `3`              | Max DMs per idle session. Clamped to `>=1`. Counter resets on idle → non-idle transition |

The `REMINDERS_ENABLED` and `REMINDERS_DRY_RUN` flags from DAM-8 still apply —
when disabled / dry-run, repeats still get _scheduled_ (and the audit trail
still records the would-be sends), but no DM goes out.

### Template additions

`{reminderCount}` and `{maxReminders}` are now available in
`REMINDER_IDLE_TITLE` / `REMINDER_IDLE_BODY` / `REMINDER_IDLE_FOOTER` so
templates can show "this is reminder 2 of 3":

```
REMINDER_IDLE_TITLE=Idle reminder ({reminderCount}/{maxReminders})
```

`metadata.reminderCount` and `metadata.maxReminders` are also stamped onto
every `dm_reminder_sent` / `dm_reminder_failed` activity_log row, so you can
aggregate "how often did we hit the cap?" queries without rebuilding state.

Run `node scripts/test-reminder-cooldown.js` for a 68-assertion suite covering
the session tracker, the full repeat loop with cap, count-reset on return,
duplicate-fire protection, per-user scoping, repeat-interval-zero (DAM-8
fallback), and the session-cleared-pre-fire race.

## Reminder snooze (DAM-10)

DAM-10 lets users say _"stop bothering me"_ for a configurable duration. The
DAM-9 cooldown loop honours the snooze: while a user is snoozed, scheduled
fires skip the DM, do **not** count against the session quota, and the next
fire is intelligently re-scheduled to the moment the snooze expires.

### Activation paths

| Path                | How                                                                                                                 |
| ------------------- | ------------------------------------------------------------------------------------------------------------------- |
| **React on the DM** | Bot adds a clickable `🔕` emoji (configurable) to every reminder DM. Reacting back snoozes for the default duration |
| **Programmatic**    | `SnoozeService.applySnooze({ discordUserId, guildId, durationMs, reason })` — used by future `/snooze` command      |
| **Manual / DB**     | Set `snoozedUntil` on the `users_monitoring` row directly                                                           |

The reactor → guild lookup is done by joining on `metadata.messageId`: every
`dm_reminder_sent` row records the Discord message id, so when a reaction
event arrives the service can recover the originating `(discordUserId, guildId)`
from the activity log without any in-memory state.

### How the cooldown loop honours snooze

```
T=0       user goes idle              → session.start, fire scheduled
T=15min   timer fires (#1)            → DM #1 sent, snooze 🔕 reaction added
T=15:30   user reacts 🔕              → snoozedUntil = T=45min30s (30 min default)
T=20min   timer fires (#2)            → snooze gate trips:
                                       • NO DM sent (reminderCount STILL 1)
                                       • dm_reminder_snoozed audit row written
                                       • next timer scheduled for ~T=45min30s
                                         (max(repeatIntervalMs, msUntilSnoozeEnd))
T=45min30s timer fires (#2 again)     → snooze expired → real DM sent (reminderCount=2)
                                       → next timer scheduled at +repeatIntervalMs
```

Because `reminderCount` doesn't tick during snooze, the user's quota is
preserved for when they un-snooze — a 30-minute snooze doesn't burn through
the 3-DM cap.

### Storage on `users_monitoring`

| Field                  | Type     | Notes                                                      |
| ---------------------- | -------- | ---------------------------------------------------------- |
| `snoozedUntil`         | `Date`   | Source of truth. Snooze is active iff `snoozedUntil > now` |
| `snoozedAt`            | `Date`   | When the snooze was most recently activated                |
| `snoozeReason`         | `string` | `'react'`, `'manual'`, `'command'`, etc. — for analytics   |
| `lastSnoozeDurationMs` | `number` | The clamped duration used for the most recent snooze       |
| `snoozeCount`          | `number` | Lifetime counter, `$inc`'d each `applySnooze`              |

A composite index on `{ discordUserId: 1, snoozedUntil: 1 }` keeps the
per-send snooze check fast.

### Configuration knobs

| Env                    | Default    | Purpose                                                                    |
| ---------------------- | ---------- | -------------------------------------------------------------------------- |
| `SNOOZE_ENABLED`       | `true`     | Master switch. When `false`, neither the gate nor the reaction is wired    |
| `SNOOZE_REACT_ENABLED` | `true`     | Should the bot add `🔕` to every reminder DM and listen for it?            |
| `SNOOZE_EMOJI`         | `🔕`       | Single Unicode emoji used for both the bot's click-hint and incoming match |
| `SNOOZE_DEFAULT_MS`    | `1800000`  | Duration applied when no explicit `durationMs` is given (e.g. on react)    |
| `SNOOZE_MIN_MS`        | `60000`    | Floor for any snooze request                                               |
| `SNOOZE_MAX_MS`        | `86400000` | Ceiling (default 24h)                                                      |

### Intent + partials

When `SNOOZE_REACT_ENABLED=true`, the bot additionally requests:

- `GatewayIntentBits.DirectMessageReactions` — receive reaction events in DMs
- `Partials.Message`, `Partials.Channel`, `Partials.Reaction` — required so
  reactions on DMs the bot sent in a _previous_ session (i.e. before this
  process started) are still delivered. discord.js only delivers events for
  cached entities by default.

No additional Developer Portal toggles are required — DM reactions are an
unprivileged intent.

### Activity logging

| Activity type         | Written when                                                              |
| --------------------- | ------------------------------------------------------------------------- |
| `reminder_snoozed`    | Snooze is applied (via react or any other path). Lifetime activation log  |
| `dm_reminder_snoozed` | A scheduled DM fire was skipped because the user was snoozed at fire time |
| `dm_reminder_sent`    | Includes `metadata.snoozeEmoji` when the post-send reaction was added     |

### Failure modes

- `message.react()` failure (e.g. user blocked the bot mid-DM) is logged as
  a `warn` and otherwise non-fatal — the DM itself succeeded.
- Reactions on messages the bot didn't send are silently ignored — the
  `activity_logs.metadata.messageId` lookup returns `null`.
- Mismatched reactor (reactor ≠ original DM recipient) is logged as a `warn`
  and ignored — a defensive guard against forged/synthetic events.
- `applySnooze` on a user with no `users_monitoring` row warns and no-ops
  (no audit row is written to avoid orphan history).

Run `node scripts/test-snooze.js` for a 71-assertion suite covering
`clampSnoozeDuration` / `isSnoozedAt` pure helpers, `SnoozeService` against
the live MongoDB (apply / state / clear / clamping / missing user), the
react → snooze flow (happy path, wrong reactor, unknown message, disabled
config), the `ReminderService` snooze gate (skip + audit row + react not
added), and the full cooldown integration where a user snoozes mid-session
and the next fire is smart-rescheduled to the snooze expiry.

## Rich-presence activity detection (DAM-11)

Discord users can broadcast what they're doing right now via the **activity**
array on their presence: a game they're playing, a Spotify track they're
listening to, a stream they're hosting, a movie they're watching, or a
tournament they're competing in. DAM-11 detects all five of these activity
types and emits start/end events.

### The five activity types

| Discord `ActivityType` | Canonical name | Example                                        |
| ---------------------- | -------------- | ---------------------------------------------- |
| `Playing` (0)          | `playing`      | "Playing **League of Legends**"                |
| `Streaming` (1)        | `streaming`    | "Streaming **Just Chatting** on twitch.tv/...” |
| `Listening` (2)        | `listening`    | "Listening to **Spotify**"                     |
| `Watching` (3)         | `watching`     | "Watching **Netflix**"                         |
| `Competing` (5)        | `competing`    | "Competing in **Chess Tournament**"            |

`ActivityType.Custom` (4) is Discord's "custom status" text rather than a true
activity — it's accepted but OFF by default; opt in via `ACTIVITY_TRACK_CUSTOM`.

### Architecture

`src/services/activityTracker.js` is the workhorse. It's a thin wrapper over
pure helpers:

| Helper                 | Role                                                                                   |
| ---------------------- | -------------------------------------------------------------------------------------- |
| `classifyActivityType` | Maps Discord's numeric enum → canonical lowercase string. Returns `null` for unknown.  |
| `makeActivityKey`      | Stable identity: `app:<applicationId>` (preferred) or `type:name` fallback             |
| `summarizeActivity`    | Truncates user-controlled fields, normalizes timestamps, returns compact storage shape |
| `diffActivities`       | Pure diff: returns `{ started, ended, current }` for a single presence transition      |

`PresenceTracker.handle()` calls `extractPresenceContext()` first (which works
regardless of whether status changed), runs the status branch (DAM-4/5/7/8/9)
**if** status changed, and **always** delegates to `ActivityTracker.handle()`
afterwards — so an activity-only change (e.g. user starts a game without
flipping online → idle) is still detected.

### Storage

**`users_monitoring`**:

| Field                   | Type                                | Notes                                                       |
| ----------------------- | ----------------------------------- | ----------------------------------------------------------- |
| `currentActivities[]`   | array of compact activity summaries | Live snapshot. Updated on every diff                        |
| `activityCounts.<type>` | number                              | Lifetime `$inc` of `activity_started` events per type       |
| `lastActivityStartedAt` | Date                                | Wall-clock of the most recent start                         |
| `lastActivityEndedAt`   | Date                                | Wall-clock of the most recent end                           |
| `lastActivityType`      | string                              | Last activity type that started (`playing` / `streaming` …) |
| `lastActivityName`      | string                              | Denormalized for fast list queries                          |

**`activity_logs`** (new types):

| Activity type      | metadata fields                                                                                 |
| ------------------ | ----------------------------------------------------------------------------------------------- |
| `activity_started` | `activityKind`, `key`, `name`, `applicationId`, `details`, `state`, `url`, `startedAt`          |
| `activity_ended`   | All of the above **plus** `endedAt` and `durationMs` (computed from the activity's `startedAt`) |

### Diff semantics

`diffActivities(oldActivities, newActivities)` returns three lists:

- `started` — activities whose key appears in new but not old → emits `activity_started`
- `ended` — activities whose key appears in old but not new → emits `activity_ended`
- `current` — snapshot of post-transition activities (for the
  `users_monitoring.currentActivities` write)

**Mid-activity updates** (same key, changed details/state, e.g. a Spotify
track advancing) are deliberately NOT surfaced as discrete events — they'd
thrash the DB. Consumers can sample `currentActivities` to see live state.

### Configuration knobs

| Env                          | Default | Purpose                                                                |
| ---------------------------- | ------- | ---------------------------------------------------------------------- |
| `ACTIVITY_TRACKING_ENABLED`  | `true`  | Master switch                                                          |
| `ACTIVITY_TRACK_PLAYING`     | `true`  | Detect games                                                           |
| `ACTIVITY_TRACK_STREAMING`   | `true`  | Detect Twitch/YouTube streams                                          |
| `ACTIVITY_TRACK_LISTENING`   | `true`  | Detect Spotify / Apple Music                                           |
| `ACTIVITY_TRACK_WATCHING`    | `true`  | Detect Netflix / video apps                                            |
| `ACTIVITY_TRACK_COMPETING`   | `true`  | Detect tournament / competition apps                                   |
| `ACTIVITY_TRACK_CUSTOM`      | `false` | Discord "custom status" text — off by default                          |
| `ACTIVITY_INCLUDE_BOTS`      | `false` | Track activities on bot users (independent of `PRESENCE_INCLUDE_BOTS`) |
| `ACTIVITY_MAX_STRING_LENGTH` | `256`   | Cap on `name`/`details`/`state`/`url` length                           |
| `ACTIVITY_MAX_CONCURRENT`    | `10`    | Soft cap on `currentActivities[]` entries                              |

Per-type toggles ride independently — disabling LISTENING never affects
PLAYING detection.

### Filter ordering

For each presence event:

1. **`config.activity.enabled`** master switch
2. **Bot filter** — `isBot && !includeBots` short-circuits
3. **`monitoringEnabled`** — same per-user filter as the status branch
4. **`config.activity.trackXxx`** — per-type drop after diffing (so disabled
   types don't bloat counters)

Tracking is a pure side-channel: failures inside `ActivityTracker.handle()`
are caught in `PresenceTracker.handle()` and logged, so they never crash the
status / idle-timer / reminder flow.

Run `node scripts/test-activity-tracker.js` for a 79-assertion suite covering
the pure helpers (classify / key / summarize / diff with all edge cases),
service against MongoDB (start single, add concurrent, end one, the
five-types AC sweep with one assertion per type), filter behavior (CUSTOM
ignored, per-type disable, bot include/exclude, tracker disabled), and the
crucial PresenceTracker integration — including the regression that an
**activity-only change with no status change** is properly propagated to
`activity_logs`.

## Application launch tracking (DAM-12)

Builds directly on DAM-11. Where the activity tracker emits **discrete** start
and end events, DAM-12 maintains a **joined session** for each launch — one
document per (user × application launch) — plus per-user-per-app aggregates.
This is what powers "how many hours has user X spent in Spotify this month"
or "top 10 most-played apps in this guild" queries.

### Collections

**`app_sessions`** — one row per launch:

| Field                   | Type                  | Notes                                                                         |
| ----------------------- | --------------------- | ----------------------------------------------------------------------------- |
| `applicationKey`        | string                | Stable identity: `app:<applicationId>` preferred, `<type>:<name>` fallback    |
| `applicationName`       | string                | Last known display name                                                       |
| `activityType`          | enum (5 rich types)   | `playing` / `streaming` / `listening` / `watching` / `competing`              |
| `startedAt`             | Date                  | Discord's `activity.timestamps.start` if available, else when we first saw it |
| `endedAt`               | Date \| null          | `null` while in progress                                                      |
| `durationMs`            | number \| null        | Computed at close from the session's `startedAt` (not the close summary)      |
| `firstSeenAt`           | Date                  | When we (the bot) first observed the activity                                 |
| `lastSeenAt`            | Date                  | Last presence update where it was still present                               |
| `details`/`state`/`url` | string \| null        | Snapshot of last-known rich fields                                            |
| `startedBySource`       | `presence_update`/... | Provenance — only `presence_update` is wired today                            |
| `endedReason`           | `closed`/... \| null  | Distinguishes a clean close from inferred / guild-left closes                 |

**`app_activity_records`** — per-(user, guild, application) rollup:

| Field                  | Type   | Notes                                                            |
| ---------------------- | ------ | ---------------------------------------------------------------- |
| `sessionCount`         | number | `$inc 1` on every clean open (dedup-refreshed opens DO NOT bump) |
| `totalDurationMs`      | number | `$inc durationMs` on every close                                 |
| `longestSessionMs`     | number | `$max durationMs` — only ever grows                              |
| `isCurrentlyActive`    | bool   | Flipped on open/close. Indexed for "who's playing X right now"   |
| `firstSeenAt`          | Date   | When we first observed this user-app pair (set once)             |
| `lastSessionStartedAt` | Date   | Updated on every open                                            |
| `lastSessionEndedAt`   | Date   | Updated on every close                                           |

Unique key `(discordUserId, guildId, applicationKey)`. Average session
duration is computable as `totalDurationMs / sessionCount` on read.

### Lifecycle

For each `started` summary from the DAM-11 diff:

1. If `appSessions.dedupOpen=true` (default), try to refresh the
   `lastSeenAt` on an existing open session for the same `(user, app)`.
   This is the **restart guard**: when the bot reconnects, Discord
   re-sends presence and would otherwise emit a duplicate "started".
2. If no open session exists, create one and increment `sessionCount`.

For each `ended` summary:

1. Find the most recent open session for `(user, app)`.
2. If found: stamp `endedAt`, compute `durationMs = endedAt - session.startedAt`,
   set `endedReason: 'closed'`. Update the aggregate with `$inc.totalDurationMs`
   and `$max.longestSessionMs`.
3. If no open session: log + skip. This happens cleanly when we missed
   the open (bot was offline / type was previously disabled).

### Filter ordering

Sessions are downstream of activity tracking, so the filter cascade is:

1. `config.activity.enabled` — kills everything (no diff at all)
2. `config.activity.trackXxx` — drops a type before it reaches sessions
3. `config.appSessions.enabled` — kills sessions but activity logs still flow
4. `config.appSessions.trackTypes` — opt-in per type. Default `['playing']`.

If you want session tracking for, say, Spotify, set both
`ACTIVITY_TRACK_LISTENING=true` (already default) AND
`APP_SESSION_TRACK_TYPES=playing,listening`.

### Configuration knobs

| Env                              | Default   | Purpose                                                      |
| -------------------------------- | --------- | ------------------------------------------------------------ |
| `APP_SESSION_TRACKING_ENABLED`   | `true`    | Master switch                                                |
| `APP_SESSION_TRACK_TYPES`        | `playing` | Comma list: `playing,streaming,listening,watching,competing` |
| `APP_SESSION_DEDUP_OPEN`         | `true`    | Refresh existing open session on duplicate `started` event   |
| `APP_SESSION_AUTOCLOSE_STALE_MS` | `0`       | Planned: auto-close sessions older than this (0 = disabled)  |

### Failure modes

- **Open without close**: bot crashes after open. The session stays open
  in `app_sessions` until the user's next presence shows the activity
  is gone (then it closes naturally). For pathological cases, the
  `autocloseStaleMs` env knob is reserved for a future cleanup job.
- **Close without open**: orphan close events are logged at debug and
  drop cleanly. No dangling rows.
- **Schema validation failures**: all collections use `validationLevel:
moderate, validationAction: warn` — bad payloads log warnings but
  don't block writes (gives us forward-compat headroom).

Run `node scripts/test-app-session-tracker.js` for an 82-assertion suite
covering the pure helpers, the open/close lifecycle (sessionCount,
durationMs, longestSessionMs, totalDurationMs, isCurrentlyActive),
multi-session and concurrent-app scenarios, the restart-dedup invariant,
type-filter behavior (default playing-only + opt-in for other types),
orphan-close graceful no-op, and the full pipeline through
`PresenceTracker.handle()` → `ActivityTracker` → `AppSessionTracker`.

> **Tests + .env**: the test scripts validate `DISCORD_TOKEN` /
> `DISCORD_CLIENT_ID` via the shared config loader even though they never
> call Discord. If your `.env` is missing those (or has
> `PRESENCE_TRACK_ALL_USERS=true`, which broadens the monitored filter and
> can change "unmonitored user returns null" expectations), prefix the test
> invocation with inline overrides:
>
> ```powershell
> $env:DISCORD_TOKEN="placeholder"; $env:DISCORD_CLIENT_ID="000000000000000000"; $env:PRESENCE_TRACK_ALL_USERS="false"; node scripts/test-app-session-tracker.js
> ```

## Application filtering (DAM-13)

Both DAM-11 (activity logs) and DAM-12 (sessions / aggregates) speak the
same diff language — five activity types, summaries identified by
`applicationKey` / `applicationId` / `name`. DAM-13 is the **policy
layer** on top of that pipeline: it decides which specific apps are
worth tracking at all, independently of which categories you've
enabled at the type level.

The filter sits in `ActivityTracker.handle()` between the type filter
(DAM-11) and persistence. It is applied symmetrically to the `started`,
`ended`, and `current` lists, so a filtered app never appears in
`activity_logs`, never updates `users_monitoring.currentActivities` /
`activityCounts`, and never opens an `app_session` — all consistently.

### Modes

| Mode        | Behavior                                                                                |
| ----------- | --------------------------------------------------------------------------------------- |
| `all`       | Monitor-all-apps. Default. Everything that survived the type filter passes through.     |
| `game-only` | Only PLAYING activities with a non-null `applicationId` (Discord-registered games).     |
| `allowlist` | Only apps matching `APP_FILTER_ALLOWLIST`. Empty list → **nothing passes** (by design). |
| `blocklist` | All apps EXCEPT those in `APP_FILTER_BLOCKLIST`. Empty list ≡ `mode=all`.               |

### List entries

`APP_FILTER_ALLOWLIST` / `APP_FILTER_BLOCKLIST` are comma-separated.
Each entry is matched (case-insensitive) against the activity's:

- `applicationId` (Discord's stable per-app ID — recommended when you have it)
- `name` (human-readable name from the presence payload)
- `applicationKey` (the bot's internal key — `app:<id>` or `<type>:<name>`)

So `Spotify`, `spotify`, `listening:Spotify`, and the actual Spotify
applicationId all refer to the same thing. Pick whichever is most
convenient for ops.

### Filter ordering (full cascade)

```
PresenceUpdate
  → config.activity.enabled        # off → no diff
  → config.activity.trackXxx       # per-type gate
  → config.appFilter.mode + lists  # ← DAM-13 (this filter)
      → activity_logs              # only allowed apps logged
      → users_monitoring           # only allowed apps in currentActivities/activityCounts
      → config.appSessions.enabled # sessions on/off
      → config.appSessions.trackTypes
          → app_sessions + app_activity_records
```

If `game-only` is set, every non-PLAYING activity is dropped here even
if its type is enabled in DAM-11. The two filters are AND'd.

### Configuration knobs

| Env                    | Default | Purpose                                                                         |
| ---------------------- | ------- | ------------------------------------------------------------------------------- |
| `APP_FILTER_MODE`      | `all`   | One of: `all`, `game-only`, `allowlist`, `blocklist`. Invalid → falls to `all`. |
| `APP_FILTER_ALLOWLIST` | (empty) | Comma-separated applicationIds / names / keys                                   |
| `APP_FILTER_BLOCKLIST` | (empty) | Comma-separated applicationIds / names / keys                                   |

### Edge cases

- **Empty allowlist with `mode=allowlist`** → nothing passes. Intentional —
  the semantic of "allow only these specific apps" with no apps listed is
  "allow nothing". A startup log warning is a future enhancement.
- **Mid-flight filter changes** — if you change the mode/lists while
  sessions are open, an in-progress app may no longer match its own
  `ended` event, leaving a dangling open `app_session`. The future
  `APP_SESSION_AUTOCLOSE_STALE_MS` knob (DAM-12 placeholder) is the
  intended long-term remedy.
- **`game-only` with `ACTIVITY_TRACK_PLAYING=false`** — produces zero
  tracking (both filters are AND'd). Not a bug, but worth knowing if
  you're debugging "why isn't anything tracked".

Run `node scripts/test-application-filter.js` for the 66-assertion
suite — covers pure helpers (normalization, list dedup, all 4 mode
decisions), integration through `ActivityTracker` for each mode
(verifying both `activity_logs` and `app_sessions` get filtered
consistently), and open/close symmetry on allowed apps.

## Application launch alerts (DAM-14)

Triggered when DAM-12 opens a **NEW** `app_session`. Two delivery
surfaces, gated by independent global + per-user switches:

| Surface     | Goes to                                | Default | Per-user pref                                      |
| ----------- | -------------------------------------- | ------- | -------------------------------------------------- |
| **Channel** | the channel in `APP_ALERTS_CHANNEL_ID` | ON      | `notificationPreferences.appAlerts.channelEnabled` |
| **DM**      | the launcher themselves (audit)        | OFF     | `notificationPreferences.appAlerts.dmEnabled`      |

Plus a per-user `mutedApps[]` for soft-silencing specific applications
without un-tracking them at the DAM-13 filter layer.

### Critical: bot-restart safety

When the bot reconnects, Discord re-sends presence for already-running
apps. The chain reaction is:

```
PresenceUpdate (re-fired)
  → ActivityTracker.diffActivities → "started" event (same key)
    → AppSessionTracker.openSession
      → dedupOpen branch HIT  →  refresh lastSeenAt, RETURN EARLY
        → (alert path is NEVER reached)
```

So restart-driven duplicate "started" events stay silent. The alert
ONLY fires when `openSession` reaches the create branch — a truly new
session. This is the key invariant that makes alerts safe to enable.

### Delivery cascade

```
config.appAlerts.enabled                 # master switch (OFF by default)
  → config.appAlerts.trackTypes          # type filter ('playing' by default)
  → in-memory dedup window               # APP_ALERTS_DEDUP_WINDOW_MS
  → users_monitoring.isBot               # honored unless includeBots
  → mutedApps[]                          # per-user soft mute
  → resolveEffectivePreferences          # combines global + user prefs
      ├── channel surface (if enabled)   # → channel.send(embed)
      └── dm surface     (if enabled)    # → user.send(embed)
                                         # both surfaces fire in parallel
                                         # via Promise.allSettled
```

### Audit trail

Every attempted alert produces exactly one of three rows in `activity_logs`:

| Type                | Meaning                                                                       |
| ------------------- | ----------------------------------------------------------------------------- |
| `app_alert_sent`    | Successfully delivered. One row per surface (channel and DM are independent). |
| `app_alert_failed`  | Tried to send but Discord rejected (50007 DM blocked, no-channel, etc.).      |
| `app_alert_skipped` | Intentionally not sent (deduped, muted-app, opted-out, etc.).                 |

Each row carries `metadata.surface` (`'channel'` / `'dm'`),
`metadata.reason` (for failed/skipped), `metadata.applicationKey`,
`metadata.sessionId`, and the resolved title/body/footer for sent rows.

### Configuration knobs

| Env                          | Default   | Purpose                                                                   |
| ---------------------------- | --------- | ------------------------------------------------------------------------- |
| `APP_ALERTS_ENABLED`         | `false`   | Master switch — must be on for ANY alert to fire                          |
| `APP_ALERTS_CHANNEL_ENABLED` | `true`    | Global channel-surface switch                                             |
| `APP_ALERTS_CHANNEL_ID`      | (none)    | The Discord channel to post launches in. Blank = channel surface disabled |
| `APP_ALERTS_DM_DEFAULT`      | `false`   | Default `dmEnabled` for newly-auto-registered users                       |
| `APP_ALERTS_DEDUP_WINDOW_MS` | `60000`   | Suppress repeats for the same (user, app) within this window              |
| `APP_ALERTS_TRACK_TYPES`     | `playing` | Comma list of activity types eligible for alerts                          |
| `APP_ALERTS_INCLUDE_BOTS`    | `false`   | Whether bot accounts trigger alerts                                       |

Plus six optional template overrides (`APP_ALERT_LAUNCH_CHANNEL_TITLE`
/ `_BODY` / `_FOOTER` and the same trio for DM). See
`src/services/alertTemplates.js` for the placeholder list — `{username}`,
`{displayName}`, `{appName}`, `{applicationId}`, `{activityType}`,
`{details}`, `{state}`, `{detailsLine}`, `{stateLine}`, `{startedAt}`,
`{startedAtTimestamp}`, `{guildName}`, `{botName}`, `{sessionId}`.

### Per-user preferences

Live on `users_monitoring.notificationPreferences.appAlerts`:

```js
{
  channelEnabled: true,   // default: receive channel announcements
  dmEnabled:      false,  // default: NO audit DMs
  mutedApps:      []      // ['Spotify', 'app:abc123', ...]
}
```

The migration backfills these defaults onto any pre-existing rows.
Future admin commands (DAM-15+) will likely expose a `/notifyme on|off`
toggle that writes to this subdoc.

### Edge cases

- **Channel missing / not text-sendable** — channel surface logs an
  `app_alert_failed` row with `reason: 'no-channel'` (or `'not-sendable'`)
  and the DM surface continues independently.
- **DM blocked (Discord code 50007)** — DM surface logs
  `app_alert_failed` with `unreachable: true`, channel surface continues.
- **Both surfaces disabled** — writes a single `app_alert_skipped` row
  with `reason: 'opted-out'` for audit. No Discord call made.
- **Repeated launches within `dedupWindowMs`** — writes one
  `app_alert_skipped` per suppressed attempt with `reason: 'dedup-window'`.
  Sliding window: the timer restarts on each suppressed hit, so a
  flapping app stays muted for the full window from its last burst.
- **Tracker constructed before client attached** — `getAlertService()`
  is resolved lazily at fire time (not constructor time), so the
  `src/index.js` boot order (construct presence tracker → construct
  client → `setAlertClient(client)`) works without dependency cycles.

Run `node scripts/test-app-alerts.js` for the 124-assertion suite —
covers all pure helpers (template rendering, preference resolution,
muting, dedup math), the full delivery cascade for every reason code,
and a full integration test through `AppSessionTracker.openSession`
that explicitly verifies the **refresh-no-alert** invariant.

## Notification framework (DAM-15)

DAM-14 brought channel + DM app alerts, and DAM-8/9/10 sent idle reminder
DMs. Both had their own private copies of the same machinery: error
classification, audit-log shape, "is this user unreachable" tests,
DM-send wrappers. DAM-15 consolidates that into a single framework
under `src/notifications/`.

### Architecture

```
                                  ┌───────────────────────────────┐
   alertService.notifyAppLaunch ──►                               │
                                  │      NotificationService      │  reminderService.sendIdleReminder
                                  │                               │   (uses deliverWithRetry directly,
                                  │  ┌──── type registry ───┐     │    not full dispatch — its snooze
                                  │  │  app_launch          │     │    gates and session counters need
                                  │  │  (future: idle_      │     │    to stay in reminderService)
                                  │  │   reminder, member_  │     │
                                  │  │   join, …)           │     │
                                  │  └──────────────────────┘     │
                                  │                               │
                                  │  ┌── adapter registry ──┐     │
                                  │  │  dm   → user.send()  │     │
                                  │  │  channel → ch.send() │     │
                                  │  │  (future: webhook,   │     │
                                  │  │   email, push, …)    │     │
                                  │  └──────────────────────┘     │
                                  │           │                   │
                                  │           ▼                   │
                                  │   deliverWithRetry            │
                                  │    (classifyError +           │
                                  │     exp-backoff + jitter)     │
                                  │           │                   │
                                  │           ▼                   │
                                  │   activity_logs audit         │
                                  └───────────────────────────────┘
```

### Responsibilities

| Layer                                          | Owns                                                                             | Does NOT own                                      |
| ---------------------------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------- |
| Calling service (`alertService`, future types) | gating decisions (master switch, dedup, prefs, opt-outs, `*_skipped` audit rows) | sending, classifying errors, retry                |
| `NotificationService.dispatch`                 | adapter selection, parallel send, audit row writing for attempted deliveries     | preferences, dedup, channel resolution            |
| Adapter (`dm`, `channel`)                      | calling Discord (`send()`), surface-shape validation (`canDeliver`)              | retry decisions, audit                            |
| `deliverWithRetry` + `classifyError`           | exponential backoff with jitter, Retry-After honoring, single retry policy       | Discord-specific knowledge (lives in the adapter) |
| `activity_logs`                                | audit trail — sent/failed/skipped rows with full metadata                        | runtime decisions (read-only after the fact)      |

### Retry policy

Every dispatch is wrapped in `deliverWithRetry`. Retry behaviour is
purely a function of `classifyError(err).category`:

| Discord / HTTP / Network signal                                     | category  | retryable | reason slug                              |
| ------------------------------------------------------------------- | --------- | --------- | ---------------------------------------- |
| Code 50007 (DM closed)                                              | permanent | no        | `dm-blocked`                             |
| Code 20026 (cannot DM bot)                                          | permanent | no        | `cannot-dm-bot`                          |
| Code 10003 (unknown channel)                                        | permanent | no        | `unknown-channel`                        |
| Code 10013 (unknown user)                                           | permanent | no        | `unknown-user`                           |
| Code 50001 / 50013 (missing access / perms)                         | permanent | no        | `missing-access` / `missing-permissions` |
| Code 50035 (invalid form body)                                      | permanent | no        | `invalid-form-body`                      |
| HTTP 4xx (other than 408/425/429)                                   | permanent | no        | `http-4xx`                               |
| **HTTP 429 (rate limit)**                                           | transient | **yes**   | `rate-limit` (honors `Retry-After`)      |
| HTTP 500 / 502 / 503 / 504 / 408 / 425                              | transient | yes       | `http-{status}`                          |
| ECONNRESET / ETIMEDOUT / ENOTFOUND / EAI*AGAIN / EPIPE / UND_ERR*\* | transient | yes       | `network:{code}`                         |
| Anything unrecognized                                               | unknown   | no        | `unclassified`                           |

Backoff:

- attempt 2 → `baseDelay` ms
- attempt 3 → `baseDelay * 2` ms (capped at `maxDelay`)
- attempt 4 → `baseDelay * 4` ms (capped at `maxDelay`)
- attempt N → `baseDelay * 2^(N-2)` (capped at `maxDelay`)
- Every delay gets ±`jitterPct` symmetric jitter to spread retries
- `Retry-After: <s>` header or `{retry_after: <s>}` body wins over the
  computed delay (and is clamped to `maxDelay`)

Configuration:

```env
NOTIFICATION_RETRY_MAX_ATTEMPTS=3        # total attempts incl. first
NOTIFICATION_RETRY_BASE_DELAY_MS=500
NOTIFICATION_RETRY_MAX_DELAY_MS=10000
NOTIFICATION_RETRY_JITTER_PCT=0.2        # ±20%
```

### Audit trail

Each attempted delivery writes one row to `activity_logs` with the
type's configured `auditTypes.sent` / `auditTypes.failed`:

| metadata field                             | written when | value                                                     |
| ------------------------------------------ | ------------ | --------------------------------------------------------- |
| `surface`                                  | always       | `'dm'` / `'channel'` / future adapter name                |
| `attempts`                                 | always       | how many delivery attempts were made (1..maxAttempts)     |
| `retried`                                  | always       | `attempts > 1`                                            |
| `title` / `body` / `footer`                | always       | extracted from the EmbedBuilder for grep-ability          |
| `messageId` / `channelId`                  | on success   | Discord message + channel ids                             |
| `errorCode` / `httpStatus` / `networkCode` | on failure   | from classifyError                                        |
| `reason`                                   | on failure   | classification reason slug (see table above)              |
| `unreachable`                              | on failure   | true iff the user is permanently unreachable              |
| `attemptHistory`                           | always       | `[{attempt, ok, reason, delayBeforeMs}, …]` for forensics |
| `sessionId` / other correlation fields     | always       | propagated from `dispatch({ correlation })`               |
| type-specific extras                       | always       | from `type.buildAuditMetadata(payload)`                   |

Service-level decisions (dedup-window suppression, muted apps, opt-out)
still write their own `*_skipped` rows from the calling service —
those are decisions, not attempted deliveries.

### Adding a new notification type

1. Create `src/notifications/types/<key>.js` exporting an object:
   ```js
   export const memberJoinType = Object.freeze({
     key: 'member_join',
     defaultAdapters: ['channel'],
     auditTypes: { sent: 'member_join_alert_sent', failed: 'member_join_alert_failed' },
     buildMessage(payload, adapterName /*, ctx */) {
       const embed = new EmbedBuilder()
         .setTitle(`Welcome ${payload.username}!`)
         .setDescription(`…`);
       return { embeds: [embed] };
     },
     buildAuditMetadata(payload /*, adapterName, ctx */) {
       return { newMemberId: payload.userId };
     },
   });
   ```
2. Register it in `src/notifications/index.js`:
   ```js
   service.registerType(memberJoinType);
   ```
3. Add the audit types to `ACTIVITY_TYPES` in `ActivityLog.js` + a
   migration to extend the collection validator (mirroring DAM-14's
   `20260610000011-add-app-alerts.cjs`).
4. From the calling site (e.g. `events/guildMemberAdd.js`), call:
   ```js
   await getNotificationService().dispatch({
     type: 'member_join',
     payload: { username, userId },
     recipient: { channel: welcomeChannel },
     correlation: { discordUserId: member.id, guildId: member.guild.id },
     timestamp: new Date(),
   });
   ```

No retry logic, no error handling, no audit-row writing in your new
type — the framework handles all of that.

### Adding a new delivery adapter

1. Create `src/notifications/adapters/<name>Adapter.js`:
   ```js
   export const webhookAdapter = Object.freeze({
     name: 'webhook',
     category: 'public',
     canDeliver(target) {
       /* … */
     },
     async deliver(target, message) {
       /* throws on failure */
     },
     describe(target) {
       return `webhook:${target?.id}`;
     },
   });
   ```
2. Register it in `src/notifications/index.js`:
   ```js
   service.registerAdapter(webhookAdapter);
   ```
3. Existing types automatically get the new surface available — they
   just have to list it in `defaultAdapters` or callers pass it via
   `routing.adapters`. Retry policy applies for free.

### Why reminderService isn't fully migrated

`reminderService.sendIdleReminder` does a lot of work that's specific
to idle reminders — snooze gating, session-counter increments, per-DM
react-emoji wiring. None of that belongs in a generic dispatcher.
DAM-15 instead extracts only the _delivery_ part (the `user.send()`
call) into `deliverWithRetry`, which immediately buys reminders the
same transient-error retries that alerts get, with zero impact on the
reminder-specific logic above it. A future story could re-shape
reminders into a registered type with a `buildMessage` hook, but only
once the snooze/reaction lifecycle has a natural place to live.

### Tests

```
node scripts/test-notification-service.js   # 201 assertions
```

Covers:

- `classifyError` for every permanent / transient / network code we
  recognize (and "unknown" defaults)
- `computeBackoffMs` — exponential growth, ceiling, jitter band,
  retry-after-wins, negative-clamp
- `deliverWithRetry` — first-try success, recovered-on-retry, exhausted,
  permanent-fails-immediately, `onAttempt` callback, retry-after honoring
- `dmAdapter` / `channelAdapter` — `canDeliver` true/false matrix,
  successful delivery, error propagation
- `NotificationService` registry — register/replace types, reject bad
  shapes, unknown type throws
- Full dispatch integration — happy path both surfaces, routing override,
  no-target skip, permanent fail isolates from healthy surface, transient
  retry, exhausted after maxAttempts, unregistered-adapter skip, broken
  `buildMessage` audits correctly

Plus all 10 pre-DAM-15 test suites still pass without modification
(867 total assertions across all suites).

## Presence status alerts (DAM-16)

Channel + DM notifications for **presence status transitions**. The first
real consumer of the DAM-15 notification framework beyond app launches —
adding it was a single new `notification type` registration plus a thin
service for the gating decisions.

### What gets announced

Four target statuses, four template pairs (channel + DM):

| Transition target | Default | Use case                                        |
| ----------------- | ------- | ----------------------------------------------- |
| `online` (return) | **on**  | "Back online" — high-signal "X just arrived"    |
| `offline`         | **on**  | "Now offline" — "X just left"                   |
| `idle`            | off     | Activity alert — "X went AFK"                   |
| `dnd`             | off     | Activity alert — "X switched to do-not-disturb" |

Each variant has color-coded embeds (green / grey / amber / red) so
observers scanning the channel can read state changes at a glance.

### Delivery cascade

```
PresenceTracker.recordTransition(transition)
  │  (DAM-4/5: fan out 3 parallel writes — presence_logs,
  │   users_monitoring, activity_logs)
  ▼
presenceAlertService.notifyStatusChange(transition)   ← fire-and-forget
  │
  ├─ 1. Master switch off                              → silent
  ├─ 2. Invalid input / no client                      → silent
  ├─ 3. Target status not in enabled set               → silent
  ├─ 4. Subject is a bot, includeBots=false            → silent
  ├─ 5. Within dedup window for (user, target)         → presence_alert_skipped
  ├─ 6. Both surfaces opted out by user prefs          → presence_alert_skipped
  ├─ 7. User muted this target in mutedTransitions     → presence_alert_skipped
  ├─ 8. Resolve user/guild via Discord client          → presence_alert_failed on fail
  ├─ 9. Channel surface enabled but no channel found   → presence_alert_failed (reason=no-channel)
  └─ 10. notificationService.dispatch({type: 'presence_status'})
                │
                ├─ channel adapter → channel.send() (with DAM-15 retry)
                └─ dm adapter      → user.send()    (with DAM-15 retry)
                │
                └─ presence_alert_sent / _failed per surface
```

### Per-user preferences

Stored on `users_monitoring.notificationPreferences.presenceAlerts`:

| Field              | Type       | Default | Meaning                                                   |
| ------------------ | ---------- | ------- | --------------------------------------------------------- |
| `channelEnabled`   | bool       | `true`  | Suppress channel announcements about ME                   |
| `dmEnabled`        | bool       | `false` | Send me a self-confirmation DM on my own status changes   |
| `mutedTransitions` | `string[]` | `[]`    | Target statuses I never want alerts for (e.g. `['idle']`) |

The same shape AlertService (DAM-14) introduced — single mental model
for per-user notification controls across all alert types.

### Configuration knobs

```env
PRESENCE_ALERTS_ENABLED=false             # master switch
PRESENCE_ALERTS_CHANNEL_ENABLED=true      # channel surface global
PRESENCE_ALERTS_CHANNEL_ID=                # required when surface is on
PRESENCE_ALERTS_DM_DEFAULT=false           # opt-in default for newly registered users
PRESENCE_ALERTS_NOTIFY_ONLINE=true         # online return alerts
PRESENCE_ALERTS_NOTIFY_OFFLINE=true        # offline alerts
PRESENCE_ALERTS_NOTIFY_IDLE=false          # activity alert: idle
PRESENCE_ALERTS_NOTIFY_DND=false           # activity alert: dnd
PRESENCE_ALERTS_TRANSITIONS=               # explicit list overrides the 4 toggles
PRESENCE_ALERTS_DEDUP_WINDOW_MS=30000      # flap protection (per user × target status)
PRESENCE_ALERTS_INCLUDE_BOTS=false
```

### Audit trail

| activity_logs row        | when                                                                |
| ------------------------ | ------------------------------------------------------------------- |
| `presence_alert_sent`    | Delivery succeeded for a surface                                    |
| `presence_alert_failed`  | Delivery failed (50007, missing channel, transient exhausted, …)    |
| `presence_alert_skipped` | Service-level suppression (dedup, opt-out, muted) — never attempted |

All metadata fields are uniform with DAM-14 / DAM-15:

- `surface` (`channel` | `dm`)
- `previousStatus` / `currentStatus` (from `buildAuditMetadata`)
- `awayDurationMs` / `sessionDurationMs` (computed time-away/session-length)
- `attempts` / `retried` / `attemptHistory` (from DAM-15 retry)
- `errorCode` / `httpStatus` / `unreachable` / `reason` (on failure)
- Free `correlation` propagation — any tracing ID passed to `dispatch`
  lands here

### Edge cases handled

- **Flapping connections**: a network blip that causes
  offline→online within 2 seconds gets ONE alert per direction within
  the dedup window. The window is `(user, target-status)`-keyed so
  legitimate distinct transitions still alert.
- **Bot restarts**: status transitions from the existing PresenceTracker
  pipeline only fire when `buildTransition()` returns a non-null
  status diff — `presenceUpdate` events that only carry activity/client
  changes never reach this service.
- **Missing channel** (deleted, unreachable, not text-sendable): the
  channel surface writes its own `presence_alert_failed` row with
  `reason: 'no-channel'` / `'channel-not-sendable'`, and the DM surface
  proceeds independently.
- **DM closed (50007)**: classified as permanent by DAM-15's
  `classifyError`, so we fail on the first attempt rather than retrying.
  Channel surface unaffected.
- **No-prefs users**: a `users_monitoring` row with no
  `notificationPreferences` subdoc falls back to defaults (channel ON,
  DM OFF, no mutes) — the migration also backfills this for users
  that pre-date DAM-16.
- **Service before client attached**: returns `{ sent: false, reason: 'no-client' }`
  silently. Avoids spurious failure rows during the brief startup
  window before `setPresenceAlertClient(client)` runs.

### Tests

```
node scripts/test-presence-alerts.js   # 142 assertions
```

Covers:

- **Pure**: `renderTemplate`, `getTemplate` (with env overrides),
  `templateKeyFor`, `formatAwayDuration` for every unit boundary,
  `formatRelativeTimestamp`, `isTransitionEnabled` (toggles + explicit
  list override), `isTransitionMuted` (case-insensitive),
  `resolveEffectivePreferences` (every combination of global × user),
  `buildStatusVars` (online/offline/missing-monitoring paths)
- **Service**: dedup unit test, online-return both surfaces, offline
  channel-only, idle/dnd opt-in, muted-transition skip, opt-out skip,
  bot-target skip, global-disabled, missing channel, DM blocked (50007)
- **Integration**: full `PresenceTracker.recordTransition` →
  `presenceAlertService.notifyStatusChange` → DAM-15 dispatch → audit
  rows, plus the explicit `alertService=null` opt-out path

## Webhook notifications (DAM-17)

DAM-17 introduces a third delivery surface — outbound HTTP POSTs to
external services — alongside the DM and channel adapters from DAM-15.
It's the first integration that proves the framework's adapter
abstraction: zero changes to any notification _type_, and both
existing alert services (`app_launch` + `presence_status`) gained
webhook fan-out by adding ~20 lines each.

### Architecture

```
Notification dispatch
        │
        ▼
┌────────────────────────────────────────────┐
│  type.buildMessage()                       │  ← Discord-shaped { embeds: [EmbedBuilder] }
└────────────────────────────────────────────┘
        │
        ▼
┌────────────────────────────────────────────┐
│  webhookAdapter.deliver(target, message)   │
│   1. selectFormatter(target.format)        │  ← discord | slack | generic
│   2. buildWebhookBody → JSON               │
│   3. fetch(url, { POST, ...headers })      │  ← AbortController-driven timeout
│   4. classify response                     │  ← 2xx → success, 4xx → permanent,
│                                            │     5xx/429/network → transient (DAM-15 retries)
│   5. return { messageId, channelId:        │
│              sanitized, metadata: { … } }  │
└────────────────────────────────────────────┘
        │
        ▼
   DAM-15 audit row (activity_logs)
   surface=webhook, endpoint=<sanitized>, httpStatus, format, attempts…
```

### Payload formats

Three formatters ship out of the box. Each receives the same
Discord-shaped message produced by `type.buildMessage()` and translates
into the receiver's expected shape:

| Format    | Use case                                   | Body shape                                                                                      |
| --------- | ------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| `discord` | Mirror to another Discord server's webhook | `{ embeds: [...], username, avatar_url, content? }` — EmbedBuilder serialized via `.toJSON()`   |
| `slack`   | Slack incoming webhook                     | `{ text, blocks: [header, section, context] }` — Discord `**bold**` rewritten to Slack `*bold*` |
| `generic` | Zapier, n8n, custom backends               | `{ type, title, body, footer, color, timestamp, payload, source }` — schema-stable flat JSON    |

Unknown formats fall back to `discord` rather than throwing — a typo in
config doesn't silently route to the wrong shape, the failure mode is
"sends Discord-shaped JSON to whatever the URL points at" which is
easy to diagnose from receiver-side logs.

Adding a fourth formatter is a one-file change in
`src/notifications/payloadFormatters/index.js` plus one `case` in
`webhookAdapter.selectFormatter`.

### Privacy: URL sanitization

Webhook URLs typically contain a **secret token in the path**:

- Discord: `https://discord.com/api/webhooks/<id>/<token>`
- Slack: `https://hooks.slack.com/services/T0/B0/<secret>`

The adapter NEVER persists the full URL into `activity_logs`.
`sanitizeWebhookUrl` strips the last path segment and replaces it with
`<token>`:

```
https://discord.com/api/webhooks/123/abc-secret-token
                  ↓ stored as
discord.com/api/webhooks/123/<token>
```

This keeps the host + ID prefix (useful for grouping/searching across
log rows) while ensuring secrets never leak into the audit collection.
A regression test asserts the secret string never appears anywhere in
`row.metadata`.

### Routing decision

Webhook is gated by the **same per-user channel preference** as the
in-Discord channel announcement:

```
effective.channel === false  →  channel skipped AND webhook skipped
effective.channel === true   →  channel attempted, webhook attempted (if URL configured)
```

Rationale: a user who opted out of channel announcements about
themselves is making a privacy choice — sending their data to an
external service would violate that choice. Webhooks are treated as a
server-level mirror of the channel surface, not an independent
broadcast.

A user who wants to fully opt out of all notifications already has
`monitoringEnabled: false`, which suppresses every surface.

### Failure handling

Same retry policy as every other notification surface — DAM-15's
`deliverWithRetry` + `classifyError` handle the entire matrix:

| HTTP / network outcome               | Classification               | Retried?                   |
| ------------------------------------ | ---------------------------- | -------------------------- |
| 2xx                                  | `success`                    | n/a                        |
| 4xx (non-408/425/429)                | `http-<status>` (permanent)  | no                         |
| 5xx (500/502/503/504)                | `http-<status>` (transient)  | yes                        |
| 408 / 425                            | `http-<status>` (transient)  | yes                        |
| 429 + `Retry-After`                  | `rate-limit` (transient)     | yes, backoff honors header |
| `ECONNRESET` / `ECONNREFUSED` / etc. | `network:<code>` (transient) | yes                        |
| AbortController timeout              | reshaped to `ETIMEDOUT`      | yes                        |

Timeouts are reshaped at the adapter boundary: a raw `AbortError`
isn't in `classifyError`'s network-code list, so the adapter throws a
`code: 'ETIMEDOUT'` Error that the existing taxonomy recognizes as
transient. Network failures from `fetch` (typically
`TypeError: fetch failed` with `cause.code: 'ECONNRESET'`) propagate
unchanged — `classifyError` already reads `error.cause.code`.

### Audit trail

Every webhook delivery produces an `activity_logs` row exactly like
DM / channel surfaces. Fields specific to the webhook adapter:

| Field                       | Value                                                                                  |
| --------------------------- | -------------------------------------------------------------------------------------- |
| `metadata.surface`          | `'webhook'`                                                                            |
| `metadata.endpoint`         | Sanitized URL (e.g. `discord.com/api/webhooks/123/<token>`)                            |
| `metadata.format`           | `discord` / `slack` / `generic`                                                        |
| `metadata.httpStatus`       | HTTP status from the response                                                          |
| `metadata.responseHeaders`  | Filtered (only `retry-after`, `x-request-id`, `x-discord-trace`, `x-rate-limit-reset`) |
| `metadata.messageId`        | Discord webhook returns `{ id }` — captured when present                               |
| `metadata.channelId`        | Same sanitized endpoint string (reuses the existing audit field)                       |
| `metadata.attempts`         | DAM-15 retry attempts                                                                  |
| `metadata.attemptHistory[]` | Per-attempt classification trace (DAM-15)                                              |

For failures, also: `errorCode`, `httpStatus`, `networkCode`, `reason`,
plus a body excerpt capped at 500 chars (so a chatty error page can't
bloat the audit collection).

### Configuration

Global webhook adapter defaults:

| Env var                  | Default                               | Meaning                                       |
| ------------------------ | ------------------------------------- | --------------------------------------------- |
| `WEBHOOK_TIMEOUT_MS`     | `10000`                               | Per-request HTTP timeout (clamped to >=100ms) |
| `WEBHOOK_USER_AGENT`     | `Monitoring-Bot/1.0 (+notifications)` | `User-Agent` header                           |
| `WEBHOOK_DEFAULT_FORMAT` | `discord`                             | Format when a target doesn't specify one      |

Per-alert-type webhook URLs (set to enable the surface):

| Env var                                                          | Used by                       |
| ---------------------------------------------------------------- | ----------------------------- |
| `APP_ALERTS_WEBHOOK_URL` + `APP_ALERTS_WEBHOOK_FORMAT`           | DAM-14 app launch alerts      |
| `PRESENCE_ALERTS_WEBHOOK_URL` + `PRESENCE_ALERTS_WEBHOOK_FORMAT` | DAM-16 presence status alerts |

Leaving the URL blank skips the webhook surface for that alert type.
Per-target timeouts and extra headers (e.g. `Authorization: Bearer …`)
can be set programmatically via the target envelope — see
`_buildWebhookTarget` in `alertService.js` / `presenceAlertService.js`
for the construction point.

### Adding webhook fan-out to a new alert type

The service-side change is the same shape both existing services use:

```js
const webhookTarget = this._buildWebhookTarget();        // null if not configured
const webhookEnabled = effective.channel && Boolean(webhookTarget);

const adapters = [];
if (effective.channel && resolvedChannel) adapters.push('channel');
if (effective.dm) adapters.push('dm');
if (webhookEnabled) adapters.push('webhook');            // ← the only new line

await notificationService.dispatch({
  type: MY_TYPE_KEY,
  payload: { … },
  recipient: { channel, dm: user, webhook: webhookTarget },
  routing: { adapters },
  …
});
```

No changes to the notification _type_ are needed — `buildMessage`
produces the same Discord-shaped output and the webhook adapter
handles format translation.

### Tests

`scripts/test-webhook-adapter.js` — **107 assertions** across three
tiers:

- **Pure (no IO)** — `discordMarkdownToSlackMrkdwn`, `pickPrimaryEmbed`,
  all three formatters (Discord/Slack/generic edge cases including
  empty embeds, truncation, custom usernames), `sanitizeWebhookUrl` for
  Discord/Slack/invalid/host-only URLs, and `buildWebhookBody`
  dispatching by format including unknown-format fallback.
- **Adapter unit (mocked fetch)** — `canDeliver` matrix, successful
  delivery returns sanitized endpoint and captures useful response
  headers, extra headers + username forwarded into the POST, 4xx
  throws with body capped, 5xx throws with status, 429 throws with
  headers (so DAM-15 sees `Retry-After`), AbortController timeout
  reshaped to `ETIMEDOUT`, raw network errors propagate, invalid
  target rejected pre-fetch, low timeoutMs clamped.
- **Framework integration (Mongo + mocked fetch)** — dispatch through
  the real `NotificationService` writes audit rows with the sanitized
  endpoint and proves the secret token never lands in `metadata`. 5xx
  triggers framework-level retry and writes a single failed row with
  `attempts=2`; 4xx fails immediately without retrying. A combined
  DM + webhook fan-out produces two separate audit rows with distinct
  surfaces.

## Admin command suite (DAM-19)

`/monitor` is the administrator-facing command group for server-level
configuration and per-user management. All 11 subcommands are gated
by the DAM-21 permission guard — see the [Permission management
(DAM-21)](#permission-management-dam-21) section for the access
matrix.

### Subcommand reference

| Subcommand                                  | What it does                                                                                                                                                                                                                                                          |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/monitor setup`                            | Read-only summary of current configuration — global toggles, idle/reminder settings, alert channels, and any per-guild overrides set via `setchannel` / `setmessage`.                                                                                                 |
| `/monitor status [user]`                    | Per-user profile when `user:` is supplied; otherwise a guild-wide summary (members in guild, monitoring enabled, presence breakdown).                                                                                                                                 |
| `/monitor enable <user>`                    | Upserts a `users_monitoring` record and sets `monitoringEnabled=true`. Rejects bot users unless `MEMBER_INCLUDE_BOTS=true`.                                                                                                                                           |
| `/monitor disable <user>`                   | Sets `monitoringEnabled=false` on an existing record. Warns when no record exists (no implicit upsert).                                                                                                                                                               |
| `/monitor setidle <user> <duration>`        | Per-user override of `idleTimeoutMs` (DAM-7). Accepts `15m`, `1h30m`, `60s`, etc. Pass `default` or `off` to clear. Clamped against `IDLE_TIMER_MIN_MS` / `IDLE_TIMER_MAX_MS`.                                                                                        |
| `/monitor setcooldown <user> <duration>`    | Per-user override of the reminder repeat interval. Pass `0` to fire only the initial reminder (no repeats); `default` to clear. Honored by the presence-tracker handler on every fire.                                                                                |
| `/monitor setchannel <channel> [type]`      | Guild-scoped channel override stored in `guild_settings.alerts`. `type:` is `app`, `presence`, or `both` (default). Takes precedence over env config. Restricted to text + announcement channels.                                                                     |
| `/monitor setmessage <type> <field> [text]` | Guild-scoped template override stored in `guild_settings.templates`. `type:` is `app_launch` or `presence_status`; `field:` is one of the per-type field names (see schema). Omitting `text:` clears the override. Length-capped at 256 (title/footer) / 2000 (body). |
| `/monitor logs <user> [type] [limit]`       | Reads `activity_logs` for a user; optional `type:` filter, `limit:` 1–25 (default 10). Renders as a relative-time list.                                                                                                                                               |
| `/monitor report [period]`                  | Aggregate activity across the guild for the last `period:` (`24h` default, `1m`–`30d` accepted). Groups by activity type and top users.                                                                                                                               |
| `/monitor reset <user> [scope]`             | Resets per-user state. `scope:` is `all` (default), `counters`, `snooze`, or `settings`. Cancels in-memory snooze when applicable.                                                                                                                                    |

### Storage surfaces

- **`users_monitoring`** — per-user state. New field `reminderCooldownMs`
  (nullable) is the override target for `/monitor setcooldown`.
  Migration `20260611000013-add-admin-command-surface.cjs` extends
  the validator to allow the new field.
- **`guild_settings`** — NEW collection, one document per guild. Holds
  the channel overrides set by `/monitor setchannel`
  (`alerts.appChannelId`, `alerts.presenceChannelId`) and the
  template overrides set by `/monitor setmessage`
  (`templates.appLaunch.*`, `templates.presenceStatus.*`). Read
  through `guildSettingsService` with a 30-second TTL cache so the
  alert hot path stays fast.

### Override precedence

For both alert channels and templates, the precedence chain is:

1. **Per-guild override** (from `guild_settings`)
2. **Environment variable** (e.g. `APP_ALERTS_CHANNEL_ID`,
   `APP_ALERT_LAUNCH_CHANNEL_TITLE`)
3. **Built-in default** (in `alertTemplates.js` / `presenceAlertTemplates.js`)

The alert services pre-resolve overrides before dispatch and pass
them on the notification payload — that keeps `buildMessage`
synchronous in the notification framework (no DB calls in the
embed-render path).

## User command suite (DAM-20)

`/activity` is the user-facing command group. Every subcommand
operates on the invoker — there is no `user:` option, so there's no
way to manage another user's data from this surface. The DAM-21
guard enforces `level: user` + `guildOnly: true`.

| Subcommand                         | What it does                                                                                                                                                                                                                   |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `/activity optout`                 | Sets `monitoringEnabled=false` on the invoker's record. Existing logs and counters are preserved (data deletion requires an admin via `/monitor reset`). Returns a friendly "already opted out" message when no record exists. |
| `/activity optin`                  | Upserts the invoker's `users_monitoring` record (or re-enables a previously-opted-out one). Stamps `addedBy=<self>` for audit traceability.                                                                                    |
| `/activity status`                 | Returns the invoker's own monitoring profile — current status, last seen, effective idle timeout / cooldown, transition counts, and active snooze. Mirrors `/monitor status user:<self>` but skipping the admin gate.          |
| `/activity snooze [duration]`      | Applies a snooze (DAM-10 `SnoozeService`) for the invoker. Defaults to `SNOOZE_DEFAULT_DURATION_MS` when no `duration:` is supplied. Auto-creates the monitoring record if absent (user engagement implies consent).           |
| `/activity history [type] [limit]` | Reads the invoker's `activity_logs`. Same filter + limit semantics as `/monitor logs` but scoped to self.                                                                                                                      |

## Permission management (DAM-21)

The DAM-21 permission framework wraps EVERY slash command with a
guard that runs BEFORE the command's `execute`. The guard returns
silently on pass and throws a `PermissionDeniedError` on reject;
the interaction handler catches and renders a uniform ephemeral
embed via `renderPermissionDenied`.

### Architecture

```
src/permissions/
├── index.js     # public exports
├── errors.js    # PermissionDeniedError + render
├── guard.js     # runPermissionGuard(command, interaction)
└── roles.js     # hasAdministrator, isGuildOwner, memberHasAnyRole, ...
```

### Decision matrix

| Command descriptor                                     | Pass conditions                                                                  | Failure reason   |
| ------------------------------------------------------ | -------------------------------------------------------------------------------- | ---------------- |
| `level: 'admin'`, DM invocation                        | —                                                                                | `NO_GUILD`       |
| `level: 'admin'`, no member resolved                   | —                                                                                | `NO_MEMBER`      |
| `level: 'admin'`                                       | invoker has `Administrator` perm                                                 | pass             |
| `level: 'admin'`                                       | invoker is guild owner AND `allowOwner !== false`                                | pass             |
| `level: 'admin'`                                       | invoker has any role in `PERMISSIONS_ADMIN_ROLE_IDS` OR per-command `allowRoles` | pass             |
| `level: 'admin'`, none of above                        | —                                                                                | `ADMIN_REQUIRED` |
| `level: 'user'`, `guildOnly: true`, DM                 | —                                                                                | `NO_GUILD`       |
| `level: 'user'`, `requireSelf: true`, target ≠ invoker | —                                                                                | `NOT_SELF`       |
| anything else                                          | —                                                                                | pass             |

### Role-based access control

By default ONLY users with Discord's `Administrator` permission can
run `/monitor *`. To delegate without granting Discord-wide admin:

1. Create a moderator role in Discord (e.g. "Bot Admin").
2. Copy the role ID (Server Settings → Roles → right-click → Copy ID).
3. Set `PERMISSIONS_ADMIN_ROLE_IDS=role-id-1,role-id-2` in `.env`.
4. Restart the bot.

The guard treats global env-level allowlists and per-command
`allowRoles` lists as a UNION — a member needs only one matching
role to pass. Both lists are surfaced in the denial embed's footer
so users know who to ask.

### Error rendering

`renderPermissionDenied(err)` produces an embed with:

- Title from `error.title` (one per reason — "Administrator
  permission required", "Server required", "You can only run this
  for yourself", etc.)
- Description from `error.body` (action-oriented copy that tells
  the user how to gain access).
- Color from `error.severity` (info → blurple, warning → yellow,
  error → red).
- Footer with the command name and (for admin-required errors) the
  list of allowed role mentions.

Set `PERMISSIONS_EPHEMERAL_ERRORS=false` to render permission errors
publicly in the channel — useful in audit-heavy servers.

### Adding the guard to a new command

Every command file in `src/commands/` exports a `permission`
descriptor next to `data` / `execute`:

```12:21:src/commands/activity.js
import { PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';
import { config } from '../config/index.js';
import { ActivityLog, UserMonitoring } from '../database/models/index.js';
import { getSnoozeService } from '../services/snoozeService.js';
import {
  formatDurationHuman,
  getOrCreateMonitoring,
  parseDurationMs,
  replyEmbed,
  toRelativeTimestamp,
  toShortTimestamp,
} from '../utils/commandHelpers.js';
```

The interaction handler at `src/events/interactionCreate.js` runs
the guard automatically — no per-command wiring needed beyond the
descriptor.

### Testing

`scripts/test-permissions.js` exercises the full decision matrix
without Mongo (the permissions module has no DB coupling):

- Pure role helpers (`hasAdministrator`, `isGuildOwner`,
  `memberRoleIds`, `memberHasAnyRole`, `resolveAllowedRoleIds`).
- Error class + renderer for every reason; embed shape, color,
  hint footer.
- Guard: admin pass via Administrator perm / owner bypass / global
  role / per-command role; admin reject via no-perm / no-member /
  DM; user pass with guildOnly; user `requireSelf` allow + deny.

## Activity logging service (DAM-22)

DAM-22 is the centralised facade over `activity_logs` writes. The
underlying event capture (presence transitions, idle timeouts, app
launches) was already implemented in DAM-4/7/12 — this story adds:

- Typed methods that codify the AC's named event classes.
- Three storage optimizations on top of plain writes.
- A general escape hatch for the long tail of audit event types.

### Architecture

```
src/services/activityLoggingService.js   # the service + singleton
src/database/models/ActivityLog.js       # TTL index + pruneMetadata helper
migrations/20260611000014-add-activity-log-ttl.cjs
```

The service has no Discord coupling — it's purely a Mongo-write
optimization layer. Other services consume it via the singleton
(`getActivityLoggingService()`), and tests instantiate their own
`ActivityLoggingService({ ... })` with injected models / clocks.

### Typed methods (AC tasks 1-4)

```js
const svc = getActivityLoggingService();

await svc.logStatusTransition({
  // task 1
  discordUserId,
  guildId,
  previousStatus: 'online',
  currentStatus: 'idle',
  monitoringLevel: 'medium', // for sampling gate
});

await svc.logIdleTimeout({
  // task 2
  discordUserId,
  guildId,
  timeoutMs,
  idleSince,
  idleForMs,
});

await svc.logAppLaunch({
  // task 3
  discordUserId,
  guildId,
  applicationKey,
  applicationId,
  applicationName,
  applicationType,
  sessionId,
});

await svc.logOffline({
  discordUserId,
  guildId, // task 4
  previousStatus: 'idle',
}); // (a typed alias of logStatusTransition w/ currentStatus='offline')
```

For event types not covered by typed methods (member join, DM
reminder sent, alert sent, etc.), use the general escape hatch:

```js
await svc.logEvent({
  activityType: 'dm_reminder_sent',
  discordUserId, guildId,
  metadata: { reminderCount: 1, ... },
});
```

`logEventBatch(events)` issues a single `insertMany` for callers
that already have a batch ready.

### Storage optimizations (AC task 5)

**1. TTL retention.** A `timestamp_ttl` index on `ActivityLog.timestamp`
auto-deletes rows older than `ACTIVITY_LOG_RETENTION_DAYS` (default
90). Migration 14 creates the index with the right `expireAfterSeconds`;
`applyRetentionPolicy()` issues a `collMod` at boot to converge the
value with the current env config — admins can re-tune retention
without dropping the index manually.

**2. Write batching.** When `ACTIVITY_LOG_BATCHING_ENABLED=true`,
writes are buffered in memory and flushed via `insertMany` on a
timer (`ACTIVITY_LOG_FLUSH_INTERVAL_MS`) or when the buffer hits
`ACTIVITY_LOG_BATCH_SIZE`. Tradeoff: lower throughput cost (one
`insertMany` vs N `create()`) for a small window where buffered
rows are unpersisted; the bot drains the buffer in `dispose()`
on graceful shutdown.

The flush method coordinates with in-flight auto-flushes via the
internal `_pendingFlush` promise so callers (and tests) can
deterministically `await flush()` even when an auto-flush is
already running.

**3. Per-level sampling.** When `ACTIVITY_LOG_SAMPLING_ENABLED=true`,
the service drops a fraction (`ACTIVITY_LOG_SAMPLING_DROP_RATIO`) of
`presence_update` rows for users with `monitoringLevel='low'`. Other
event types are NEVER sampled — they're too low-volume and too
important. Disabled by default to preserve full audit fidelity.

**4. Metadata pruning.** Every write strips `null` / `undefined` /
empty-string keys from the metadata object before persistence
(`pruneMetadata` is the underlying helper). Reduces BSON storage
on a high-cardinality collection without hiding any signal — falsy
values like `0` and `false` are preserved.

### Migration to the service

Existing call sites (~13 across the codebase) continue to work
unchanged — they write to `ActivityLog.create()` directly. For new
code, prefer the service. The presence-tracker idle-timeout audit
row is the proof-of-concept call site already migrated:

```215:243:src/services/presenceTracker.js
      // DAM-22: prefer the typed `activityLoggingService.logIdleTimeout`
      // path (with TTL retention, pruning, optional batching). Fall
      // back to a direct `activityLogModel.create` when the service
      // is explicitly disabled (test mode) or not supplied. The
      // behaviour seen by Mongo is identical either way; the service
      // is the recommended path for new code.
      if (isFirstFire) {
        const auditWritePromise =
          activityLoggingService === null
            ? activityLogModel.create({
```

The handler accepts `activityLoggingService` via injection, with
three modes:

- **`undefined`** (default in production): use the singleton at runtime.
- **explicit service**: tests inject a service with mocked options.
- **`null`**: legacy mode — direct `ActivityLog.create()` exactly as
  before DAM-22.

### Testing

`scripts/test-activity-logging.js` covers the surface in seven
sections (67 assertions):

- `pruneMetadata` against null/empty/falsy combinations.
- Typed methods write the right type + metadata + content.
- Metadata pruning at write time.
- Sampling: drops for low-level, preserves medium/high, never
  drops non-`presence_update` types.
- Batching: buffered until flush OR threshold, drained on dispose,
  mixed types in one batch.
- `logEventBatch` bulk path with bad-shape filtering.
- `applyRetentionPolicy` issues `collMod` and the resulting
  `expireAfterSeconds` reflects the requested days.
- `init` / `dispose` lifecycle including timer creation and
  graceful drain.

## Bot lifecycle

Boot order in `src/index.js`:

1. **Install process error handlers** (`unhandledRejection`, `uncaughtException`).
2. **Connect to MongoDB** (`mongoose`).
3. **Run startup validation** (`src/startup/validate.js`):
   - `DISCORD_TOKEN` shape check (3 dot-separated base64url segments).
   - `DISCORD_CLIENT_ID` / `DISCORD_GUILD_ID` are valid Discord snowflakes.
   - MongoDB is in `readyState=1`.
   - REST preflight: `GET /applications/@me` to confirm the token works.
   - Application ID returned by Discord matches `DISCORD_CLIENT_ID`.
4. **Construct `Client`** with the required intents.
5. **Auto-load commands and events** from `src/commands` / `src/events`.
6. **Install shutdown handlers** for `SIGINT` / `SIGTERM`.
7. **Optionally auto-deploy slash commands** if `AUTO_DEPLOY_COMMANDS=true`.
8. **`client.login` with exponential backoff** — retries transient network errors but fails
   fast on `401` / `403` / `TokenInvalid`.

### Reconnection & error handling

| Event               | Handler file                      | Behavior                                               |
| ------------------- | --------------------------------- | ------------------------------------------------------ |
| `ShardReady`        | `src/events/shardReady.js`        | Logs shard id + unavailable guild count                |
| `ShardError`        | `src/events/shardError.js`        | Logs error; discord.js handles reconnection internally |
| `ShardDisconnect`   | `src/events/shardDisconnect.js`   | Logs close code + reason                               |
| `ShardReconnecting` | `src/events/shardReconnecting.js` | Logs reconnection attempt                              |
| `ShardResume`       | `src/events/shardResume.js`       | Logs replayed event count                              |
| `Error` / `Warn`    | `src/events/error.js`, `warn.js`  | Forwarded to the structured logger                     |
| `Invalidated`       | `src/events/invalidated.js`       | Logs and exits with code 1 (let supervisor restart)    |

MongoDB reconnection is handled by `mongoose` itself; `connected` / `disconnected` /
`reconnected` events are logged from `src/database/index.js`.

## Database

### Collections

| Collection         | Purpose                                                                             |
| ------------------ | ----------------------------------------------------------------------------------- |
| `users_monitoring` | Discord users flagged for monitoring (per guild) with level, reason, alert channel. |
| `activity_logs`    | Append-only log of monitored-user activity (messages, voice, member updates, etc.). |
| `presence_logs`    | Append-only log of online/idle/dnd/offline status transitions per monitored user.   |

All collections have JSON Schema validators (`validationAction: "warn"`) and matching indexes
defined in `migrations/`. The `users_monitoring` collection enforces a unique
`(discordUserId, guildId)` index.

### Migrations (`migrate-mongo`)

| Script                      | Description                                    |
| --------------------------- | ---------------------------------------------- |
| `npm run db:migrate`        | Apply all pending migrations                   |
| `npm run db:migrate:status` | Show applied / pending migrations              |
| `npm run db:migrate:down`   | Roll back the most recent migration            |
| `npm run db:migrate:create` | Scaffold a new migration: `… create my-change` |

Migration state is tracked in the `migrations_changelog` collection. Migrations are CommonJS
(`.cjs`) because `migrate-mongo` runs them outside the project's ESM boundary.

### Seeding

`npm run db:seed` upserts a handful of sample monitored users (guild
`000000000000000001`, tag `seed`) and inserts a few `activity_logs` rows tagged
`metadata.seed = true`. Re-runnable — existing seed rows are replaced, not duplicated.

## Adding a slash command

Create a file in `src/commands/` that default-exports `{ data, execute }`:

```js
import { SlashCommandBuilder } from 'discord.js';

export default {
  data: new SlashCommandBuilder().setName('status').setDescription('Show monitor status'),
  async execute(interaction) {
    await interaction.reply('All systems operational.');
  },
};
```

It will be auto-loaded on startup. Run `npm run deploy:commands` to register it with Discord.

## Adding an event handler

Create a file in `src/events/` that default-exports `{ name, once?, execute }`:

```js
import { Events } from 'discord.js';

export default {
  name: Events.GuildCreate,
  async execute(guild) {
    console.log(`Joined guild ${guild.name}`);
  },
};
```

## Available npm scripts

| Script                      | Description                                 |
| --------------------------- | ------------------------------------------- |
| `npm start`                 | Run the bot                                 |
| `npm run dev`               | Run the bot with `--watch` for auto-restart |
| `npm run deploy:commands`   | Register slash commands with Discord        |
| `npm run db:migrate`        | Apply pending MongoDB migrations            |
| `npm run db:migrate:down`   | Roll back the most recent migration         |
| `npm run db:migrate:status` | Show migration status                       |
| `npm run db:migrate:create` | Scaffold a new migration                    |
| `npm run db:seed`           | Insert/refresh sample data                  |
| `npm run lint`              | Lint the codebase with ESLint               |
| `npm run lint:fix`          | Lint and auto-fix where possible            |
| `npm run format`            | Format the codebase with Prettier           |
| `npm run format:check`      | Check formatting without writing            |

## Tooling

- **mongoose** for ODM/models
- **migrate-mongo** for versioned schema/index migrations
- **ESLint** flat config + **Prettier**
- **dotenv** for environment loading

## License

UNLICENSED — internal FiminiCo project.
