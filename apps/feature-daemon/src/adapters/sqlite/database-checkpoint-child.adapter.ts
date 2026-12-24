import { Database } from "bun:sqlite";
import type { ProcessSignals } from "@seatd/host/process-signals.port";

/*
 * A checkpoint of `seatd.db` in a process of its own: what the write-ahead log holds is copied into the database, and
 * both files are synced. Left to SQLite, a write of the daemon's does that on the main loop, and on a busy disk a sync
 * takes tens of seconds, in which no request is answered. The daemon starts its own executable with
 * DATABASE_CHECKPOINT_FLAG when the log is long (database-checkpoints.adapter.ts), and main.ts runs this instead of a
 * daemon.
 *
 * One sync is left to the daemon: its first write after the whole log is copied starts the log again from the top, and
 * syncs the new header. SQLite does not start it again under a read that began before the copy, so this process keeps
 * one open until the disk is quick, and then ends. While the disk is slow the daemon only adds to the log. How the disk
 * will be is not known: where the daemon's next write comes much later, that one sync can still meet a busy disk.
 *
 * A log that gets very long all the same is copied by the daemon's own write, as SQLite does by itself.
 */

/** The flag the daemon's own executable is started with, before the database's path, to run a checkpoint. */
const DATABASE_CHECKPOINT_FLAG = "--database-checkpoint";
/** A log this long is copied: about the 1000 pages after which SQLite would have the daemon copy it. */
const LONG_LOG_BYTES = 4_194_304;
/** The disk is quick once this many copies in a row were. On a busy one, a single copy can be quick by chance. */
const QUICK_COPIES = 3;
const QUICK_MS = 100;
/**
 * From this many pages on, 64 MiB, the daemon's own writes copy the log (seatd-database.ts), so that it does not grow
 * without end on a disk that is always slow. They cannot under this process's read, so by then it is let go.
 */
const LONGEST_LOG_PAGES = 16_384;
/** A page as the log holds it, with its header. */
const LOGGED_PAGE_BYTES = 4120;
const LONGEST_LOG_BYTES: number = LONGEST_LOG_PAGES * LOGGED_PAGE_BYTES;
const PAUSE_MS = 1000;
/** A slow copy is followed by a pause this many times as long, since other writes to the disk wait for its syncs. */
const PAUSES_PER_COPY = 10;

interface CheckpointRow {
  /** 1 when nothing was copied, as another process was copying the log: one a killed daemon left. */
  readonly busy: number;
  /** The pages in the log as the copy began, and how many of them are copied. */
  readonly log: number;
  readonly checkpointed: number;
}

interface VersionRow {
  readonly version: number;
}

/** Whether the daemon's next write may start the log again, or, while it is held, how long until the next copy. */
type Copied = { readonly kind: "letGo" } | { readonly kind: "held"; readonly pauseMs: number };

interface DatabaseCheckpoint {
  /**
   * Copies what the log gained since the last copy, and lets it go once all of it is copied and the disk is quick, or
   * once it is very long.
   */
  copy(): Copied;
  /** Closes the database, which lets the log go too. */
  close(): void;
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
      const before = version();
      if (before === copiedVersion) {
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
      if (copied?.busy === 0 && tookMs < QUICK_MS) {
        quickCopies += 1;
      } else {
        quickCopies = 0;
      }
      // What the daemon committed during the copy is in no count of it.
      const isAllCopied = copied?.checkpointed === copied?.log && copiedVersion === before;
      if ((isAllCopied && quickCopies >= QUICK_COPIES) || logBytes(path) >= LONGEST_LOG_BYTES) {
        reader.run("COMMIT");
        return { kind: "letGo" };
      }
      return { kind: "held", pauseMs: pauseAfter(tookMs) };
    },
    close(): void {
      reader.close(true);
      copier.close(true);
    },
  };
}

/**
 * Runs the checkpoint for the daemon that started this process, and ends with it.
 *
 * As a process exits, Bun copies the log of every database still open in it, and as the last connection to a database
 * closes, SQLite does. Both keep a daemon out until the disk has it all. So however this process comes to exit, done or
 * failed, it closes the database first, which its daemon has open too. Once that daemon has ended, it is killed instead.
 */
function runDatabaseCheckpoint(path: string, signals: Pick<ProcessSignals, "lifeOf" | "signal">): void {
  const self = signals.lifeOf(process.pid);
  if (self.kind !== "known") {
    throw new Error("the host does not say which process this is");
  }
  const { value } = self;
  const daemon = process.ppid;
  process.on("disconnect", () => signals.signal(value, "SIGKILL"));
  // A stop of the daemon's service signals this process too, and it is the daemon that ends it.
  process.on("SIGTERM", () => undefined);
  const checkpoint = createDatabaseCheckpoint(path, () => performance.now());
  process.on("exit", () => {
    // A daemon that ended during the last copy has not been heard of yet.
    if (process.ppid !== daemon) {
      signals.signal(value, "SIGKILL");
    }
    checkpoint.close();
  });
  function step(): void {
    const copied = checkpoint.copy();
    if (copied.kind === "letGo") {
      process.exit(0);
    }
    setTimeout(step, copied.pauseMs);
  }
  step();
}

export {
  createDatabaseCheckpoint,
  DATABASE_CHECKPOINT_FLAG,
  type DatabaseCheckpoint,
  LONG_LOG_BYTES,
  LONGEST_LOG_BYTES,
  LONGEST_LOG_PAGES,
  logBytes,
  runDatabaseCheckpoint,
};
