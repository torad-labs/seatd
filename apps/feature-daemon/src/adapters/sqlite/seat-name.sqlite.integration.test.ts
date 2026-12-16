import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { runSeatNameRepositoryContract } from "#features/seats/seat-name.repository.contract.ts";
import { SEATD_MIGRATIONS } from "./migrations.ts";
import { createSeatNameRepositorySqlite, SEAT_NAME_PIPE_MIGRATION_SQL } from "./seat-name.sqlite.ts";
import { openSeatdDatabase } from "./seatd-database.ts";

// Each contract test opens its own database, and they all stay open until the file's tests are done.
const openDatabases = new DisposableStack();

afterAll(() => {
  openDatabases.dispose();
});

runSeatNameRepositoryContract("the renames of running seats in seatd.db", () =>
  createSeatNameRepositorySqlite(openDatabases.use(openSeatdDatabase({ path: ":memory:" })).database),
);

const TEMPORARY_ROOT = "/tmp/sqlite-adapter";
/** The schema before the migration that marked the renames of pipe seats. */
const SCHEMA_BEFORE_PIPE_MARK: number = SEATD_MIGRATIONS.indexOf(SEAT_NAME_PIPE_MIGRATION_SQL);

describe("a seatd.db a daemon before the pipe mark left", () => {
  test("reads its renames back as the renames of seats the terminal holder hands on", () => {
    Bun.spawnSync(["mkdir", "-p", TEMPORARY_ROOT]);
    const path = `${TEMPORARY_ROOT}/seat-names-${crypto.randomUUID()}.db`;
    try {
      const older = new Database(path, { create: true, strict: true });
      for (const migration of SEATD_MIGRATIONS.slice(0, SCHEMA_BEFORE_PIPE_MARK)) {
        older.run(migration);
      }
      older.run(`PRAGMA user_version = ${SCHEMA_BEFORE_PIPE_MARK}`);
      older.run("INSERT INTO seat_names (seat, name, episode_id) VALUES ('eli-1', 'seatd-dev-composer', 7)");
      older.close();
      using seatd = openSeatdDatabase({ path });
      expect(createSeatNameRepositorySqlite(seatd.database).list()).toMatchObject([
        { seat: "eli-1", name: "seatd-dev-composer", isPipe: false },
      ]);
    } finally {
      Bun.spawnSync(["rm", "-f", path, `${path}-wal`, `${path}-shm`]);
    }
  });
});
