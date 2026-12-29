import { afterEach, describe, expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import { createMemoryLogger } from "@seatd/host/logger.memory";
import type { LogFields, Logger } from "#kernel/logger.port.ts";
import { createCleanups } from "./_cleanups.ts";
import { type BootedDaemon, makeRealHome, type RealDaemonHome, unwrap } from "./_harness.ts";
import { hashShowing, SEAT } from "./_memory-holder-rig.ts";
import {
  bootOverRealHolder,
  isRunning,
  lineageOf,
  startRealHolder,
  stopHolderProcess,
  waitUntil,
} from "./_real-holder.ts";

/*
 * The feature daemon over the real terminal holder: a seat starts on a terminal the holder keeps, the
 * daemon restarts, and the next one finds the same process, the same screen, and the seat's token still
 * accepted. The seat is a real shell script that answers each line it reads with the next of three chunks,
 * so the second answer shows the process kept its place across the restart.
 */

// Each test starts a real holder and boots two daemons over it, which took over Bun's default 5 s at a load near 170.
const TEST_TIMEOUT_MS = 30_000;

setDefaultTimeout(TEST_TIMEOUT_MS);

const cleanups = createCleanups();

afterEach(cleanups.runAll);

/** A log in memory. A holder the daemon says it started itself ends after the test. */
function loggerEndingStartedHolder(): Logger {
  const logger = createMemoryLogger();
  return {
    ...logger,
    info: (message: string, fields?: LogFields): void => {
      logger.info(message, fields);
      if (
        message === "no terminal holder answered, so this daemon started one" &&
        typeof fields?.pid === "number"
      ) {
        const { pid } = fields;
        cleanups.add(() => stopHolderProcess(pid));
      }
    },
  };
}

function bootOver(home: RealDaemonHome): Promise<BootedDaemon> {
  return bootOverRealHolder(cleanups, home, { logger: loggerEndingStartedHolder() });
}

/** Settles once the seat's script has turned echo off, so a line written to it is not echoed. */
function seatReady(home: RealDaemonHome): Promise<void> {
  return waitUntil(() => Bun.file(home.seatReadyPath).exists(), "the seat's script to be ready");
}

/** The seat's row in `list`, as the test compares it across daemons. */
async function seatRow(daemon: BootedDaemon): Promise<{ seat: string; pid: number; hasExited: boolean }[]> {
  return unwrap(await daemon.host.list()).seats.map((row) => ({
    seat: row.seat,
    pid: row.pid,
    hasExited: row.hasExited,
  }));
}

/** Starts the seat, has it answer once, and stops the daemon for a release. Answers the seat's pid, token and screen. */
async function seatHandedOn(
  home: RealDaemonHome,
): Promise<{ readonly pid: number; readonly token: string; readonly hash: string }> {
  const first = await bootOver(home);
  const spawned = unwrap(await first.host.spawn({ seat: SEAT, provider: "claude" }));
  await seatReady(home);
  unwrap(await first.host.write({ seat: SEAT, bytes: "one\r" }));
  const hash = await hashShowing(first, "first chunk");
  const code = await first.stop();
  if (code !== 0) {
    throw new Error(`the first daemon stopped with ${code}, not 0`);
  }
  return { pid: spawned.pid, token: spawned.token, hash };
}

describe("the feature daemon over the real terminal holder", () => {
  test("a restarted daemon finds the same process, the same screen, and the seat's token still accepted", async () => {
    const home = await makeRealHome();
    cleanups.add(home.remove);
    const holder = await startRealHolder(home.rootDir);
    cleanups.add(() => holder.stop());

    const before = await seatHandedOn(home);
    expect(await isRunning(before.pid)).toBe(true);

    const second = await bootOver(home);
    expect(await seatRow(second)).toEqual([{ seat: SEAT, pid: before.pid, hasExited: false }]);
    expect(await hashShowing(second, "first chunk")).toBe(before.hash);
    const seat = await second.connect(before.token);
    expect(unwrap(await seat.whoami()).seat).toBe(SEAT);
    seat.close();
    // The process kept its place: the next line it reads is its second.
    unwrap(await second.host.write({ seat: SEAT, bytes: "two\r" }));
    await hashShowing(second, "second chunk");
  });

  test("a daemon that finds no holder starts one in a session of its own, which outlives the daemon", async () => {
    const home = await makeRealHome();
    cleanups.add(home.remove);

    const before = await seatHandedOn(home);
    const holderPid = (await lineageOf(before.pid)).parent;
    expect((await lineageOf(holderPid)).isSessionLeader).toBe(true);
    expect(await isRunning(before.pid)).toBe(true);

    const second = await bootOver(home);
    expect(await seatRow(second)).toEqual([{ seat: SEAT, pid: before.pid, hasExited: false }]);
    expect((await lineageOf(before.pid)).parent).toBe(holderPid);
  });
});
