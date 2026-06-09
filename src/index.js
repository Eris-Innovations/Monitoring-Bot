import { Client, GatewayIntentBits } from 'discord.js';
import { config } from './config/index.js';
import { logger } from './utils/logger.js';
import { loadCommands } from './commands/index.js';
import { registerEvents } from './events/index.js';

async function main() {
  const client = new Client({
    intents: [GatewayIntentBits.Guilds],
  });

  await loadCommands(client);
  await registerEvents(client);

  process.on('unhandledRejection', (reason) => {
    logger.error('Unhandled promise rejection', reason);
  });
  process.on('uncaughtException', (error) => {
    logger.error('Uncaught exception', error);
  });

  const shutdown = async (signal) => {
    logger.info(`Received ${signal}. Shutting down...`);
    try {
      await client.destroy();
    } finally {
      process.exit(0);
    }
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  logger.info(`Starting bot in ${config.env} mode...`);
  await client.login(config.discord.token);
}

main().catch((error) => {
  logger.error('Failed to start bot', error);
  process.exit(1);
});
