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
  const originalEnv = process.env.ENABLE_SQLITE_WAL;

  beforeEach(() => {
    delete process.env.ENABLE_SQLITE_WAL;
    jest.spyOn(console, "log").mockImplementation(() => {});
    jest.spyOn(console, "warn").mockImplementation(() => {});
    jest.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (originalEnv === undefined) delete process.env.ENABLE_SQLITE_WAL;
    else process.env.ENABLE_SQLITE_WAL = originalEnv;
  });

  it("leaves the database alone when ENABLE_SQLITE_WAL is not set", async () => {
    const client = fakeClient();
    await expect(configureSqlite(client)).resolves.toBeNull();
    expect(client.$queryRawUnsafe).not.toHaveBeenCalled();
  });

  it.each(["true", "TRUE", "1", "yes", " true "])(
    "switches to WAL when ENABLE_SQLITE_WAL=%p",
    async (value) => {
      process.env.ENABLE_SQLITE_WAL = value;
      const client = fakeClient();
      await expect(configureSqlite(client)).resolves.toBe("wal");
      expect(client.$queryRawUnsafe).toHaveBeenCalledWith(
        "PRAGMA journal_mode = WAL;"
      );
    }
  );

  it.each(["false", "0", "no"])(
    "switches back to the rollback journal when ENABLE_SQLITE_WAL=%p",
    async (value) => {
      process.env.ENABLE_SQLITE_WAL = value;
      const client = fakeClient();
      await expect(configureSqlite(client)).resolves.toBe("delete");
      expect(client.$queryRawUnsafe).toHaveBeenCalledWith(
        "PRAGMA journal_mode = DELETE;"
      );
    }
  );

  it("warns about and ignores an unrecognised value", async () => {
    process.env.ENABLE_SQLITE_WAL = "sometimes";
    const client = fakeClient();
    await expect(configureSqlite(client)).resolves.toBeNull();
    expect(client.$queryRawUnsafe).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('Ignoring ENABLE_SQLITE_WAL="sometimes"')
    );
  });

  it("does nothing when Prisma is not using SQLite", async () => {
    process.env.ENABLE_SQLITE_WAL = "true";
    const client = fakeClient({ provider: "postgresql" });
    await expect(configureSqlite(client)).resolves.toBeNull();
    expect(client.$queryRawUnsafe).not.toHaveBeenCalled();
  });

  it("warns when SQLite keeps a different journal mode", async () => {
    // e.g. another connection held a lock
    process.env.ENABLE_SQLITE_WAL = "true";
    const client = fakeClient({ reportedMode: "delete" });
    await expect(configureSqlite(client)).resolves.toBe("delete");
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'Requested journal_mode=wal but SQLite reports "delete"'
      )
    );
  });

  it("logs and continues booting when the pragma fails", async () => {
    process.env.ENABLE_SQLITE_WAL = "true";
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
    const journalMode = async (client) =>
      (await client.$queryRawUnsafe("PRAGMA journal_mode;"))[0].journal_mode;

    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "allm-sqlite-"));
    });

    afterEach(async () => {
      await Promise.all(clients.splice(0).map((c) => c.$disconnect()));
      fs.rmSync(dir, { recursive: true, force: true });
    });

    it("keeps the default rollback journal when not enabled", async () => {
      const dbPath = path.join(dir, "test.db");
      const client = open(dbPath);
      await configureSqlite(client);
      expect(await journalMode(client)).toBe("delete");
    });

    it("persists WAL in the database file for connections opened later", async () => {
      process.env.ENABLE_SQLITE_WAL = "true";
      const dbPath = path.join(dir, "test.db");
      const first = open(dbPath);
      await expect(configureSqlite(first)).resolves.toBe("wal");
      await first.$disconnect();

      // A separate client stands in for a worker process opening the same file.
      expect(await journalMode(open(dbPath))).toBe("wal");
    });

    it("can switch an existing WAL database back to the rollback journal", async () => {
      const dbPath = path.join(dir, "test.db");
      process.env.ENABLE_SQLITE_WAL = "true";
      await configureSqlite(open(dbPath));

      process.env.ENABLE_SQLITE_WAL = "false";
      await expect(configureSqlite(open(dbPath))).resolves.toBe("delete");
    });
  });
});
