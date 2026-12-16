import { createDaemonRunRepositorySqlite } from "#adapters/sqlite/daemon-run.sqlite.ts";
import { createEpisodeRepositorySqlite } from "#adapters/sqlite/episode.sqlite.ts";
import { createJournalRepositorySqlite } from "#adapters/sqlite/journal.sqlite.ts";
import { createSeatStorageSqlite } from "#adapters/sqlite/seat-storage.sqlite.ts";
import { openSeatdDatabase, type SeatdDatabase } from "#adapters/sqlite/seatd-database.ts";
import type { Clock } from "#kernel/clock.port.ts";
import type { SeatWorldStores } from "./_seat-world.ts";

/*
 * `seatd.db` as a file on disk, and the ways a disk makes SQLite refuse a write, for the tests that hold seatd to
 * "a failed write never answers success, and never leaves what a restart misreads". Each fault is SQLite's own:
 * a second connection holding the write lock (SQLITE_BUSY), a page limit the next write passes (SQLITE_FULL), or a
 * temporary trigger that refuses one statement on one table, which only this connection sees, as a disk that fails
 * one write of several does. A restart is a new connection over the same file, which sees none of the triggers.
 */

/** The pid each run of the daemon over the file is recorded with. */
const DAEMON_PID = 4242;

/**
 * How long a test's daemon connection waits on another's write lock before SQLite answers busy. Production waits five
 * seconds (`seatd-database.ts`); a test that holds the lock on purpose waits this long, so its refused write fails at
 * once.
 */
const TEST_BUSY_TIMEOUT_MS = 20;

/**
 * A new folder for one test's `seatd.db`, removed when `stack` is disposed. Answers the database's path. The tests of
 * an integration file run at once (bunfig.toml, concurrentTestGlob), so each has a folder of its own.
 */
function newSeatdFile(stack: DisposableStack): string {
  const folder = `/tmp/seatd-store-faults-${crypto.randomUUID()}`;
  Bun.spawnSync(["mkdir", "-p", folder]);
  stack.defer(() => {
    Bun.spawnSync(["rm", "-rf", folder]);
  });
  return `${folder}/seatd.db`;
}

/** The connection with a short wait on a held lock, as `openDaemonConnection` answers it. */
function waitingBriefly(seatd: SeatdDatabase): SeatdDatabase {
  seatd.database.run(`PRAGMA busy_timeout = ${TEST_BUSY_TIMEOUT_MS}`);
  return seatd;
}

/** The daemon's connection to the file, as the root opens it, waiting `TEST_BUSY_TIMEOUT_MS` on a held lock. */
function openDaemonConnection(path: string, stack: DisposableStack): SeatdDatabase {
  return waitingBriefly(stack.use(openSeatdDatabase({ path })));
}

/** `other` holds the write lock until the answer is disposed, which ends its transaction and closes it. */
function lockedBy(other: SeatdDatabase): Disposable {
  other.database.run("BEGIN IMMEDIATE");
  return {
    [Symbol.dispose]: (): void => {
      other.database.run("ROLLBACK");
      other[Symbol.dispose]();
    },
  };
}

/**
 * Another process's write transaction on the file, held until the answer is disposed: every write the daemon's
 * connection tries meanwhile is refused SQLITE_BUSY, while its reads go on.
 */
function holdWriteLock(path: string): Disposable {
  return lockedBy(openSeatdDatabase({ path }));
}

/** Which statement on which table the database refuses. */
interface RefusedWrite {
  readonly statement: "INSERT" | "UPDATE" | "DELETE";
  readonly table: string;
}

/**
 * The database refuses every `write.statement` on `write.table` from this connection, as a failing disk refuses a
 * write, until disposed. The statement throws and changes nothing; a transaction it is part of is undone by the
 * caller's rollback, or, outside one, the statements before it stand.
 */
function refuseWrites(seatd: SeatdDatabase, write: RefusedWrite): Disposable {
  const trigger = `refuse_${write.statement.toLowerCase()}_${write.table}`;
  seatd.database.run(
    `CREATE TEMP TRIGGER ${trigger} BEFORE ${write.statement} ON main.${write.table} BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`,
  );
  return {
    [Symbol.dispose]: (): void => {
      seatd.database.run(`DROP TRIGGER temp.${trigger}`);
    },
  };
}

/** One daemon run's seat stores over the file's connection, as the root builds them, the run recorded with them. */
function seatStoresOver(seatd: SeatdDatabase): (clock: Pick<Clock, "now">) => SeatWorldStores {
  return (clock: Pick<Clock, "now">): SeatWorldStores => {
    const run = createDaemonRunRepositorySqlite({ database: seatd.database }).start(clock.now(), DAEMON_PID);
    return {
      episodes: createEpisodeRepositorySqlite({ database: seatd.database, daemonRun: () => run }),
      journal: createJournalRepositorySqlite({ database: seatd.database, now: () => clock.now() }),
      storage: createSeatStorageSqlite({ database: seatd.database }),
    };
  };
}

export type { RefusedWrite };
export { holdWriteLock, newSeatdFile, openDaemonConnection, refuseWrites, seatStoresOver };
