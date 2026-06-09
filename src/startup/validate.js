import { REST, Routes, DiscordAPIError } from 'discord.js';
import { config } from '../config/index.js';
import { logger } from '../utils/logger.js';
import { mongoose } from '../database/index.js';

const SNOWFLAKE_REGEX = /^\d{17,20}$/;
const TOKEN_REGEX = /^[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{20,}$/;

class StartupValidationError extends Error {
  constructor(message, { hint } = {}) {
    super(hint ? `${message}\n  Hint: ${hint}` : message);
    this.name = 'StartupValidationError';
  }
}

function validateTokenShape() {
  const token = config.discord.token;
  if (!TOKEN_REGEX.test(token)) {
    throw new StartupValidationError('DISCORD_TOKEN does not look like a valid bot token.', {
      hint:
        'Bot tokens are 3 dot-separated base64url segments. Copy yours from the Discord ' +
        'Developer Portal > Your App > Bot > "Reset Token".',
    });
  }
}

function validateClientId() {
  const clientId = config.discord.clientId;
  if (!SNOWFLAKE_REGEX.test(clientId)) {
    throw new StartupValidationError(
      `DISCORD_CLIENT_ID "${clientId}" is not a valid Discord snowflake (17-20 digit numeric ID).`,
      { hint: 'Copy the Application ID from Developer Portal > Your App > General Information.' },
    );
  }
}

function validateGuildId() {
  const { guildId } = config.discord;
  if (guildId && !SNOWFLAKE_REGEX.test(guildId)) {
    throw new StartupValidationError(
      `DISCORD_GUILD_ID "${guildId}" is not a valid Discord snowflake.`,
      { hint: 'Leave DISCORD_GUILD_ID blank to deploy commands globally instead.' },
    );
  }
}

function validateDatabaseConnection() {
  if (mongoose.connection.readyState !== 1) {
    throw new StartupValidationError(
      `MongoDB is not connected (readyState=${mongoose.connection.readyState}).`,
      { hint: 'Ensure connectDatabase() resolved successfully before validation runs.' },
    );
  }
}

async function preflightDiscordRest() {
  const rest = new REST({ version: '10' }).setToken(config.discord.token);
  try {
    const app = await rest.get(Routes.oauth2CurrentApplication());
    return app;
  } catch (error) {
    if (error instanceof DiscordAPIError && error.status === 401) {
      throw new StartupValidationError('Discord rejected the bot token (HTTP 401 Unauthorized).', {
        hint:
          'The token is malformed, revoked, or belongs to a different application. ' +
          'Regenerate it in the Developer Portal and update DISCORD_TOKEN.',
      });
    }
    throw new StartupValidationError(`Discord REST preflight failed: ${error?.message || error}`, {
      hint: 'Check network connectivity and Discord API status at https://discordstatus.com.',
    });
  }
}

function verifyAppMatchesClientId(app) {
  if (app?.id && app.id !== config.discord.clientId) {
    throw new StartupValidationError(
      `DISCORD_CLIENT_ID (${config.discord.clientId}) does not match the application ID ` +
        `(${app.id}) the token belongs to.`,
      { hint: 'Update DISCORD_CLIENT_ID to match the bot whose token you are using.' },
    );
  }
}

export async function runStartupValidation() {
  logger.info('Running startup validation...');
  validateTokenShape();
  validateClientId();
  validateGuildId();
  validateDatabaseConnection();

  const app = await preflightDiscordRest();
  verifyAppMatchesClientId(app);

  logger.info(
    `Startup validation OK: app="${app.name}" (id=${app.id}), ` +
      `owner=${app.owner?.username ?? 'unknown'}.`,
  );
  return app;
}

export { StartupValidationError };
