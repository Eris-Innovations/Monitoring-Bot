import { Events, MessageFlags } from 'discord.js';
import { config } from '../config/index.js';
import { logger } from '../utils/logger.js';
import {
  isPermissionError,
  renderPermissionDenied,
  runPermissionGuard,
} from '../permissions/index.js';

/**
 * DAM-21: Interaction entry point. Runs the permission guard BEFORE
 * dispatching the command's `execute`. Three failure paths:
 *
 *   - PermissionDeniedError → render a friendly ephemeral embed
 *     (uses `renderPermissionDenied` so the shape stays consistent
 *      across all command groups + future surfaces).
 *
 *   - Generic exception inside execute → log + ephemeral error reply.
 *     Avoids leaking stack traces to end users.
 *
 *   - Unknown command → warn-only, no reply (Discord retries cache
 *     mismatches; a reply for an unknown command is just noise).
 */
export default {
  name: Events.InteractionCreate,
  once: false,
  async execute(interaction) {
    if (!interaction.isChatInputCommand()) return;

    const command = interaction.client.commands.get(interaction.commandName);
    if (!command) {
      logger.warn(`Received unknown command: /${interaction.commandName}`);
      return;
    }

    // DAM-21: gate every command on its permission descriptor. The
    // guard returns silently on pass; throws PermissionDeniedError on
    // reject. We catch BEFORE wrapping the rest in the broader
    // try/catch so the permission-denied response stays tightly
    // scoped (and doesn't surface as a generic "command failed").
    try {
      await runPermissionGuard(command, interaction);
    } catch (error) {
      if (isPermissionError(error)) {
        const payload = renderPermissionDenied(error, {
          commandName: interaction.commandName,
        });
        // Default ephemeral per DAM-21 config (PERMISSIONS_EPHEMERAL_ERRORS).
        // Operators can flip to public for audit-heavy servers.
        if (config?.permissions?.ephemeralErrors !== false) {
          payload.ephemeral = true;
        }
        if (interaction.replied || interaction.deferred) {
          await interaction.followUp(payload).catch(() => {});
        } else {
          await interaction.reply(payload).catch(() => {});
        }
        return;
      }
      // Guard threw something unexpected — fall through to generic
      // error handling so we don't silently swallow it.
      logger.error(`Permission guard for /${interaction.commandName} threw`, error);
    }

    try {
      await command.execute(interaction);
    } catch (error) {
      logger.error(`Error executing /${interaction.commandName}`, error);

      const reply = {
        content: 'There was an error while executing this command.',
        flags: MessageFlags.Ephemeral,
      };
      if (interaction.replied || interaction.deferred) {
        await interaction.followUp(reply).catch(() => {});
      } else {
        await interaction.reply(reply).catch(() => {});
      }
    }
  },
};
