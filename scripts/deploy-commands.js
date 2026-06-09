import { readdir } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { REST, Routes } from 'discord.js';
import { config } from '../src/config/index.js';
import { logger } from '../src/utils/logger.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const commandsDir = join(__dirname, '..', 'src', 'commands');

async function loadCommandDefinitions() {
  const files = (await readdir(commandsDir)).filter(
    (file) => file.endsWith('.js') && file !== 'index.js',
  );

  const definitions = [];
  for (const file of files) {
    const fileUrl = pathToFileURL(join(commandsDir, file)).href;
    const { default: command } = await import(fileUrl);
    if (!command?.data) {
      logger.warn(`Skipping ${file}: missing 'data' export`);
      continue;
    }
    definitions.push(command.data.toJSON());
  }
  return definitions;
}

async function main() {
  const body = await loadCommandDefinitions();
  const rest = new REST({ version: '10' }).setToken(config.discord.token);

  const { clientId, guildId } = config.discord;
  const route = guildId
    ? Routes.applicationGuildCommands(clientId, guildId)
    : Routes.applicationCommands(clientId);

  const scope = guildId ? `guild ${guildId}` : 'global';
  logger.info(`Deploying ${body.length} command(s) to ${scope}...`);

  const result = await rest.put(route, { body });
  logger.info(`Successfully deployed ${result.length} command(s).`);
}

main().catch((error) => {
  logger.error('Failed to deploy commands', error);
  process.exit(1);
});
