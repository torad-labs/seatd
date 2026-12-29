import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { createMemoryLogger } from "@seatd/host/logger.memory";
import { AUTHENTICATED_IDLE_TIMEOUT_MS } from "@seatd/protocol/limits";
import { awaitAlive, awaitPipeRow } from "./_awaits.ts";
import { createCleanups } from "./_cleanups.ts";
import { LONG_TEST_TIMEOUT_MS } from "./_cli.ts";
import { memoryHolder, memoryHolderRig } from "./_memory-holder-rig.ts";
import { latestStamp, missingExitWarnings, WORKER_GROUP, workerLauncher } from "./_pipe-worker.ts";

/*
 * Plain headless `seatd-pipe` workers (no Desktop host session) against a booted daemon and real SQLite database:
 * exit codes and signal exits are reported synchronously before closing the connection (even if the held socket was
 * closed right before exit), with no missing-exit warning logged; and a live worker whose daemon restarts reappears
 * in `seatd list` with its original name, group, and pid.
 */

const SEAT = "worker-a";
const NORMAL_EXIT = 2;
const SIGTERM_EXIT = 143;
const SIGKILL_EXIT = 137;

const cleanups = createCleanups();
afterEach(cleanups.runAll);
const rig = memoryHolderRig(cleanups);
const launchWorker = workerLauncher(cleanups, SEAT);

test(
  "worker exit 2 reaches the episode with and without an idle-closed socket, never as a missing exit",
  async () => {
    const home = await rig.freshHome();
    const logger = createMemoryLogger();
    const daemon = await rig.bootOver(home, memoryHolder(), { logger });
    const worker = launchWorker(home, ["/bin/sh", "-c", `read line; exit ${NORMAL_EXIT}`]);
    await awaitPipeRow(daemon, SEAT);

    await worker.stdin.end();
    expect(await worker.exited).toBe(NORMAL_EXIT);
    await awaitAlive(daemon, SEAT, { isAlive: false });

    expect((await latestStamp(home.rootDir, SEAT))?.exit).toEqual({ code: NORMAL_EXIT, signal: undefined });
    expect(missingExitWarnings(logger)).toEqual([]);

    const idle = "worker-idle";
    const closing = launchWorker(home, ["/bin/sh", "-c", `read line; exit ${NORMAL_EXIT}`], { seat: idle });
    await awaitPipeRow(daemon, idle);
    daemon.root.clock.advance(AUTHENTICATED_IDLE_TIMEOUT_MS + 1);
    await closing.stdin.end();
    expect(await closing.exited).toBe(NORMAL_EXIT);

    const host = await daemon.connect(daemon.hostToken);
    cleanups.add(() => host.close());
    await awaitAlive({ root: daemon.root, host }, idle, { isAlive: false });

    expect((await latestStamp(home.rootDir, idle))?.exit).toEqual({ code: NORMAL_EXIT, signal: undefined });
    expect(missingExitWarnings(logger)).toEqual([]);
  },
  LONG_TEST_TIMEOUT_MS,
);

test(
  "direct SIGTERM and SIGKILL and forwarded SIGTERM preserve the actual worker signal without missing-exit warnings",
  async () => {
    const home = await rig.freshHome();
    const logger = createMemoryLogger();
    const daemon = await rig.bootOver(home, memoryHolder(), { logger });

    const termWorker = launchWorker(home, ["/bin/sh", "-c", "sleep 60"], { seat: "worker-term" });
    const termRow = await awaitPipeRow(daemon, "worker-term");
    process.kill(termRow.pid, "SIGTERM");
    expect(await termWorker.exited).toBe(SIGTERM_EXIT);
    await awaitAlive(daemon, "worker-term", { isAlive: false });
    expect(await latestStamp(home.rootDir, "worker-term")).toMatchObject({
      reason: "signaled",
      exit: { code: undefined, signal: "SIGTERM" },
    });

    const killWorker = launchWorker(home, ["/bin/sh", "-c", "sleep 60"], { seat: "worker-kill" });
    const killRow = await awaitPipeRow(daemon, "worker-kill");
    process.kill(killRow.pid, "SIGKILL");
    expect(await killWorker.exited).toBe(SIGKILL_EXIT);
    await awaitAlive(daemon, "worker-kill", { isAlive: false });
    expect(await latestStamp(home.rootDir, "worker-kill")).toMatchObject({
      reason: "faultTruncated",
      exit: { code: undefined, signal: "SIGKILL" },
    });

    expect(missingExitWarnings(logger)).toEqual([]);

    const worker = launchWorker(home, ["/bin/sh", "-c", "sleep 60"]);
    await awaitPipeRow(daemon, SEAT);

    worker.kill("SIGTERM");
    expect(await worker.exited).toBe(SIGTERM_EXIT);
    await awaitAlive(daemon, SEAT, { isAlive: false });

    expect(await latestStamp(home.rootDir, SEAT)).toMatchObject({
      reason: "signaled",
      exit: { code: undefined, signal: "SIGTERM" },
    });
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
    const before = await awaitPipeRow(first, SEAT);
    expect(before).toMatchObject({ seat: SEAT, group: WORKER_GROUP, isPipe: true });

    expect(await first.stop()).toBe(0);
    const secondLogger = createMemoryLogger();
    const second = await rig.bootOver(home, holder, { logger: secondLogger });
    const after = await awaitPipeRow(second, SEAT);
    expect(after).toMatchObject({ seat: SEAT, group: WORKER_GROUP, pid: before.pid, isPipe: true });

    await worker.stdin.end();
    expect(await worker.exited).toBe(NORMAL_EXIT);
    await awaitAlive(second, SEAT, { isAlive: false });

    expect((await latestStamp(home.rootDir, SEAT))?.exit).toEqual({ code: NORMAL_EXIT, signal: undefined });
    expect(missingExitWarnings(firstLogger)).toEqual([]);
    expect(missingExitWarnings(secondLogger)).toEqual([]);
  },
  LONG_TEST_TIMEOUT_MS,
);
