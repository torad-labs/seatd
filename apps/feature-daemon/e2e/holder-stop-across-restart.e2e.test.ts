import { afterEach, describe, expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import { KILL_EPISODE_VERB } from "@seatd/protocol/verb-kill-episode";
import { createSystemClock } from "#adapters/system-clock/system-clock.adapter.ts";
import { createTerminalHolderAdapter } from "#adapters/terminal-holder/terminal-holder.adapter.ts";
import { holderLaunch } from "#composition/own-build.ts";
import type { TerminalHolder } from "#features/seats/terminal-holder.port.ts";
import { createMemoryLogger } from "#kernel/logger.memory.ts";
import { createCleanups } from "./_cleanups.ts";
import { type CliRun, seatdAt } from "./_cli.ts";
import {
  type BootedDaemon,
  bootDaemon,
  drive,
  makeRealHome,
  type RealDaemonHome,
  unwrap,
} from "./_harness.ts";
import { isRunning, startRealHolder, waitUntil } from "./_real-holder.ts";

/*
 * One `seatd stop` issued across a restart of the feature daemon alone, over the real terminal holder
 * (20-terminal-holder.md section 6.3; 15-fleet-commands.md section 2.4). The holder keeps every seat
 * running through the restart and hands it to the next daemon, so a stop the quiesced daemon refused, or
 * one that found the socket closed, would leave the seat it meant to end running. The stop waits for the
 * next daemon instead and ends the seat there, and the seat beside it keeps running.
 */

const TARGET = "builder-1";
const BESIDE = "builder-2";
/** Long enough for a stop's first try to have met the daemon on its way out, or no daemon. */
const WAITING_MS = 500;

// Each test starts a real holder and boots two daemons over it, which took over Bun's default 5 s at a load near 170.
const TEST_TIMEOUT_MS = 60_000;

setDefaultTimeout(TEST_TIMEOUT_MS);

const cleanups = createCleanups();

afterEach(cleanups.runAll);

/** The holder beside the home's root, reached as a daemon outside systemd reaches it. */
function holderOf(home: RealDaemonHome): () => TerminalHolder {
  return () =>
    createTerminalHolderAdapter({
      rootDir: home.rootDir,
      isManaged: false,
      holderMissing: "seatd-holder.service is not running",
      launch: holderLaunch(home.rootDir, []),
      clock: createSystemClock(),
      logger: createMemoryLogger(),
    });
}

async function bootOver(home: RealDaemonHome): Promise<BootedDaemon> {
  const daemon = await bootDaemon(home, { storage: "sqlite-file", holder: holderOf(home) });
  cleanups.add(async () => {
    await daemon.stop();
  });
  return daemon;
}

/** A home with a real holder and a first daemon running two seats on it. Answers the seats' pids. */
async function twoHeldSeats(): Promise<{
  readonly home: RealDaemonHome;
  readonly first: BootedDaemon;
  readonly target: number;
  readonly beside: number;
}> {
  const home = await makeRealHome();
  cleanups.add(home.remove);
  const holder = await startRealHolder(home.rootDir);
  cleanups.add(() => holder.stop());
  const first = await bootOver(home);
  const target = unwrap(await first.host.spawn({ seat: TARGET, provider: "claude" })).pid;
  const beside = unwrap(await first.host.spawn({ seat: BESIDE, provider: "claude" })).pid;
  return { home, first, target, beside };
}

/** `seatd stop <seat>` as its own process, with the host token beside the socket, as Campaign runs it. */
function stopSeat(home: RealDaemonHome, seat: string): Promise<CliRun> {
  return seatdAt(home.rootDir, ["--json", "stop", seat]);
}

/** Stops the first daemon for a release: the seats stay in the holder. */
async function stopForRelease(first: BootedDaemon): Promise<void> {
  const code = await first.stop();
  if (code !== 0) {
    throw new Error(`the first daemon stopped with ${code}, not 0`);
  }
}

/** The stop's run once the next daemon answered it, the next daemon's clock driven meanwhile. */
async function stopAnswered(next: BootedDaemon, stop: Promise<CliRun>): Promise<CliRun> {
  const run = await drive(next.root, stop);
  if (run.exitCode !== 0) {
    throw new Error(`seatd stop exited ${run.exitCode}: ${run.stdout}${run.stderr}`);
  }
  return run;
}

/** The seats the next daemon runs, by name and pid, once the stopped seat's process ended and the daemon heard it. */
async function seatsLeft(
  next: BootedDaemon,
  target: number,
): Promise<{ readonly seat: string; readonly pid: number }[]> {
  await waitUntil(async () => !(await isRunning(target)), "the stopped seat's process to end");
  const runningSeats = async (): Promise<{ readonly seat: string; readonly pid: number }[]> =>
    unwrap(await next.host.list())
      .seats.filter((row) => !row.hasExited)
      .map((row) => ({ seat: row.seat, pid: row.pid }));
  // The daemon hears the exit from the holder, and settles it on its own clock.
  await drive(
    next.root,
    waitUntil(
      async () => !(await runningSeats()).some((row) => row.seat === TARGET),
      "the daemon to end the seat",
    ),
  );
  return await runningSeats();
}

describe("a seatd stop across a restart of the feature daemon alone", () => {
  test("the new daemon gets an acknowledgement from the holder for the adopted episode, then observes its exit", async () => {
    const home = await makeRealHome();
    cleanups.add(home.remove);
    const holder = await startRealHolder(home.rootDir);
    cleanups.add(() => holder.stop());
    const first = await bootOver(home);
    const target = unwrap(await first.host.spawn({ seat: TARGET, provider: "claude" })).pid;
    const row = unwrap(await first.host.list()).seats.find((seat) => seat.pid === target);
    if (row?.id === undefined) {
      throw new Error("the disposable terminal had no episode");
    }
    await stopForRelease(first);
    const next = await bootOver(home);
    expect(await isRunning(target)).toBe(true);
    const result = await next.host.call("killEpisode", {
      args: { episodeId: row.id },
      read: KILL_EPISODE_VERB.readResult,
    });
    expect(unwrap(result)).toMatchObject({ isKilled: true, observedExit: { signal: 9 } });
    expect(await seatsLeft(next, target)).toEqual([]);
  });

  test("a stop the quiesced daemon refuses ends its seat on the next daemon, and the other seat runs on", async () => {
    const { home, first, target, beside } = await twoHeldSeats();
    unwrap(await first.host.quiesce());

    const stop = stopSeat(home, TARGET);
    // The quiesced daemon refuses the stop: it has to be still waiting when this daemon goes.
    await Bun.sleep(WAITING_MS);
    await stopForRelease(first);
    const next = await bootOver(home);

    const run = await stopAnswered(next, stop);
    expect(JSON.parse(run.stdout.trim())).toMatchObject({ ok: true, result: { killed: true } });
    expect(await seatsLeft(next, target)).toEqual([{ seat: BESIDE, pid: beside }]);
    expect(await isRunning(beside)).toBe(true);
  });

  test("a stop that first finds the socket closed ends its seat on the next daemon, and the other seat runs on", async () => {
    const { home, first, target, beside } = await twoHeldSeats();
    await stopForRelease(first);

    const stop = stopSeat(home, TARGET);
    // No daemon listens now: the stop has to be still waiting when the next one starts.
    await Bun.sleep(WAITING_MS);
    const next = await bootOver(home);

    const run = await stopAnswered(next, stop);
    expect(JSON.parse(run.stdout.trim())).toMatchObject({ ok: true, result: { killed: true } });
    expect(await seatsLeft(next, target)).toEqual([{ seat: BESIDE, pid: beside }]);
    expect(await isRunning(beside)).toBe(true);
  });
});
