import { Database } from "bun:sqlite";

/*
 * A checkpoint of `seatd.db` in a process of its own: what the write-ahead log holds is copied into the database, and
 * both files are synced. Left to SQLite, a write of the daemon's does that on the main loop, and on a busy disk a sync
 * takes tens of seconds, in which no request is answered. The daemon starts its own executable with
 * DATABASE_CHECKPOINT_FLAG when the log is long (database-checkpoints.adapter.ts), and main.ts runs this instead of a
 * daemon.
 *
 * One sync is left to the daemon: its first write after the whole log is copied starts the log again from the top, and
 * syncs the new header. SQLite does not start it again under a read that began before the copy, so this process keeps
 * one open until a copy was quick, and then ends. While the disk is slow the daemon only adds to the log.
 */

/** The flag the daemon's own executable is started with, before the database's path, to run a checkpoint. */
const DATABASE_CHECKPOINT_FLAG = "--database-checkpoint";
/** A log this long is copied: about the 1000 pages after which SQLite would have the daemon copy it. */
const LONG_LOG_BYTES = 4_194_304;
/**
 * A copy quicker than this for each LONG_LOG_BYTES of log lets the daemon start the log again. A longer log lets a
 * slower disk do, so a disk that is always slow does not make it grow without end.
 */
const QUICK_MS = 100;
const PAUSE_MS = 1000;

interface CheckpointRow {
  /** The pages in the log, and how many of them are copied. */
  readonly log: number;
  readonly checkpointed: number;
}

interface DatabaseCheckpoint {
  /**
   * Copies what the log gained since the last copy. True once all of it is copied and the disk was quick: the log is
   * then let go, and the daemon's next write starts it again.
   */
  copy(): boolean;
}

/** How long the log beside the database at `path` is, 0 when there is none. */
function logBytes(path: string): number {
  return Bun.file(`${path}-wal`).size;
}

function connect(path: string): Database {
  const database = new Database(path, { readwrite: true, create: false, strict: true });
  database.run("PRAGMA busy_timeout = 5000");
  database.run("PRAGMA synchronous = NORMAL");
  return database;
}

/** The checkpoint of the database at `path`, its copies timed by `monotonicMs`. */
function createDatabaseCheckpoint(path: string, monotonicMs: () => number): DatabaseCheckpoint {
  const reader = connect(path);
  const copier = connect(path);
  let heldBytes = 0;
  return {
    copy(): boolean {
      // A read begun with nothing left to copy would not keep the log, so the last one stays until there is more.
      if (logBytes(path) === heldBytes) {
        return false;
      }
      if (reader.inTransaction) {
        reader.run("COMMIT");
      }
      reader.run("BEGIN");
      reader.query("SELECT 1 FROM sqlite_schema").get();
      heldBytes = logBytes(path);
      const startedAt = monotonicMs();
      // The passive one, which waits for no reader or writer and makes none wait.
      const copied = copier.query<CheckpointRow, []>("PRAGMA wal_checkpoint").get();
      const isQuick = monotonicMs() - startedAt < QUICK_MS * (heldBytes / LONG_LOG_BYTES);
      const isDone = isQuick && copied?.checkpointed === copied?.log;
      if (isDone) {
        reader.run("COMMIT");
      }
      return isDone;
    },
  };
}

/** Runs the checkpoint for the daemon that started this process, and ends with it. */
function runDatabaseCheckpoint(path: string): void {
  process.on("disconnect", () => process.exit(0));
  const checkpoint = createDatabaseCheckpoint(path, () => performance.now());
  function step(): void {
    if (checkpoint.copy()) {
      // Without closing the database: the last connection to close copies the log under a lock a new daemon waits on.
      process.exit(0);
    }
    setTimeout(step, PAUSE_MS);
  }
  step();
}

export {
  createDatabaseCheckpoint,
  DATABASE_CHECKPOINT_FLAG,
  LONG_LOG_BYTES,
  logBytes,
  runDatabaseCheckpoint,
};
