import { deployCommands } from '../src/services/commandDeployer.js';
import { logger } from '../src/utils/logger.js';

const scopeArg = process.argv[2];
const scope = scopeArg === 'global' || scopeArg === 'guild' ? scopeArg : 'auto';

deployCommands({ scope }).catch((error) => {
  logger.error('Failed to deploy commands', error);
  process.exit(1);
});
