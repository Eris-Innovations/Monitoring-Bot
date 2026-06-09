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
│   ├── config/                    # Env loading + validation
│   ├── database/
│   │   ├── index.js               # Mongoose connection (singleton)
│   │   └── models/
│   │       ├── UserMonitoring.js
│   │       ├── ActivityLog.js
│   │       └── index.js
│   ├── events/                    # Discord event handlers (auto-loaded)
│   ├── services/                  # Monitoring services (uptime, alerts, etc.)
│   ├── utils/
│   │   └── logger.js
│   └── index.js                   # Entry point
├── .env.example
├── eslint.config.js               # ESLint flat config
├── migrate-mongo-config.cjs       # migrate-mongo config
└── package.json
```

## Database

### Collections

| Collection         | Purpose                                                                             |
| ------------------ | ----------------------------------------------------------------------------------- |
| `users_monitoring` | Discord users flagged for monitoring (per guild) with level, reason, alert channel. |
| `activity_logs`    | Append-only log of monitored-user activity (messages, voice, member updates, etc.). |

Both collections have JSON Schema validators (`validationAction: "warn"`) and matching indexes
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
