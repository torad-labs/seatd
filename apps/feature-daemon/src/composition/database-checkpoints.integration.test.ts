import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { createProcessSignals } from "@seatd/host/posix/process-signals.adapter";
import { lengthenLog, lengthenToLongest, writeEntry } from "#adapters/sqlite/_long-log.ts";
import { ownDatabasePath, removeOwnDatabase } from "#adapters/sqlite/_own-database-file.ts";
import { watchWriteLock } from "#adapters/sqlite/_write-lock.ts";
import { LONG_LOG_BYTES, logBytes } from "#adapters/sqlite/database-checkpoint-child.adapter.ts";
import { createDatabaseCheckpoints } from "#adapters/sqlite/database-checkpoints.adapter.ts";
import { createJournalRepositorySqlite } from "#adapters/sqlite/journal.sqlite.ts";
import { openSeatdDatabase, type SeatdDatabase } from "#adapters/sqlite/seatd-database.ts";
import { hostFacts } from "#adapters/transcripts/_process-scope-fixtures.ts";
import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";
import type { ChildLaunch } from "#kernel/child-launch.ts";
import { createMemoryLogger, type MemoryLogger } from "#kernel/logger.memory.ts";
import { createManualClock } from "#kernel/manual-clock.memory.ts";
import { databaseCheckpointLaunch } from "./own-build.ts";

/* The processes that copy the database's log, started as the daemon starts them, from its own build. */

const POLL_MS = 10;
/** Between the daemon's writes: long enough that few fall within a copy, after which the log is not started again. */
const WRITE_EVERY_MS = 200;
const LOOKS_PER_WRITE: number = WRITE_EVERY_MS / POLL_MS;
/** Past the next look at the log. */
const A_MINUTE_MS = 60_000;
/** How long a checkpoint waits for a lock that somebody holds. */
const LOCK_WAIT_MS = 5000;

// Each starts processes and syncs files, which takes long on a busy machine.
const TEST_TIMEOUT_MS = 60_000;
setDefaultTimeout(TEST_TIMEOUT_MS);

const signals = createProcessSignals({ facts: hostFacts() });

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

/** Whether a checkpoint copied a long log into the database at `path`. */
function isCopied(path: string): boolean {
  return Bun.file(path).size >= LONG_LOG_BYTES / 2;
}

interface Scene {
  readonly path: AbsolutePath;
  readonly logger: MemoryLogger;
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
  await play({ path, logger, look: (): void => clock.advance(A_MINUTE_MS) });
}

test("a long log is copied by a process of the daemon's own build", async () => {
  await withLongLog(
    (path) => databaseCheckpointLaunch(path, []),
    async ({ path, logger, look }) => {
      look();
      await until(() => isCopied(path));
      expect(logger.errors()).toEqual([]);
    },
  );
});

test("a checkpoint still running as the daemon stops ends at once, whatever it is waiting for", async () => {
  const pidFile = newDatabasePath();
  const waiting = ["sh", "-c", 'echo $$ > "$0"; exec sleep 60', pidFile];
  let pid = 0;
  await withLongLog(
    () => ({ command: waiting, env: {} }),
    async ({ look }) => {
      look();
      await until(() => Bun.file(pidFile).size > 0);
      pid = Number(await Bun.file(pidFile).text());
      expect(signals.lifeOf(pid).kind).toBe("known");
    },
  );
  await until(() => signals.lifeOf(pid).kind !== "known");
});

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

/** A daemon's side of a database whose log is long, and the command for a checkpoint of it. */
interface DaemonSide {
  readonly path: AbsolutePath;
  readonly launch: ChildLaunch;
  readonly seatd: SeatdDatabase;
  /** One write of the daemon's. */
  write(): void;
  /** Writes until a checkpoint lets the log go at its next copy, on any disk. */
  lengthen(): void;
}

async function withDaemonSide(play: (daemon: DaemonSide) => Promise<void>): Promise<void> {
  const path = newDatabasePath();
  using seatd = openSeatdDatabase({ path });
  const journal = createJournalRepositorySqlite({ database: seatd.database, now: () => 0 });
  lengthenLog(path, journal);
  await play({
    path,
    launch: databaseCheckpointLaunch(path, []),
    seatd,
    write: (): void => writeEntry(journal),
    lengthen: (): void => lengthenToLongest(path, journal),
  });
}

test("a checkpoint never holds up a write, not as it ends either, and the daemon's next ones start the log again", async () => {
  await withDaemonSide(async ({ path, launch, write, lengthen }) => {
    const checkpoint = Bun.spawn([...launch.command], { env: { ...launch.env } });
    await until(() => isCopied(path));
    lengthen();
    using lock = watchWriteLock(path);
    let looks = 0;
    let wasHeld = false;
    let length = 0;
    await until(() => {
      if (checkpoint.exitCode !== null) {
        return true;
      }
      wasHeld ||= lock.isHeld();
      if (looks % LOOKS_PER_WRITE === 0) {
        write();
        length = logBytes(path);
      }
      looks += 1;
      return false;
    });
    expect({ exit: checkpoint.exitCode, wasHeld, length: logBytes(path) }).toEqual({
      exit: 0,
      wasHeld: false,
      length,
    });
    // The first copies what came after the checkpoint's last copy.
    write();
    write();
    expect(logBytes(path)).toBeLessThan(LONG_LOG_BYTES);
  });
});

test("a checkpoint that fails ends at once, though the daemon is in the middle of a write", async () => {
  await withDaemonSide(async ({ launch, seatd }) => {
    seatd.database.run("BEGIN IMMEDIATE");
    // It may make no file as long as this database gets.
    const limited = ["sh", "-c", 'trap "" XFSZ; ulimit -f 64; exec "$@"', "sh", ...launch.command];
    const checkpoint = Bun.spawn(limited, { env: { ...launch.env }, stderr: "pipe" });
    await checkpoint.stderr.getReader().read();
    const failedAt = performance.now();
    expect(await checkpoint.exited).toBe(1);
    expect(performance.now() - failedAt).toBeLessThan(LOCK_WAIT_MS);
  });
});

test("a checkpoint outlives a stop signal and ends with its daemon, leaving the next one the log as it is", async () => {
  await withDaemonSide(async ({ path, launch, seatd }) => {
    const checkpoint = Bun.spawn([...launch.command], {
      env: { ...launch.env },
      ipc: (): void => undefined,
    });
    const length = logBytes(path);
    await until(() => isCopied(path));
    checkpoint.kill("SIGTERM");
    await Bun.sleep(WRITE_EVERY_MS);
    expect(checkpoint.exitCode ?? checkpoint.signalCode).toBeNull();
    seatd[Symbol.dispose]();
    checkpoint.disconnect();
    await checkpoint.exited;
    expect(logBytes(path)).toBe(length);
  });
});

test("a checkpoint that has not heard of its daemon's end when it is done leaves the next one the log as it is, too", async () => {
  await withDaemonSide(async ({ path, launch, seatd, lengthen }) => {
    // The shell stands for the daemon. Nothing but the shell's own end tells the checkpoint of it.
    const daemon = Bun.spawn(["sh", "-c", '"$@" & wait', "sh", ...launch.command], {
      env: { ...launch.env },
      stdout: "pipe",
    });
    await until(() => isCopied(path));
    daemon.kill("SIGKILL");
    await daemon.exited;
    lengthen();
    const length = logBytes(path);
    seatd[Symbol.dispose]();
    // The checkpoint has the pipe too, which closes as it ends.
    await new Response(daemon.stdout).text();
    expect(logBytes(path)).toBe(length);
  });
});
