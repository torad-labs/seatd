import type { SeatdClient } from "@seatd/client/seatd-client";
import { afterEach, describe, expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import { readSpawnResult } from "@seatd/protocol/verb-results-spawn";
import { createCleanups } from "./_cleanups.ts";
import { seatdAt } from "./_cli.ts";
import { type DaemonHome, makeHome } from "./_harness.ts";
import { startRealHolder } from "./_real-holder.ts";
import {
  holdsWithin,
  hostOf,
  isEpisodeOpen,
  isLifeEnded,
  killLife,
  listedSeats,
  type RunningDaemon,
  type SeatRun,
  scopeStateOf,
  seatRunOf,
  startDaemon,
} from "./_released-terminal-rig.ts";

/*
 * A real daemon over the real terminal holder, stopped with SIGTERM and started again, as a person restarts the
 * service. A seat whose episode is still open is taken over by the next daemon. One whose episode its own run already
 * ended, as a seat spawned without `detached` has once its caller's connection closed, has no seat to belong to: the
 * next daemon releases its terminal, a hang-up as it always was, so a program that saves its work on the hang-up
 * still does, and then stops its scope as a seat's stop does: what ignores the hang-up is ended too, proven by its
 * life having ended.
 */

const SEAT = "stayer";
/** A program that ignores the hang-up, as `nohup` or a shell trapping HUP does. */
const IGNORES_HANGUP: readonly string[] = ["-c", "trap '' HUP; while :; do sleep 1; done"];
/** A program that saves its work when it is hung up, to the file its first argument names, and exits. */
const SAVES_ON_HANGUP = `trap 'echo saved > "$0"; exit 0' HUP; while :; do sleep 1; done`;
/** What a forced end, at the scope's stop timeout (8 s by default), may take on a loaded host. */
const FORCED_END_MS = 30_000;
/** How long a closed caller's connection is given to reach the daemon where nothing records that it has. */
const CLOSE_SETTLE_MS = 300;
const TEST_MS = 90_000;

setDefaultTimeout(TEST_MS);

const cleanups = createCleanups();
afterEach(cleanups.runAll);

/** One root with its real holder and a first daemon serving it, and a host connected to that daemon. */
interface Scene {
  readonly home: DaemonHome;
  readonly first: RunningDaemon;
  readonly host: SeatdClient;
}

async function sceneOverHolder(): Promise<Scene> {
  const home = await makeHome();
  cleanups.add(home.remove);
  const holder = await startRealHolder(home.rootDir);
  cleanups.add(holder.stop);
  const first = startDaemon(cleanups, { root: home.rootDir, home: home.dir });
  const host = await hostOf(home.rootDir);
  return { home, first, host };
}

/** The seat's run, read while it runs, with a cleanup that ends its process should the test leave it running. */
function runOf(scene: Scene): SeatRun {
  const run = seatRunOf(scene.home.rootDir, SEAT);
  cleanups.add((): void => killLife(run.life));
  return run;
}

/** Stops the first daemon as its service manager does, and starts the next one over the same root and holder. */
async function restarted(scene: Scene): Promise<SeatdClient> {
  expect(await scene.first.stop()).toBe(0);
  startDaemon(cleanups, { root: scene.home.rootDir, home: scene.home.dir });
  const next = await hostOf(scene.home.rootDir);
  cleanups.add((): void => next.close());
  return next;
}

/** The next daemon took the seat over: `list` shows it with the same process, and that process still runs. */
async function expectTakenOver(next: SeatdClient, run: SeatRun): Promise<void> {
  expect(await listedSeats(next)).toEqual([{ seat: SEAT, pid: run.life.pid }]);
  expect(isLifeEnded(run.life)).toBe(false);
}

/**
 * Starts the program on a seat spawned without `detached`, closes its caller's connection, which ends the seat's
 * episode, and restarts the daemon. Answers the seat's run and the next daemon's host.
 */
async function releasedAtRestart(
  provider: string,
  argsIn: (home: string) => string[],
): Promise<{ readonly run: SeatRun; readonly next: SeatdClient }> {
  const scene = await sceneOverHolder();
  const spawned = await scene.host.spawn({
    seat: SEAT,
    provider,
    extraArgs: argsIn(scene.home.dir),
    workDir: scene.home.dir,
  });
  expect(spawned.ok).toBe(true);
  const run = runOf(scene);
  scene.host.close();
  // The caller's connection closing ends a seat it spawned without `detached`: its episode is stamped.
  expect(await holdsWithin(() => !isEpisodeOpen(scene.home.rootDir, SEAT))).toBe(true);
  return { run, next: await restarted(scene) };
}

/** What is left of a released run: whether its process and scope ended in time, and what the next daemon lists. */
interface RunEnd {
  readonly isLifeEnded: boolean;
  readonly isScopeEnded: boolean;
  readonly listed: readonly { readonly seat: string; readonly pid: number }[];
}

async function endOf(released: { readonly run: SeatRun; readonly next: SeatdClient }): Promise<RunEnd> {
  const { run, next } = released;
  return {
    isLifeEnded: await holdsWithin(() => isLifeEnded(run.life), FORCED_END_MS),
    // A scope that ran nothing, or one stopped and gone, reads `inactive`; `none` where no scope was made.
    isScopeEnded: await holdsWithin(() => ["inactive", "none"].includes(scopeStateOf(run.scope))),
    listed: await listedSeats(next),
  };
}

/** A run whose process and scope have ended, with nothing listed. */
const ENDED: RunEnd = { isLifeEnded: true, isScopeEnded: true, listed: [] };

describe("a terminal the next daemon releases, its seat's episode having ended", () => {
  test("a program that ignores the hang-up is ended, with its scope, and nothing is listed", async () => {
    const released = await releasedAtRestart("/bin/sh", (): string[] => [...IGNORES_HANGUP]);
    expect(await endOf(released)).toEqual(ENDED);
  });

  test("a program that ends at the hang-up ends as it always did", async () => {
    const released = await releasedAtRestart("/bin/cat", (): string[] => []);
    expect(await endOf(released)).toEqual(ENDED);
  });

  test("a program that saves its work on the hang-up has saved it, and has ended", async () => {
    let saved = "";
    const released = await releasedAtRestart("/bin/sh", (home: string): string[] => {
      saved = `${home}/saved-on-hang-up`;
      return ["-c", SAVES_ON_HANGUP, saved];
    });
    expect(await holdsWithin(() => Bun.file(saved).exists())).toBe(true);
    expect((await Bun.file(saved).text()).trim()).toBe("saved");
    expect(await endOf(released)).toEqual(ENDED);
  });
});

describe("a seat whose episode is open is taken over by the next daemon, as before", () => {
  test("a detached seat whose caller closed its connection", async () => {
    const scene = await sceneOverHolder();
    const spawned = await scene.host.call("spawn", {
      args: { seat: SEAT, provider: "/bin/cat", workDir: scene.home.dir, detached: true },
      read: readSpawnResult,
    });
    expect(spawned.ok).toBe(true);
    const run = runOf(scene);
    scene.host.close();
    await Bun.sleep(CLOSE_SETTLE_MS);
    await expectTakenOver(await restarted(scene), run);
  });

  test("a seat the seatd command started", async () => {
    const scene = await sceneOverHolder();
    scene.host.close();
    const started = await seatdAt(scene.home.rootDir, [
      "start",
      SEAT,
      "--provider",
      "/bin/cat",
      "--work-dir",
      scene.home.dir,
    ]);
    expect(started.exitCode).toBe(0);
    const run = runOf(scene);
    await Bun.sleep(CLOSE_SETTLE_MS);
    await expectTakenOver(await restarted(scene), run);
  });

  test("a seat whose caller is still connected when the daemon stops", async () => {
    const scene = await sceneOverHolder();
    const spawned = await scene.host.spawn({ seat: SEAT, provider: "/bin/cat", workDir: scene.home.dir });
    expect(spawned.ok).toBe(true);
    const run = runOf(scene);
    // The host stays connected through the first daemon's stop, and closes only once the next one serves.
    const next = await restarted(scene);
    scene.host.close();
    await expectTakenOver(next, run);
  });
});
