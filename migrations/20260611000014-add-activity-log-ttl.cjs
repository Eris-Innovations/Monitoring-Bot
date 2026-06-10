/**
 * DAM-22: TTL retention index for activity_logs.
 *
 * Adds a TTL index on `timestamp` so Mongo's TTL monitor automatically
 * deletes rows older than `ACTIVITY_LOG_RETENTION_DAYS` (default 90).
 *
 * Why a migration and not just rely on Mongoose's schema.index() boot
 * call? Two reasons:
 *
 *   1. The expireAfterSeconds value depends on env config, which the
 *      Mongoose schema can't read at definition time. The migration
 *      runs WITH env loaded (the migrate-mongo runner sources .env),
 *      so it sees the correct value.
 *
 *   2. If an operator changes ACTIVITY_LOG_RETENTION_DAYS, the
 *      service issues a `collMod` to update the index in place at
 *      boot. The migration is the FIRST time the index is created;
 *      the service is the FAST PATH for tuning it later without a
 *      restart of Mongo.
 *
 * The `down` migration drops the index. Existing rows are not
 * deleted — only Mongo's auto-expiry behavior reverts.
 */

const COLLECTION = 'activity_logs';
const INDEX_NAME = 'timestamp_ttl';

function readRetentionSeconds() {
  // Pull from the same env var the runtime config reads. Default
  // matches `src/config/index.js`.
  const raw = parseInt(process.env.ACTIVITY_LOG_RETENTION_DAYS ?? '90', 10);
  if (!Number.isFinite(raw) || raw < 0) return 90 * 86400;
  return raw * 86400;
}

module.exports = {
  async up(db) {
    const expireAfterSeconds = readRetentionSeconds();

    // List existing indexes so we can detect (and replace) an old
    // one with a stale expire value. Mongo doesn't allow editing
    // expireAfterSeconds via createIndex — we have to drop + recreate
    // OR use collMod. We use the drop+recreate path because the
    // index spec also changes shape (older deployments may have it
    // unnamed); collMod requires the index to already exist with
    // the right name + key.
    let existing = null;
    try {
      const indexes = await db.collection(COLLECTION).indexes();
      existing = indexes.find((idx) => idx.name === INDEX_NAME);
    } catch {
      // Collection may not exist yet — that's fine; createIndex below
      // will create it implicitly.
    }
    if (existing) {
      // If the existing index's expireAfterSeconds already matches,
      // skip the recreate (cheaper, no rebuild).
      if (existing.expireAfterSeconds !== expireAfterSeconds) {
        await db
          .collection(COLLECTION)
          .dropIndex(INDEX_NAME)
          .catch(() => {});
        await db
          .collection(COLLECTION)
          .createIndex(
            { timestamp: 1 },
            { name: INDEX_NAME, expireAfterSeconds, background: true },
          );
      }
    } else {
      await db
        .collection(COLLECTION)
        .createIndex({ timestamp: 1 }, { name: INDEX_NAME, expireAfterSeconds, background: true });
    }
  },

  async down(db) {
    await db
      .collection(COLLECTION)
      .dropIndex(INDEX_NAME)
      .catch((err) => {
        // Already gone — fine.
        if (err?.codeName !== 'IndexNotFound' && err?.code !== 27) throw err;
      });
  },
};
