import { readdir } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { REST, Routes } from 'discord.js';
import { config } from '../config/index.js';
import { logger } from '../utils/logger.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const COMMANDS_DIR = join(__dirname, '..', 'commands');

export async function loadCommandDefinitions() {
  const files = (await readdir(COMMANDS_DIR)).filter(
    (file) => file.endsWith('.js') && file !== 'index.js',
  );

  const definitions = [];
  for (const file of files) {
    const fileUrl = pathToFileURL(join(COMMANDS_DIR, file)).href;
    const { default: command } = await import(fileUrl);
    if (!command?.data) {
      logger.warn(`Skipping ${file}: missing 'data' export`);
      continue;
    }
    definitions.push(command.data.toJSON());
  }
  return definitions;
}

export async function deployCommands({ scope = 'auto' } = {}) {
  const { clientId, guildId, token } = config.discord;
  const useGuild = scope === 'guild' || (scope === 'auto' && Boolean(guildId));
  if (useGuild && !guildId) {
    throw new Error('Cannot deploy guild-scoped commands without DISCORD_GUILD_ID set.');
  }

  const body = await loadCommandDefinitions();
  const rest = new REST({ version: '10' }).setToken(token);
  const route = useGuild
    ? Routes.applicationGuildCommands(clientId, guildId)
    : Routes.applicationCommands(clientId);

  const target = useGuild ? `guild ${guildId}` : 'global';
  logger.info(`Deploying ${body.length} command(s) to ${target}...`);
  const result = await rest.put(route, { body });
  logger.info(`Successfully deployed ${result.length} command(s) to ${target}.`);
  return result;
}
