import { readdir } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { logger } from '../utils/logger.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

export async function registerEvents(client) {
  const files = (await readdir(__dirname)).filter(
    (file) => file.endsWith('.js') && file !== 'index.js',
  );

  let registered = 0;
  for (const file of files) {
    const fileUrl = pathToFileURL(join(__dirname, file)).href;
    const module = await import(fileUrl);
    const event = module.default;

    if (!event?.name || typeof event.execute !== 'function') {
      logger.warn(`Skipping invalid event file: ${file}`);
      continue;
    }

    if (event.once) {
      client.once(event.name, (...args) => event.execute(...args));
    } else {
      client.on(event.name, (...args) => event.execute(...args));
    }
    logger.debug(`Registered event: ${event.name}`);
    registered += 1;
  }

  logger.info(`Registered ${registered} event listener(s).`);
}
