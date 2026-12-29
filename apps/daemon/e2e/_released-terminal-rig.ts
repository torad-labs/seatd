import type { SeatdClient } from "@seatd/client/seatd-client";
import { readSeatInfoResult } from "@seatd/protocol/verb-seat-info";
import { createEpisodeRepositorySqlite } from "#adapters/sqlite/episode.sqlite.ts";
import { openSeatdDatabase } from "#adapters/sqlite/seatd-database.ts";
import { hostFacts } from "#adapters/transcripts/_process-scope-fixtures.ts";
import type { EpisodeRepository, StoredEpisode } from "#features/seats/episode.repository.ts";
import { seatNamed } from "#kernel/_seat-names.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { Cleanups } from "./_cleanups.ts";
import { unwrap } from "./_harness.ts";
import { startOf } from "./_process-reads.ts";
import { connectedTo, daemonOver } from "./_real-daemon.ts";

/*
 * Real daemons, started from the daemon's own entry over one root and its real terminal holder, one after another as a
 * person restarts the service, and what a seat's run left behind: its process's life, read as its pid and its start,
 * and the episode its daemon recorded for it, with the scope that episode names.
 */

const DAEMON = Bun.fileURLToPath(new URL("../src/main.ts", import.meta.url));
const STEP_MS = 25;
/** What a start, a stop or an end may take on a loaded host. */
const WAIT_MS = 15_000;

/** One life of a process: its pid and its start, as the host read them while it ran. */
interface Life {
  readonly pid: number;
  readonly start: string;
}

/** What a seat's run recorded: its life, and the scope its episode names. */
interface SeatRun {
  readonly life: Life;
  readonly scope: string | undefined;
}

/** A daemon process over the root, ended with SIGTERM as its service manager ends it. */
interface RunningDaemon {
  stop(): Promise<number | null>;
}

/** Looks every STEP_MS until `probe` answers true, and answers whether it did before `ms` passed. */
async function holdsWithin(probe: () => Promise<boolean> | boolean, ms: number = WAIT_MS): Promise<boolean> {
  const until = performance.now() + ms;
  while (performance.now() < until) {
    if (await probe()) {
      return true;
    }
    await Bun.sleep(STEP_MS);
  }
  return await probe();
}

/** Whether this life has ended: no process holds its pid, or one with another start does. */
function isLifeEnded(life: Life): boolean {
  const fact = hostFacts().fact(life.pid);
  return fact.kind !== "known" || fact.value.start !== life.start;
}

/** Ends a process this test started, by its life: only while the pid still names that life. */
function killLife(life: Life): void {
  if (!isLifeEnded(life)) {
    process.kill(life.pid, "SIGKILL");
  }
}

/** Starts a daemon from its entry over `root`, in `home`. Its stop is SIGTERM; a cleanup kills one left running. */
function startDaemon(
  cleanups: Cleanups,
  place: { readonly root: string; readonly home: string },
): RunningDaemon {
  const child = daemonOver(DAEMON, { ...place, cleanups, isHeld: true });
  return {
    stop: async (): Promise<number | null> => {
      child.kill("SIGTERM");
      await child.exited;
      return child.exitCode;
    },
  };
}

/** The seats `list` shows, by name and pid. */
async function listedSeats(host: SeatdClient): Promise<{ readonly seat: string; readonly pid: number }[]> {
  return unwrap(await host.list()).seats.map((row) => ({ seat: row.seat, pid: row.pid }));
}

/** How many attached clients view the seat now, as `seatInfo` counts them. */
async function viewersOf(host: SeatdClient, seat: string): Promise<number> {
  return unwrap(await host.call("seatInfo", { args: { seat }, read: readSeatInfoResult })).viewers;
}

/**
 * Attaches the caller to the seat, closes the caller's connection, and answers once the daemon has released that
 * connection: the release lets the attach go in the same turn as all else it releases, so once the seat has no viewer,
 * the release has run.
 */
async function closedAfterItsRelease(
  caller: SeatdClient,
  where: { readonly root: string; readonly seat: string },
): Promise<void> {
  unwrap(await caller.attach({ seat: where.seat }));
  const observer = await connectedTo(where.root);
  try {
    if ((await viewersOf(observer, where.seat)) !== 1) {
      throw new Error(`seat ${where.seat} is not viewed by its caller alone`);
    }
    caller.close();
    if (!(await holdsWithin(async (): Promise<boolean> => (await viewersOf(observer, where.seat)) === 0))) {
      throw new Error(`the daemon never released the caller's connection to ${where.seat}`);
    }
  } finally {
    observer.close();
  }
}

/** Runs `use` on the root's episodes, as its database records them, with the seat's name read. */
function withEpisodes<T>(
  where: { readonly root: string; readonly seat: string },
  use: (episodes: EpisodeRepository, seat: SeatName) => T,
): T {
  using opened = openSeatdDatabase({ path: `${where.root}/seatd.db` });
  const episodes = createEpisodeRepositorySqlite({
    database: opened.database,
    daemonRun: (): never => {
      throw new Error("this reader records no run");
    },
  });
  return use(episodes, seatNamed(where.seat));
}

/** The seat's latest episode as the root's database records it. */
function latestEpisodeOf(root: string, seat: string): StoredEpisode | undefined {
  return withEpisodes({ root, seat }, (episodes, name) => episodes.latestOf(name));
}

/** How the seat's latest episode ended, as recorded; undefined while it is open. */
function endReasonOf(root: string, seat: string): string | undefined {
  return latestEpisodeOf(root, seat)?.terminal?.reason;
}

/**
 * Records the seat's latest episode as ended, `faultTruncated`, while no daemon runs over the root: what a daemon
 * leaves that ended between stamping a seat's episode and ending its process.
 */
function endEpisodeOf(root: string, seat: string): void {
  withEpisodes({ root, seat }, (episodes, name): void => {
    const latest = episodes.latestOf(name);
    if (latest === undefined) {
      throw new Error(`seat ${seat} has no recorded run`);
    }
    const at = Date.now();
    episodes.stampTerminal(latest.id, { reason: "faultTruncated", at, exit: undefined, cause: undefined });
  });
}

/** The seat's latest run, read while its process runs, so its start is that process's. */
function seatRunOf(root: string, seat: string): SeatRun {
  const latest = latestEpisodeOf(root, seat);
  if (latest === undefined) {
    throw new Error(`seat ${seat} has no recorded run`);
  }
  return {
    life: { pid: latest.pid, start: startOf(latest.pid) },
    scope: latest.scope,
  };
}

/** Whether the seat's latest episode is still open now. */
function isEpisodeOpen(root: string, seat: string): boolean {
  const latest = latestEpisodeOf(root, seat);
  return latest !== undefined && latest.terminal === undefined;
}

export type { Life, RunningDaemon, SeatRun };
export {
  closedAfterItsRelease,
  endEpisodeOf,
  endReasonOf,
  holdsWithin,
  isEpisodeOpen,
  isLifeEnded,
  killLife,
  listedSeats,
  seatRunOf,
  startDaemon,
};
