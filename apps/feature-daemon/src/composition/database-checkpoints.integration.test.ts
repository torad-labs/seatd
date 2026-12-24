import { Database, SQLiteError } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import { lengthenLog, writeEntry } from "#adapters/sqlite/_long-log.ts";
import { ownDatabasePath, removeOwnDatabase } from "#adapters/sqlite/_own-database-file.ts";
import { LONG_LOG_BYTES, logBytes } from "#adapters/sqlite/database-checkpoint-child.adapter.ts";
import { createDatabaseCheckpoints } from "#adapters/sqlite/database-checkpoints.adapter.ts";
import { createJournalRepositorySqlite } from "#adapters/sqlite/journal.sqlite.ts";
import { openSeatdDatabase } from "#adapters/sqlite/seatd-database.ts";
import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";
import type { ChildLaunch } from "#kernel/child-launch.ts";
import { createMemoryLogger, type MemoryLogger } from "#kernel/logger.memory.ts";
import { createManualClock } from "#kernel/manual-clock.memory.ts";
import { databaseCheckpointLaunch } from "./own-build.ts";

/* The processes that copy the database's log, started as the daemon starts them, from its own build. */

const TEST_MS = 60_000;
const POLL_MS = 10;
/** Between the daemon's writes: long enough that few fall within a copy, after which the log is not started again. */
const WRITE_EVERY_MS = 200;
const LOOKS_PER_WRITE: number = WRITE_EVERY_MS / POLL_MS;
/** Past the next look at the log. */
const A_MINUTE_MS = 60_000;

const paths: string[] = [];

afterAll(() => {
  for (const path of paths.splice(0)) {
    removeOwnDatabase(path);
  }
});

function newDatabasePath(): AbsolutePath {
  const path = ownDatabasePath("checkpoints");
  paths.push(path);
  const parsed = parseAbsolutePath(path);
  if (!parsed.ok) {
    throw new Error(`${path} is not an absolute path`);
  }
  return parsed.value;
}

async function until(isSo: () => boolean, everyMs = POLL_MS): Promise<void> {
  if (!isSo()) {
    await Bun.sleep(everyMs);
    await until(isSo, everyMs);
  }
}

interface Scene {
  readonly path: AbsolutePath;
  readonly logger: MemoryLogger;
  /** One write of the daemon's. */
  write(): void;
  /** Passes the time to the daemon's next look at its log. */
  look(): void;
}

/** Runs `play` over a daemon's database whose log is long enough to copy, and what copies it, started by `launchOf`. */
async function withLongLog(
  launchOf: (path: AbsolutePath) => ChildLaunch,
  play: (scene: Scene) => Promise<void>,
): Promise<void> {
  const path = newDatabasePath();
  const clock = createManualClock();
  const logger = createMemoryLogger();
  using seatd = openSeatdDatabase({ path });
  const journal = createJournalRepositorySqlite({ database: seatd.database, now: () => clock.now() });
  lengthenLog(path, journal);
  using _checkpoints = createDatabaseCheckpoints({ path, launch: launchOf(path), clock, logger });
  await play({
    path,
    logger,
    write: (): void => writeEntry(journal),
    look: (): void => clock.advance(A_MINUTE_MS),
  });
}

test(
  "a long log is copied by a process of the daemon's own build, and a write of the daemon's then starts it again",
  async () => {
    await withLongLog(
      (path) => databaseCheckpointLaunch(path, []),
      async (scene) => {
        await until(() => {
          scene.look();
          scene.write();
          return logBytes(scene.path) < LONG_LOG_BYTES;
        }, WRITE_EVERY_MS);
        expect(scene.logger.errors()).toEqual([]);
      },
    );
  },
  TEST_MS,
);

const FAILING: readonly (readonly [string, readonly string[]])[] = [
  ["fails", ["sh", "-c", "exit 3"]],
  ["cannot be started", ["/nonexistent/seatd-daemon"]],
];

