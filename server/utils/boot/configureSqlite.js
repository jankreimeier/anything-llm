const prisma = require("../prisma");

const LOG_PREFIX = "\x1b[36m[SQLite]\x1b[0m";

/**
 * Puts the SQLite database into WAL journal mode.
 *
 * The server, the embedding worker and the background jobs each open their own
 * connections to the same database file. In SQLite's default rollback-journal
 * mode a writer locks every reader out while it commits (and as soon as a large
 * transaction spills to disk), so a long write makes concurrent queries wait
 * out the 5s busy timeout and fail with "database is locked". In WAL mode
 * readers keep working while a write is in progress.
 *
 * The journal mode is stored in the database file, so setting it once here
 * applies to every connection that opens the file afterwards, including the
 * ones in worker processes.
 *
 * Set DISABLE_SQLITE_WAL="true" to switch back to the rollback journal, for
 * example when the storage directory is on a network filesystem, where WAL
 * is not supported.
 *
 * Does nothing when Prisma is configured for a database other than SQLite.
 * @param {import("@prisma/client").PrismaClient} client
 * @returns {Promise<string|null>} the journal mode now in effect, or null if it could not be read or set.
 */
async function configureSqlite(client = prisma) {
  // _activeProvider is internal to Prisma. If a future version drops it we
  // still try: a PRAGMA against a non-SQLite database fails and is caught below.
  if (client?._activeProvider && client._activeProvider !== "sqlite")
    return null;

  const target = process.env.DISABLE_SQLITE_WAL === "true" ? "delete" : "wal";
  try {
    // PRAGMA journal_mode returns a row, which $executeRaw rejects on SQLite.
    const rows = await client.$queryRawUnsafe(
      `PRAGMA journal_mode = ${target.toUpperCase()};`
    );
    const mode = String(rows?.[0]?.journal_mode ?? "").toLowerCase() || null;

    if (mode !== target) {
      console.warn(
        `${LOG_PREFIX} Requested journal_mode=${target} but SQLite reports "${mode}". Concurrent reads and writes may fail with "database is locked".`
      );
    } else {
      console.log(`${LOG_PREFIX} journal_mode=${mode}`);
    }
    return mode;
  } catch (e) {
    console.error(
      `${LOG_PREFIX} Could not set journal_mode=${target}:`,
      e.message
    );
    return null;
  }
}

module.exports = configureSqlite;
