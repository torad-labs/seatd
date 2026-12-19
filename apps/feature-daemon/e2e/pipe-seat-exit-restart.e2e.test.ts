import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { AUTHENTICATED_IDLE_TIMEOUT_MS } from "@seatd/protocol/limits";
import type { SeatRow } from "@seatd/protocol/verb-results-roster";
import { openStorage } from "#composition/daemon-storage.ts";
import type { TerminalStamp } from "#features/seats/episode.repository.ts";
import { createMemoryLogger, type MemoryLogger } from "#kernel/logger.memory.ts";
import { parseSeatName } from "#kernel/seat-name.ts";
import { awaitSeatGone, awaitValue } from "./_awaits.ts";
import { createCleanups } from "./_cleanups.ts";
import { childEnvironment, LONG_TEST_TIMEOUT_MS } from "./_cli.ts";
import { type BootedDaemon, type DaemonHome, unwrap } from "./_harness.ts";
import { absolute, memoryHolder, memoryHolderRig } from "./_memory-holder-rig.ts";

/*
 * Plain headless `seatd-pipe` workers (no Desktop host session) against a booted daemon and real SQLite database:
 * exit codes and signal exits are reported synchronously before closing the connection (even if the held socket was
 * closed right before exit), with no missing-exit warning logged; and a live worker whose daemon restarts reappears
 * in `seatd list` with its original name, group, and pid.
 */

const PIPE_ENTRY = Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url));
const SEAT = "worker-a";
const GROUP = "workers";
const NORMAL_EXIT = 2;
const SIGTERM_EXIT = 143;
const SIGKILL_EXIT = 137;
const MISSING_EXIT_LINE = "with no exit reported";

const cleanups = createCleanups();
afterEach(cleanups.runAll);
const rig = memoryHolderRig(cleanups);

