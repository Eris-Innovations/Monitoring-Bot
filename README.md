# Monitoring-Bot

FiminiCo Discord Monitoring Bot — built on [discord.js v14](https://discord.js.org/) and Node.js 18+.

## Requirements

- **Node.js** `>= 18.0.0` (LTS recommended; tested on Node 24)
- **npm** `>= 9`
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

   Then fill in `DISCORD_TOKEN` and `DISCORD_CLIENT_ID`. Set `DISCORD_GUILD_ID` for fast
   guild-scoped command deployment during development (global commands can take up to an
   hour to propagate).

3. **Deploy slash commands** (run once after adding/changing commands)

   ```bash
   npm run deploy:commands
   ```

4. **Run the bot**

   ```bash
   npm start          # production-style run
   npm run dev        # auto-restarts on file changes
   ```

## Project structure

```
Monitoring-Bot/
├── scripts/
│   └── deploy-commands.js   # Registers slash commands with Discord
├── src/
│   ├── commands/            # Slash command modules (auto-loaded)
│   │   ├── index.js
│   │   └── ping.js
│   ├── config/              # Env loading + validation
│   │   └── index.js
│   ├── events/              # Discord event handlers (auto-loaded)
│   │   ├── index.js
│   │   ├── interactionCreate.js
│   │   └── ready.js
│   ├── services/            # Monitoring services (uptime, alerts, etc.)
│   ├── utils/               # Shared helpers
│   │   └── logger.js
│   └── index.js             # Entry point
├── .env.example
├── .gitignore
├── .prettierignore
├── .prettierrc.json
├── eslint.config.js         # ESLint flat config
└── package.json
```

### Adding a slash command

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

### Adding an event handler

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

| Script                    | Description                                 |
| ------------------------- | ------------------------------------------- |
| `npm start`               | Run the bot                                 |
| `npm run dev`             | Run the bot with `--watch` for auto-restart |
| `npm run deploy:commands` | Register slash commands with Discord        |
| `npm run lint`            | Lint the codebase with ESLint               |
| `npm run lint:fix`        | Lint and auto-fix where possible            |
| `npm run format`          | Format the codebase with Prettier           |
| `npm run format:check`    | Check formatting without writing            |

## Tooling

- **ESLint** flat config (`eslint.config.js`) extending `@eslint/js` recommended, with
  Prettier integration via `eslint-plugin-prettier` and `eslint-config-prettier`.
- **Prettier** for code formatting (`.prettierrc.json`).
- **dotenv** for environment variable loading.

## License

UNLICENSED — internal FiminiCo project.
