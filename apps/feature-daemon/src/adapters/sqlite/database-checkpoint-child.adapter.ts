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
 * one open until the disk is quick, and then ends. While the disk is slow the daemon only adds to the log.
 */

/** The flag the daemon's own executable is started with, before the database's path, to run a checkpoint. */
const DATABASE_CHECKPOINT_FLAG = "--database-checkpoint";
/** A log this long is copied: about the 1000 pages after which SQLite would have the daemon copy it. */
const LONG_LOG_BYTES = 4_194_304;
/** The disk is quick once this many copies in a row were. On a busy one, a single copy can be quick by chance. */
const QUICK_COPIES = 3;
const QUICK_MS = 100;
/** A log this long is let go however slow the disk is, so that it does not grow without end on one that always is. */
const LONGEST_LOG_BYTES = 67_108_864;
const PAUSE_MS = 1000;
/** A slow copy is followed by a pause this many times as long, since other writes to the disk wait for its syncs. */
const PAUSES_PER_COPY = 10;

interface CheckpointRow {
  /** The pages in the log, and how many of them are copied. */
  readonly log: number;
  readonly checkpointed: number;
}

interface VersionRow {
  readonly version: number;
}

/** Whether the daemon's next write may start the log again, or, while it is held, how long until the next copy. */
type Copied = { readonly kind: "letGo" } | { readonly kind: "held"; readonly pauseMs: number };

interface DatabaseCheckpoint {
  /** Copies what the log gained since the last copy, and lets it go once all of it is copied and the disk is quick. */
  copy(): Copied;
}

/** How long the log beside the database at `path` is, 0 when there is none. */
function logBytes(path: string): number {
  return Bun.file(`${path}-wal`).size;
}

/** How long to leave the disk alone after a copy that took this long. */
function pauseAfter(tookMs: number): number {
  return Math.max(PAUSE_MS, tookMs * PAUSES_PER_COPY);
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
  let copiedVersion: number | undefined;
  let quickCopies = 0;

  /** Another one each time a write of the daemon's was committed. */
  function version(): number | undefined {
    return copier.query<VersionRow, []>("SELECT data_version AS version FROM pragma_data_version").get()
      ?.version;
  }

  return {
    copy(): Copied {
      // A read begun with nothing left to copy would not keep the log, so the last one stays until there is more. A
      // copy of nothing would be quick on any disk, too.
      if (version() === copiedVersion) {
        return { kind: "held", pauseMs: pauseAfter(0) };
      }
      if (reader.inTransaction) {
        reader.run("COMMIT");
      }
      reader.run("BEGIN");
      reader.query("SELECT 1 FROM sqlite_schema").get();
      const startedAt = monotonicMs();
      // The passive one, which waits for no reader or writer and makes none wait.
      const copied = copier.query<CheckpointRow, []>("PRAGMA wal_checkpoint").get();
      const tookMs = monotonicMs() - startedAt;
      copiedVersion = version();
      if (tookMs < QUICK_MS) {
        quickCopies += 1;
      } else {
        quickCopies = 0;
      }
      const mayStartAgain = quickCopies >= QUICK_COPIES || logBytes(path) >= LONGEST_LOG_BYTES;
      if (mayStartAgain && copied?.checkpointed === copied?.log) {
        reader.run("COMMIT");
        return { kind: "letGo" };
      }
      return { kind: "held", pauseMs: pauseAfter(tookMs) };
    },
  };
}

/** Runs the checkpoint for the daemon that started this process, and ends with it. */
function runDatabaseCheckpoint(path: string): void {
  process.on("disconnect", () => process.exit(0));
  const checkpoint = createDatabaseCheckpoint(path, () => performance.now());
  function step(): void {
    const copied = checkpoint.copy();
    if (copied.kind === "letGo") {
      // Without closing the database: the last connection to close copies the log under a lock a new daemon waits on.
      process.exit(0);
    }
    setTimeout(step, copied.pauseMs);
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
