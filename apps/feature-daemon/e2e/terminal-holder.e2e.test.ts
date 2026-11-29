import { afterEach, describe, expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import { createSystemClock } from "#adapters/system-clock/system-clock.adapter.ts";
import { createTerminalHolderAdapter } from "#adapters/terminal-holder/terminal-holder.adapter.ts";
import { holderLaunch } from "#composition/own-build.ts";
import type { TerminalHolder } from "#features/seats/terminal-holder.port.ts";
import { createMemoryLogger } from "#kernel/logger.memory.ts";
import type { LogFields } from "#kernel/logger.port.ts";
import { awaitValue } from "./_awaits.ts";
import { createCleanups } from "./_cleanups.ts";
import { type BootedDaemon, bootDaemon, makeRealHome, type RealDaemonHome, unwrap } from "./_harness.ts";
import { isRunning, lineageOf, startRealHolder, stopHolderProcess, waitUntil } from "./_real-holder.ts";

/*
 * The feature daemon over the real terminal holder (20-terminal-holder.md section 8): a seat starts on a
 * terminal the holder keeps, the daemon restarts, and the next one finds the same process, the same screen,
 * and the seat's token still accepted. The seat is a real shell script that answers each line it reads with
 * the next of three chunks, so the second answer shows the process kept its place across the restart.
 */

const SEAT = "eli-1";

// Each test starts a real holder and boots two daemons over it, which took over Bun's default 5 s at a load near 170.
const TEST_TIMEOUT_MS = 30_000;

setDefaultTimeout(TEST_TIMEOUT_MS);

const cleanups = createCleanups();

afterEach(cleanups.runAll);

/** The holder beside the home's root, reached as a daemon outside systemd reaches it. */
function holderOf(home: RealDaemonHome): () => TerminalHolder {
  const logger = createMemoryLogger();
  return () =>
    createTerminalHolderAdapter({
      rootDir: home.rootDir,
      isManaged: false,
      holderMissing: "seatd-holder.service is not running",
      launch: holderLaunch(home.rootDir, []),
      clock: createSystemClock(),
      logger: {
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
      },
    });
}

async function bootOver(home: RealDaemonHome): Promise<BootedDaemon> {
  const daemon = await bootDaemon(home, { storage: "sqlite-file", holder: holderOf(home) });
  cleanups.add(async () => {
    await daemon.stop().catch(() => undefined);
  });
  return daemon;
}

/** The screen's hash once its text shows `text`. */
function hashShowing(daemon: BootedDaemon, text: string): Promise<string> {
  return awaitValue(
    daemon,
    async () => {
      const screen = unwrap(await daemon.host.readScreen(SEAT));
      if ("frame" in screen && screen.frame.includes(text)) {
        return screen.hash;
      }
    },
    { what: `${text} on the seat's screen` },
  );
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
