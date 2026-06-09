require('dotenv').config();

if (!process.env.MONGODB_URI || !process.env.MONGODB_DB_NAME) {
  throw new Error(
    'MONGODB_URI and MONGODB_DB_NAME must be set. Copy .env.example to .env and fill in values.',
  );
}

module.exports = {
  mongodb: {
    url: process.env.MONGODB_URI,
    databaseName: process.env.MONGODB_DB_NAME,
    options: {
      serverSelectionTimeoutMS: 10000,
    },
  },
  migrationsDir: 'migrations',
  changelogCollectionName: 'migrations_changelog',
  lockCollectionName: 'migrations_lock',
  lockTtl: 0,
  migrationFileExtension: '.cjs',
  useFileHash: false,
  moduleSystem: 'commonjs',
};
