import { connectDatabase, disconnectDatabase, mongoose } from '../src/database/index.js';
import { logger } from '../src/utils/logger.js';

async function main() {
  await connectDatabase();
  const db = mongoose.connection.db;

  const collections = (await db.listCollections().toArray()).map((c) => c.name).sort();
  logger.info(`Collections: ${JSON.stringify(collections)}`);

  for (const name of ['users_monitoring', 'activity_logs']) {
    const count = await db.collection(name).countDocuments();
    const indexes = (await db.collection(name).indexes()).map((i) => i.name);
    logger.info(`${name}: count=${count}, indexes=${JSON.stringify(indexes)}`);
  }

  await disconnectDatabase();
}

main().catch((error) => {
  logger.error('Inspect failed', error);
  process.exit(1);
});
