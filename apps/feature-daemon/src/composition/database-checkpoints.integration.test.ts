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

test(
  "a checkpoint with nothing left to copy ends when its daemon does",
  async () => {
    const path = newDatabasePath();
    openSeatdDatabase({ path })[Symbol.dispose]();
    const launch = databaseCheckpointLaunch(path, []);
    const checkpoint = Bun.spawn([...launch.command], {
      env: { ...launch.env },
      ipc: (): void => undefined,
    });
    checkpoint.disconnect();
    expect(await checkpoint.exited).toBe(0);
  },
  TEST_MS,
);