for (const [how, command] of FAILING) {
  test(`a checkpoint that ${how} is said in the log each time, and tried again at the next look`, async () => {
    await withLongLog(
      () => ({ command, env: {} }),
      async ({ logger, look }) => {
        look();
        await until(() => logger.errors().length > 0);
        expect(logger.errors()).toHaveLength(1);
        look();
        await until(() => logger.errors().length > 1);
        expect(logger.errors()).toHaveLength(2);
      },
    );
  });
}

/** A checkpoint process of a daemon's database whose log is long, and that daemon's side of it. */
interface Checkpointed {
  readonly path: AbsolutePath;
  readonly checkpoint: Bun.Subprocess;
  /** One write of the daemon's. */
  write(): void;
  /** Whether another process holds the lock a write takes. */
  isLocked(): boolean;
}

/** Whether SQLite refuses a write on `database`, a connection that waits for no lock. */
function isWriteRefused(database: Database): boolean {
  try {
    database.run("BEGIN IMMEDIATE");
  } catch (error) {
    if (error instanceof SQLiteError && error.code === "SQLITE_BUSY") {
      return true;
    }
    throw error;
  }
  database.run("ROLLBACK");
  return false;
}

async function withCheckpoint(play: (scene: Checkpointed) => Promise<void>): Promise<void> {
  const path = newDatabasePath();
  using seatd = openSeatdDatabase({ path });
  using other = new Database(path);
  const journal = createJournalRepositorySqlite({ database: seatd.database, now: () => 0 });
  lengthenLog(path, journal);
  const launch = databaseCheckpointLaunch(path, []);
  const checkpoint = Bun.spawn([...launch.command], { env: { ...launch.env }, ipc: (): void => undefined });
  try {
    await play({
      path,
      checkpoint,
      write: (): void => writeEntry(journal),
      isLocked: (): boolean => isWriteRefused(other),
    });
  } finally {
    checkpoint.kill("SIGKILL");
    await checkpoint.exited;
  }
}

/** Waits for the checkpoint to end, `meanwhile` done every so often. Whether it ever held the lock a write takes. */
async function endOf({ checkpoint, isLocked }: Checkpointed, meanwhile: () => void): Promise<boolean> {
  let looks = 0;
  let wasLocked = false;
  await until(() => {
    if (checkpoint.exitCode !== null) {
      return true;
    }
    wasLocked ||= isLocked();
    if (looks % LOOKS_PER_WRITE === 0) {
      meanwhile();
    }
    looks += 1;
    return false;
  });
  return wasLocked;
}

test(
  "a checkpoint that is done never holds up a write, and the daemon's next one starts the log again",
  async () => {
    await withCheckpoint(async (scene) => {
      const { path, checkpoint, write } = scene;
      let length = 0;
      const wasLocked = await endOf(scene, () => {
        write();
        length = logBytes(path);
      });
      expect({ wasLocked, exit: checkpoint.exitCode, length: logBytes(path) }).toEqual({
        wasLocked: false,
        exit: 0,
        length,
      });
      write();
      expect(logBytes(path)).toBeLessThan(LONG_LOG_BYTES);
    });
  },
  TEST_MS,
);

test(
  "a checkpoint outlives a stop signal and ends with its daemon, leaving the next one its log and no lock on it",
  async () => {
    await withCheckpoint(async (scene) => {
      const { path, checkpoint } = scene;
      const length = logBytes(path);
      await until(() => Bun.file(path).size >= length / 2);
      checkpoint.kill("SIGTERM");
      await Bun.sleep(WRITE_EVERY_MS);
      expect(checkpoint.exitCode ?? checkpoint.signalCode).toBeNull();
      checkpoint.disconnect();
      const wasLocked = await endOf(scene, () => undefined);
      expect({ wasLocked, exit: checkpoint.exitCode, length: logBytes(path) }).toEqual({
        wasLocked: false,
        exit: 0,
        length,
      });
    });
  },
  TEST_MS,
);
