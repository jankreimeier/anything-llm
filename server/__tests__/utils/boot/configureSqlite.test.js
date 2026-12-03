/* eslint-env jest */
const fs = require("fs");
const os = require("os");
const path = require("path");
const { PrismaClient } = require("@prisma/client");
const configureSqlite = require("../../../utils/boot/configureSqlite");

function fakeClient({ provider = "sqlite", reportedMode, error } = {}) {
  return {
    _activeProvider: provider,
    $queryRawUnsafe: jest.fn(async (sql) => {
      if (error) throw error;
      const requested = sql.match(/journal_mode = (\w+)/)[1].toLowerCase();
      return [{ journal_mode: reportedMode ?? requested }];
    }),
  };
}

describe("configureSqlite", () => {
  const originalEnv = process.env.DISABLE_SQLITE_WAL;

  beforeEach(() => {
    delete process.env.DISABLE_SQLITE_WAL;
    jest.spyOn(console, "log").mockImplementation(() => {});
    jest.spyOn(console, "warn").mockImplementation(() => {});
    jest.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (originalEnv === undefined) delete process.env.DISABLE_SQLITE_WAL;
    else process.env.DISABLE_SQLITE_WAL = originalEnv;
  });

  it("switches the database to WAL by default", async () => {
    const client = fakeClient();
    await expect(configureSqlite(client)).resolves.toBe("wal");
    expect(client.$queryRawUnsafe).toHaveBeenCalledWith(
      "PRAGMA journal_mode = WAL;"
    );
    expect(console.warn).not.toHaveBeenCalled();
  });

  it("switches back to the rollback journal when DISABLE_SQLITE_WAL is true", async () => {
    process.env.DISABLE_SQLITE_WAL = "true";
    const client = fakeClient();
    await expect(configureSqlite(client)).resolves.toBe("delete");
    expect(client.$queryRawUnsafe).toHaveBeenCalledWith(
      "PRAGMA journal_mode = DELETE;"
    );
  });

  it("does nothing when Prisma is not using SQLite", async () => {
    const client = fakeClient({ provider: "postgresql" });
    await expect(configureSqlite(client)).resolves.toBeNull();
    expect(client.$queryRawUnsafe).not.toHaveBeenCalled();
  });

  it("warns when SQLite keeps a different journal mode", async () => {
    // e.g. WAL is refused on some network filesystems
    const client = fakeClient({ reportedMode: "delete" });
    await expect(configureSqlite(client)).resolves.toBe("delete");
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'Requested journal_mode=wal but SQLite reports "delete"'
      )
    );
  });

  it("logs and continues booting when the pragma fails", async () => {
    const client = fakeClient({ error: new Error("database is locked") });
    await expect(configureSqlite(client)).resolves.toBeNull();
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("Could not set journal_mode=wal"),
      "database is locked"
    );
  });

  describe("against a real SQLite file", () => {
    let dir;
    const clients = [];
    const open = (dbPath) => {
      const client = new PrismaClient({
        datasources: { db: { url: `file:${dbPath}` } },
      });
      clients.push(client);
      return client;
    };

    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "allm-sqlite-"));
    });

    afterEach(async () => {
      await Promise.all(clients.splice(0).map((c) => c.$disconnect()));
      fs.rmSync(dir, { recursive: true, force: true });
    });

    it("persists WAL in the database file for connections opened later", async () => {
      const dbPath = path.join(dir, "test.db");
      const first = open(dbPath);
      await expect(configureSqlite(first)).resolves.toBe("wal");
      await first.$disconnect();

      // A separate client stands in for a worker process opening the same file.
      const later = open(dbPath);
      const [{ journal_mode }] = await later.$queryRawUnsafe(
        "PRAGMA journal_mode;"
      );
      expect(journal_mode).toBe("wal");
    });

    it("can switch an existing WAL database back to the rollback journal", async () => {
      const dbPath = path.join(dir, "test.db");
      await configureSqlite(open(dbPath));

      process.env.DISABLE_SQLITE_WAL = "true";
      await expect(configureSqlite(open(dbPath))).resolves.toBe("delete");
    });
  });
});
