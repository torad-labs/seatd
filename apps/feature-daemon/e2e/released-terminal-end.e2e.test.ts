import type { SeatdClient } from "@seatd/client/seatd-client";
import { testsOn } from "@seatd/host/_platform-tests";
import { afterEach, describe, expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import { readSpawnResult } from "@seatd/protocol/verb-results-spawn";
import { createCleanups } from "./_cleanups.ts";
import { seatdAt } from "./_cli.ts";
import { type DaemonHome, makeHome } from "./_harness.ts";
import { startOf } from "./_process-reads.ts";
import { startRealHolder } from "./_real-holder.ts";
import {
  holdsWithin,
  hostOf,
  isEpisodeOpen,
  isLifeEnded,
  killLife,
  type Life,
  listedSeats,
  type RunningDaemon,
  type SeatRun,
  seatRunOf,
  startDaemon,
} from "./_released-terminal-rig.ts";

/*
 * A real daemon over the real terminal holder, stopped with SIGTERM and started again, as a person restarts the
 * service. A seat whose episode is still open is taken over by the next daemon. One whose episode its own run already
 * ended, as a seat spawned without `detached` has once its caller's connection closed, has no seat to belong to: the
 * next daemon releases its terminal, a hang-up as it always was, so a program that saves its work on the hang-up
 * still does, and then stops its scope as a seat's stop does: what ignores the hang-up is ended too, a child its program
 * left in the scope among it, proven by its life having ended.
 */

const SEAT = "stayer";
/** A seat the test's own connection owns, whose episode ends when that connection's release has run. */
const SENTINEL = "sentinel";
/** A program that ignores the hang-up, as `nohup` or a shell trapping HUP does. */
const IGNORES_HANGUP: readonly string[] = ["-c", "trap '' HUP; while :; do sleep 1; done"];
/** A program that saves its work when it is hung up, to the file its first argument names, and exits. */
const SAVES_ON_HANGUP = `trap 'echo saved > "$0"; exit 0' HUP; while :; do sleep 1; done`;
/**
 * A child a program leaves in its scope, one that ignores the hang-up, whose pid goes to `<first argument>.readable`:
 * the runtime its second argument names, whose environment, which places it in its scope, every host can read.
 */
const KEEPS_RUNNING_PAST_HANGUP = 'process.on("SIGHUP", () => {}); setInterval(() => {}, 1000)';
const READABLE_CHILD = `(trap '' HUP; exec "$1" -e '${KEEPS_RUNNING_PAST_HANGUP}') & echo $! > "$0.readable"`;
/** Such a child as a system binary, whose environment macOS hides; its pid goes to `<first argument>.hidden`. */
const HIDDEN_CHILD = `(trap '' HUP; exec sleep 100000) & echo $! > "$0.hidden"`;
/** What a forced end, at the scope's stop timeout (8 s by default), may take on a loaded host. */
const FORCED_END_MS = 30_000;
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

/** A released run, and the next daemon's host. */
interface Released {
  readonly run: SeatRun;
  readonly next: SeatdClient;
}

/** A program a seat runs: its executable, its arguments in the test's home, and what to read of it while it runs. */
interface Program {
  readonly provider: string;
  argsIn(home: string): string[];
  whileRunning?(): Promise<void>;
}

/**
 * Starts the program on a seat spawned without `detached`, closes its caller's connection, which ends the seat's
 * episode, and restarts the daemon. Answers the seat's run and the next daemon's host.
 */
async function releasedAtRestart(program: Program): Promise<Released> {
  const scene = await sceneOverHolder();
  const spawned = await scene.host.spawn({
    seat: SEAT,
    provider: program.provider,
    extraArgs: program.argsIn(scene.home.dir),
    workDir: scene.home.dir,
  });
  expect(spawned.ok).toBe(true);
  const run = runOf(scene);
  await program.whileRunning?.();
  scene.host.close();
  // The caller's connection closing ends a seat it spawned without `detached`: its episode is stamped.
  expect(await holdsWithin(() => !isEpisodeOpen(scene.home.rootDir, SEAT))).toBe(true);
  return { run, next: await restarted(scene) };
}

/**
 * What is left of a released run: whether its process ended in time, whether its run recorded the scope the next
 * daemon stops (systemd's on Linux, the session containment's on macOS), and what the next daemon lists. What else the
 * scope held is proven ended by its own life, where a test starts one.
 */
interface RunEnd {
  readonly isLifeEnded: boolean;
  readonly hasScope: boolean;
  readonly listed: readonly { readonly seat: string; readonly pid: number }[];
}

async function endOf(released: Released): Promise<RunEnd> {
  const { run, next } = released;
  return {
    isLifeEnded: await holdsWithin(() => isLifeEnded(run.life), FORCED_END_MS),
    hasScope: run.scope !== undefined,
    listed: await listedSeats(next),
  };
}

/**
 * Spawns a seat this host's connection owns, closes the connection, and answers once that seat's episode has ended:
 * the connection's release has run by then, and it ends every seat it owns at once.
 */
async function closedAfterItsRelease(scene: Scene): Promise<void> {
  const owned = await scene.host.spawn({ seat: SENTINEL, provider: "/bin/cat", workDir: scene.home.dir });
  expect(owned.ok).toBe(true);
  const sentinel = seatRunOf(scene.home.rootDir, SENTINEL);
  cleanups.add((): void => killLife(sentinel.life));
  scene.host.close();
  expect(await holdsWithin(() => !isEpisodeOpen(scene.home.rootDir, SENTINEL))).toBe(true);
}

/** The file's text, trimmed; empty while it is not there. */
async function textOf(path: string): Promise<string> {
  const file = Bun.file(path);
  if (!(await file.exists())) {
    return "";
  }
  return (await file.text()).trim();
}

/** The life of the process whose pid the file names, read while it runs, with a cleanup that ends it if left. */
async function lifeNamedIn(path: string): Promise<Life> {
  expect(await holdsWithin(async (): Promise<boolean> => (await textOf(path)) !== "")).toBe(true);
  const pid = Number(await textOf(path));
  const life = { pid, start: startOf(pid) };
  cleanups.add((): void => killLife(life));
  return life;
}

/**
 * Releases a program that starts each child `starts` names and ends at the hang-up itself, and answers the run and
 * each child's life, read while it ran.
 */
async function releasedLeaving(
  starts: readonly string[],
): Promise<{ readonly released: Released; readonly children: readonly Life[] }> {
  let base = "";
  const children: Life[] = [];
  const released = await releasedAtRestart({
    provider: "/bin/sh",
    argsIn: (home: string): string[] => {
      base = `${home}/child`;
      return ["-c", `${starts.join("; ")}; wait`, base, process.execPath];
    },
    whileRunning: async (): Promise<void> => {
      for (const kind of ["readable", "hidden"].slice(0, starts.length)) {
        children.push(await lifeNamedIn(`${base}.${kind}`));
      }
    },
  });
  return { released, children };
}

/** A run whose process has ended, its run having recorded a scope, with nothing listed. */
const ENDED: RunEnd = { isLifeEnded: true, hasScope: true, listed: [] };

describe("a terminal the next daemon releases, its seat's episode having ended", () => {
  test("a program that ignores the hang-up is ended by its scope's stop, and nothing is listed", async () => {
    const released = await releasedAtRestart({
      provider: "/bin/sh",
      argsIn: (): string[] => [...IGNORES_HANGUP],
    });
    expect(await endOf(released)).toEqual(ENDED);
  });

  test("a program that ends at the hang-up ends as it always did", async () => {
    const released = await releasedAtRestart({ provider: "/bin/cat", argsIn: (): string[] => [] });
    expect(await endOf(released)).toEqual(ENDED);
  });

  test("a program that saves its work on the hang-up has saved it, and has ended", async () => {
    let saved = "";
    const released = await releasedAtRestart({
      provider: "/bin/sh",
      argsIn: (home: string): string[] => {
        saved = `${home}/saved-on-hang-up`;
        return ["-c", SAVES_ON_HANGUP, saved];
      },
    });
    expect(await holdsWithin(() => Bun.file(saved).exists())).toBe(true);
    expect((await Bun.file(saved).text()).trim()).toBe("saved");
    expect(await endOf(released)).toEqual(ENDED);
  });

  test("a child that ignores the hang-up, left in the scope by a program that ended at it, is ended", async () => {
    const { released, children } = await releasedLeaving([READABLE_CHILD]);
    expect(await holdsWithin(() => children.every(isLifeEnded), FORCED_END_MS)).toBe(true);
    expect(await endOf(released)).toEqual(ENDED);
  });
});

testsOn("darwin", () => {
  describe("on macOS, where a stop finds a process by its environment, leader or terminal", () => {
    test("a system binary left behind by a program that ended is not found, and runs on, while another is ended", async () => {
      const { children } = await releasedLeaving([READABLE_CHILD, HIDDEN_CHILD]);
      const [readable, hidden] = children;
      if (readable === undefined || hidden === undefined) {
        throw new Error("the program wrote fewer pids than it was asked to");
      }
      // The stop has swept the scope once the child it could find has ended: the one it could not runs on.
      expect(await holdsWithin(() => isLifeEnded(readable), FORCED_END_MS)).toBe(true);
      expect(isLifeEnded(hidden)).toBe(false);
    });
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
    await closedAfterItsRelease(scene);
    expect(isEpisodeOpen(scene.home.rootDir, SEAT)).toBe(true);
    await expectTakenOver(await restarted(scene), run);
  });

  test("a seat the seatd command started", async () => {
    const scene = await sceneOverHolder();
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
    // The command's connection closed as it exited, before this host asked for a seat of its own.
    await closedAfterItsRelease(scene);
    expect(isEpisodeOpen(scene.home.rootDir, SEAT)).toBe(true);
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
