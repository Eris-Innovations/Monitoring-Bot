import { readdir } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { Collection } from 'discord.js';
import { logger } from '../utils/logger.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

export async function loadCommands(client) {
  client.commands = new Collection();

  const files = (await readdir(__dirname)).filter(
    (file) => file.endsWith('.js') && file !== 'index.js',
  );

  for (const file of files) {
    const fileUrl = pathToFileURL(join(__dirname, file)).href;
    const module = await import(fileUrl);
    const command = module.default;

    if (!command?.data || typeof command.execute !== 'function') {
      logger.warn(`Skipping invalid command file: ${file}`);
      continue;
    }

    client.commands.set(command.data.name, command);
    logger.debug(`Loaded command: /${command.data.name}`);
  }

  logger.info(`Loaded ${client.commands.size} command(s).`);
}
