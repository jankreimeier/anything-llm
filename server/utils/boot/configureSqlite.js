const prisma = require("../prisma");

const LOG_PREFIX = "\x1b[36m[SQLite]\x1b[0m";
const TRUTHY = ["true", "1", "yes"];
const FALSY = ["false", "0", "no"];

/**
 * Reads ENABLE_SQLITE_WAL.
 * @returns {"wal"|"delete"|null} the journal mode to set, or null to leave the database as it is.
 */
function requestedJournalMode() {
  const value = String(process.env.ENABLE_SQLITE_WAL ?? "")
    .trim()
    .toLowerCase();
  if (TRUTHY.includes(value)) return "wal";
  if (FALSY.includes(value)) return "delete";
  if (value)
    console.warn(
      `${LOG_PREFIX} Ignoring ENABLE_SQLITE_WAL="${process.env.ENABLE_SQLITE_WAL}". Use "true" or "false".`
    );
  return null;
}

/**
 * Opt-in: puts the SQLite database into WAL journal mode when
 * ENABLE_SQLITE_WAL="true", and back into the default rollback journal when
 * ENABLE_SQLITE_WAL="false". When the variable is unset the database is left
 * as it is.
 *
 * The server, the embedding worker and the background jobs each open their own
 * connections to the same database file. In the rollback-journal mode a writer
 * locks every reader out while it commits (and as soon as a large transaction
 * spills to disk), so a long write makes concurrent queries wait out the 5s
 * busy timeout and fail with "database is locked". In WAL mode readers keep
 * working while a write is in progress.
 *
 * The journal mode is stored in the database file, so setting it once here
 * applies to every connection that opens the file afterwards, including the
 * ones in worker processes.
 *
 * WAL is opt-in because it is only safe when every connection is on the same
 * host and the filesystem supports SQLite's shared-memory file (-shm). SQLite
 * does not detect network filesystems (NFS, SMB) and will report "wal" there
 * too, so this cannot be checked automatically. In WAL mode recent commits can
 * also live only in anythingllm.db-wal, so backups must copy it together with
 * anythingllm.db.
 *
 * Does nothing when Prisma is configured for a database other than SQLite.
 * @param {import("@prisma/client").PrismaClient} client
 * @returns {Promise<string|null>} the journal mode now in effect, or null if nothing was changed or it could not be set.
 */
async function configureSqlite(client = prisma) {
  const target = requestedJournalMode();
  if (!target) return null;

  // _activeProvider is internal to Prisma. If a future version drops it we
  // still try: a PRAGMA against a non-SQLite database fails and is caught below.
  if (client?._activeProvider && client._activeProvider !== "sqlite")
    return null;

  try {
    // PRAGMA journal_mode returns a row, which $executeRaw rejects on SQLite.
    const rows = await client.$queryRawUnsafe(
      `PRAGMA journal_mode = ${target.toUpperCase()};`
    );
    const mode = String(rows?.[0]?.journal_mode ?? "").toLowerCase() || null;

    if (mode !== target) {
      // e.g. another connection held a lock, or an in-memory database.
      console.warn(
        `${LOG_PREFIX} Requested journal_mode=${target} but SQLite reports "${mode}".`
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
