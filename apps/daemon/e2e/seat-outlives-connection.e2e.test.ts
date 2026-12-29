import type { SeatdClient } from "@seatd/client/seatd-client";
import { afterEach, describe, expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import { createCleanups } from "./_cleanups.ts";
import { seatdAt } from "./_cli.ts";
import { type DaemonHome, makeHome } from "./_harness.ts";
import { connectedTo } from "./_real-daemon.ts";
import { startRealHolder } from "./_real-holder.ts";
import {
  closedAfterItsRelease,
  endReasonOf,
  holdsWithin,
  isEpisodeOpen,
  isLifeEnded,
  killLife,
  listedSeats,
  type RunningDaemon,
  type SeatRun,
  seatRunOf,
  startDaemon,
} from "./_released-terminal-rig.ts";

/*
 * A seat's life never depends on the connection that spawned it. Over a real daemon and the real terminal holder, a
 * seat spawned with no `detached` runs on once its caller's connection has closed: listed with its process, its
 * episode open, so it still records how the seat ends. At the next daemon start it is taken over like any other seat,
 * never hung up, and `seatd stop` ends it as it ends any seat.
 */

const SEAT = "outliver";
/** A program that saves its work when it is hung up, to the file its first argument names, and exits. */
const SAVES_ON_HANGUP = `trap 'echo saved > "$0"; exit 0' HUP; while :; do sleep 1; done`;
/** What a forced end, at the scope's stop timeout (8 s by default), may take on a loaded host. */
const FORCED_END_MS = 30_000;
const TEST_MS = 90_000;

setDefaultTimeout(TEST_MS);

const cleanups = createCleanups();
afterEach(cleanups.runAll);

/**
 * One root with its real holder and the daemon serving it, a seat spawned on it with no `detached` by a caller whose
 * connection has since closed and been released, the seat's run, and the file the seat saves to if hung up.
 */
interface Scene {
  readonly home: DaemonHome;
  readonly first: RunningDaemon;
  readonly run: SeatRun;
  readonly saved: string;
}

async function closedScene(): Promise<Scene> {
  const home = await makeHome();
  cleanups.add(home.remove);
  const holder = await startRealHolder(home.rootDir);
  cleanups.add(holder.stop);
  const first = startDaemon(cleanups, { root: home.rootDir, home: home.dir });
  const caller = await connectedTo(home.rootDir);
  const saved = `${home.dir}/saved-on-hang-up`;
  const spawned = await caller.spawn({
    seat: SEAT,
    provider: "/bin/sh",
    extraArgs: ["-c", SAVES_ON_HANGUP, saved],
    workDir: home.dir,
  });
  expect(spawned.ok).toBe(true);
  const run = seatRunOf(home.rootDir, SEAT);
  cleanups.add((): void => killLife(run.life));
  await closedAfterItsRelease(caller, { root: home.rootDir, seat: SEAT });
  return { home, first, run, saved };
}

/** A fresh host connection to the daemon now serving the root, closed by a cleanup. */
async function hostNow(scene: Scene): Promise<SeatdClient> {
  const host = await connectedTo(scene.home.rootDir);
  cleanups.add((): void => host.close());
  return host;
}

/** What the seat is: whether its process runs, what is listed, whether its episode is open, and what it saved. */
interface Standing {
  readonly isRunning: boolean;
  readonly listed: readonly { readonly seat: string; readonly pid: number }[];
  readonly isEpisodeOpen: boolean;
  readonly hasSaved: boolean;
}

async function standingOf(scene: Scene, host: SeatdClient): Promise<Standing> {
  return {
    isRunning: !isLifeEnded(scene.run.life),
    listed: await listedSeats(host),
    isEpisodeOpen: isEpisodeOpen(scene.home.rootDir, SEAT),
    hasSaved: await Bun.file(scene.saved).exists(),
  };
}

/** An ordinary live seat: its process runs and is listed, its episode is open, and nothing hung it up. */
function liveSeat(scene: Scene): Standing {
  return {
    isRunning: true,
    listed: [{ seat: SEAT, pid: scene.run.life.pid }],
    isEpisodeOpen: true,
    hasSaved: false,
  };
}

/** How the seat ended: whether its process did in time, what is listed after, and its episode's end. */
interface Ended {
  readonly isLifeEnded: boolean;
  readonly listed: readonly { readonly seat: string; readonly pid: number }[];
  readonly endReason: string | undefined;
}

async function stoppedBySeatd(scene: Scene, host: SeatdClient): Promise<Ended> {
  const stopped = await seatdAt(scene.home.rootDir, ["stop", SEAT]);
  expect(stopped.exitCode).toBe(0);
  const hasLifeEnded = await holdsWithin(() => isLifeEnded(scene.run.life), FORCED_END_MS);
  let listed = await listedSeats(host);
  await holdsWithin(async (): Promise<boolean> => {
    listed = await listedSeats(host);
    return listed.length === 0;
  });
  return { isLifeEnded: hasLifeEnded, listed, endReason: endReasonOf(scene.home.rootDir, SEAT) };
}

/** A seat `seatd stop` ended: its process has ended, nothing is listed, and its episode records the stop. */
const STOPPED: Ended = { isLifeEnded: true, listed: [], endReason: "killed" };

describe("a seat spawned with no `detached`, once its caller's connection has closed", () => {
  test("runs on, listed, its episode open, and `seatd stop` ends it, its episode recording the stop", async () => {
    const scene = await closedScene();
    const host = await hostNow(scene);
    expect(await standingOf(scene, host)).toEqual(liveSeat(scene));
    expect(await stoppedBySeatd(scene, host)).toEqual(STOPPED);
  });

  test("is taken over by the next daemon, not hung up, and `seatd stop` ends it there", async () => {
    const scene = await closedScene();
    expect(await scene.first.stop()).toBe(0);
    startDaemon(cleanups, { root: scene.home.rootDir, home: scene.home.dir });
    const next = await hostNow(scene);
    expect(await standingOf(scene, next)).toEqual(liveSeat(scene));
    expect(await stoppedBySeatd(scene, next)).toEqual(STOPPED);
  });
});
