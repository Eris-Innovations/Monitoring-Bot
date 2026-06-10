import { Client, DiscordAPIError, GatewayIntentBits, Partials } from 'discord.js';
import { config } from './config/index.js';
import { logger } from './utils/logger.js';
import { retryWithBackoff } from './utils/retry.js';
import { loadCommands } from './commands/index.js';
import { registerEvents } from './events/index.js';
import { connectDatabase, disconnectDatabase } from './database/index.js';
import { runStartupValidation, StartupValidationError } from './startup/validate.js';
import { deployCommands } from './services/commandDeployer.js';
import { resetPresenceTrackerSingleton } from './services/presenceTracker.js';
import { resetReminderServiceSingleton, setReminderClient } from './services/reminderService.js';
import { resetAlertServiceSingleton, setAlertClient } from './services/alertService.js';
import {
  resetPresenceAlertServiceSingleton,
  setPresenceAlertClient,
} from './services/presenceAlertService.js';
import { resetNotificationServiceSingleton } from './notifications/index.js';
import { resetSnoozeServiceSingleton } from './services/snoozeService.js';
import { resetGuildSettingsServiceSingleton } from './services/guildSettingsService.js';

function isFatalLoginError(error) {
  if (error instanceof StartupValidationError) return true;
  if (error instanceof DiscordAPIError) {
    return [401, 403].includes(error.status);
  }
  if (error?.code === 'TokenInvalid' || error?.message?.includes('TOKEN_INVALID')) return true;
  return false;
}

async function loginWithRetry(client) {
  const { loginMaxAttempts, loginInitialDelayMs, loginMaxDelayMs } = config.startup;

  await retryWithBackoff(() => client.login(config.discord.token), {
    maxAttempts: loginMaxAttempts,
    initialDelayMs: loginInitialDelayMs,
    maxDelayMs: loginMaxDelayMs,
    shouldRetry: (error) => !isFatalLoginError(error),
    onRetry: (error, attempt, delayMs) => {
      logger.warn(
        `Login attempt ${attempt}/${loginMaxAttempts} failed (${error?.message || error}). ` +
          `Retrying in ${delayMs}ms...`,
      );
    },
  });
}

function installProcessErrorHandlers() {
  process.on('unhandledRejection', (reason) => {
    logger.error('Unhandled promise rejection', reason);
  });
  process.on('uncaughtException', (error) => {
    logger.error('Uncaught exception', error);
  });
}

function installShutdownHandlers(client) {
  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`Received ${signal}. Shutting down...`);
    try {
      resetPresenceTrackerSingleton();
      resetReminderServiceSingleton();
      resetAlertServiceSingleton();
      resetPresenceAlertServiceSingleton();
      resetNotificationServiceSingleton();
      resetSnoozeServiceSingleton();
      resetGuildSettingsServiceSingleton();
    } catch (error) {
      logger.error('Error disposing presence/reminder/snooze services', error);
    }
    try {
      await client.destroy();
    } catch (error) {
      logger.error('Error destroying Discord client', error);
    }
    try {
      await disconnectDatabase();
    } catch (error) {
      logger.error('Error disconnecting from MongoDB', error);
    }
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

async function main() {
  installProcessErrorHandlers();

  logger.info(`Starting bot in ${config.env} mode...`);

  await connectDatabase();
  await runStartupValidation();

  const intents = [GatewayIntentBits.Guilds];
  const needsGuildMembers = config.presence.enabled || config.members.enabled;
  if (config.presence.enabled) {
    intents.push(GatewayIntentBits.GuildPresences);
    logger.info(
      'Presence tracking enabled — requesting privileged GuildPresences intent. ' +
        'Ensure "PRESENCE INTENT" is ON in Developer Portal > Bot > "Privileged Gateway Intents".',
    );
  }
  if (needsGuildMembers) {
    intents.push(GatewayIntentBits.GuildMembers);
    logger.info(
      'Member/presence tracking enabled — requesting privileged GuildMembers intent. ' +
        'Ensure "SERVER MEMBERS INTENT" is ON in Developer Portal > Bot > "Privileged Gateway Intents".',
    );
  }

  // DAM-10: DM reactions for snooze. Partials are required so reactions to
  // messages from before this session's cache are still delivered (e.g. a user
  // reacting to a DM the bot sent yesterday after a restart).
  const partials = [];
  if (config.snooze.enabled && config.snooze.reactEnabled) {
    intents.push(GatewayIntentBits.DirectMessageReactions);
    partials.push(Partials.Message, Partials.Channel, Partials.Reaction);
    logger.info(
      `Snooze react enabled (emoji ${config.snooze.emoji}) — requesting ` +
        'DirectMessageReactions intent + Message/Channel/Reaction partials.',
    );
  }

  const client = new Client({ intents, partials });
  setReminderClient(client);
  setAlertClient(client);
  setPresenceAlertClient(client);

  await loadCommands(client);
  await registerEvents(client);
  installShutdownHandlers(client);

  if (config.discord.autoDeployCommands) {
    logger.info('AUTO_DEPLOY_COMMANDS=true — deploying slash commands before login...');
    try {
      await deployCommands({ scope: 'auto' });
    } catch (error) {
      logger.error('Auto-deploy of commands failed; continuing startup anyway.', error);
    }
  }

  await loginWithRetry(client);
}

main().catch(async (error) => {
  if (error instanceof StartupValidationError) {
    logger.error(`Startup validation failed: ${error.message}`);
  } else {
    logger.error('Failed to start bot', error);
  }
  try {
    await disconnectDatabase();
  } catch (cleanupError) {
    logger.error('Error during cleanup', cleanupError);
  }
  process.exit(1);
});