function launchWorker(
  home: DaemonHome,
  command: readonly string[],
  options: { readonly seat?: string; readonly group?: string } = {},
): Bun.Subprocess<"pipe", "pipe", "pipe"> {
  const seat = options.seat ?? SEAT;
  const group = options.group ?? GROUP;
  const child = Bun.spawn(
    [process.execPath, PIPE_ENTRY, "--name", seat, "--group", group, "--", ...command],
    {
      cwd: home.dir,
      env: childEnvironment({}, home.rootDir),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  cleanups.add(() => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
  });
  return child;
}

async function liveRow(daemon: BootedDaemon, seat: string = SEAT): Promise<SeatRow> {
  return await awaitValue(
    daemon,
    async () => {
      const row = unwrap(await daemon.host.list()).seats.find((entry) => entry.seat === seat);
      if (row?.isPipe === true && row.pid !== undefined && row.pid > 0 && !row.hasExited) {
        return row;
      }
    },
    { what: `pipe seat ${seat} live in list` },
  );
}

async function latestStamp(home: DaemonHome, seat: string = SEAT): Promise<TerminalStamp | undefined> {
  await using stack = new AsyncDisposableStack();
  const storage = openStorage(
    {
      kind: "sqlite",
      databasePath: absolute(`${home.rootDir}/seatd.db`),
      logger: createMemoryLogger(),
      now: () => Date.now(),
    },
    stack,
  );
  return storage.episodes.latestOf(unwrap(parseSeatName(seat)))?.terminal;
}

function missingExitWarnings(logger: MemoryLogger): readonly string[] {
  return logger
    .lines()
    .map((line) => line.message)
    .filter((message) => message.includes(MISSING_EXIT_LINE));
}

test(
  "a plain seatd-pipe worker retains exit code 2 without logging a missing exit",
  async () => {
    const home = await rig.freshHome();
    const logger = createMemoryLogger();
    const daemon = await rig.bootOver(home, memoryHolder(), { logger });
    const worker = launchWorker(home, ["/bin/sh", "-c", `read line; exit ${NORMAL_EXIT}`]);
    await liveRow(daemon);

    await worker.stdin.end();
    expect(await worker.exited).toBe(NORMAL_EXIT);
    await awaitSeatGone(daemon, SEAT, { what: "exited worker leaving list" });

    expect((await latestStamp(home))?.exit).toEqual({ code: NORMAL_EXIT, signal: undefined });
    expect(missingExitWarnings(logger)).toEqual([]);
  },
  LONG_TEST_TIMEOUT_MS,
);

test(
  "a plain seatd-pipe worker killed by SIGTERM or SIGKILL retains its signal without logging a missing exit",
  async () => {
    const home = await rig.freshHome();
    const logger = createMemoryLogger();
    const daemon = await rig.bootOver(home, memoryHolder(), { logger });

    const termWorker = launchWorker(home, ["/bin/sh", "-c", "sleep 60"], { seat: "worker-term" });
    const termRow = await liveRow(daemon, "worker-term");
    process.kill(termRow.pid, "SIGTERM");
    expect(await termWorker.exited).toBe(SIGTERM_EXIT);
    await awaitSeatGone(daemon, "worker-term", { what: "SIGTERM worker leaving list" });
    expect(await latestStamp(home, "worker-term")).toMatchObject({
      reason: "signaled",
      exit: { code: undefined, signal: "SIGTERM" },
    });

    const killWorker = launchWorker(home, ["/bin/sh", "-c", "sleep 60"], { seat: "worker-kill" });
    const killRow = await liveRow(daemon, "worker-kill");
    process.kill(killRow.pid, "SIGKILL");
    expect(await killWorker.exited).toBe(SIGKILL_EXIT);
    await awaitSeatGone(daemon, "worker-kill", { what: "SIGKILL worker leaving list" });
    expect(await latestStamp(home, "worker-kill")).toMatchObject({
      reason: "faultTruncated",
      exit: { code: undefined, signal: "SIGKILL" },
    });

    expect(missingExitWarnings(logger)).toEqual([]);
  },
  LONG_TEST_TIMEOUT_MS,
);

test(
  "SIGTERM sent to seatd-pipe is forwarded and reported as SIGTERM without logging a missing exit",
  async () => {
    const home = await rig.freshHome();
    const logger = createMemoryLogger();
    const daemon = await rig.bootOver(home, memoryHolder(), { logger });
    const worker = launchWorker(home, ["/bin/sh", "-c", "sleep 60"]);
    await liveRow(daemon);

    worker.kill("SIGTERM");
    expect(await worker.exited).toBe(SIGTERM_EXIT);
    await awaitSeatGone(daemon, SEAT, { what: "forwarded SIGTERM worker leaving list" });

    expect(await latestStamp(home)).toMatchObject({
      reason: "signaled",
      exit: { code: undefined, signal: "SIGTERM" },
    });
    expect(missingExitWarnings(logger)).toEqual([]);
  },
  LONG_TEST_TIMEOUT_MS,
);

test(
  "a plain seatd-pipe worker whose held socket closed from idle timeout still reports exit 2",
  async () => {
    const home = await rig.freshHome();
    const logger = createMemoryLogger();
    const daemon = await rig.bootOver(home, memoryHolder(), { logger });
    const worker = launchWorker(home, ["/bin/sh", "-c", `read line; exit ${NORMAL_EXIT}`]);
    await liveRow(daemon);

    daemon.root.clock.advance(AUTHENTICATED_IDLE_TIMEOUT_MS + 1);
    await worker.stdin.end();
    expect(await worker.exited).toBe(NORMAL_EXIT);

    const host = await daemon.connect(daemon.hostToken);
    cleanups.add(() => host.close());
    await awaitSeatGone({ root: daemon.root, host }, SEAT, { what: "idle-closed worker leaving list" });

    expect((await latestStamp(home))?.exit).toEqual({ code: NORMAL_EXIT, signal: undefined });
    expect(missingExitWarnings(logger)).toEqual([]);
  },
  LONG_TEST_TIMEOUT_MS,
);

test(
  "a plain seatd-pipe worker survives a daemon restart and reappears in list with original name, group, and pid",
  async () => {
    const home = await rig.freshHome();
    const holder = memoryHolder();
    const firstLogger = createMemoryLogger();
    const first = await rig.bootOver(home, holder, { logger: firstLogger });
    const worker = launchWorker(home, ["/bin/sh", "-c", `read line; exit ${NORMAL_EXIT}`]);
    const before = await liveRow(first);
    expect(before).toMatchObject({ seat: SEAT, group: GROUP, isPipe: true });

    expect(await first.stop()).toBe(0);
    const secondLogger = createMemoryLogger();
    const second = await rig.bootOver(home, holder, { logger: secondLogger });
    const after = await liveRow(second);
    expect(after).toMatchObject({ seat: SEAT, group: GROUP, pid: before.pid, isPipe: true });

    await worker.stdin.end();
    expect(await worker.exited).toBe(NORMAL_EXIT);
    await awaitSeatGone(second, SEAT, { what: "re-registered worker leaving list after exit" });

    expect((await latestStamp(home))?.exit).toEqual({ code: NORMAL_EXIT, signal: undefined });
    expect(missingExitWarnings(firstLogger)).toEqual([]);
    expect(missingExitWarnings(secondLogger)).toEqual([]);
  },
  LONG_TEST_TIMEOUT_MS,
);
