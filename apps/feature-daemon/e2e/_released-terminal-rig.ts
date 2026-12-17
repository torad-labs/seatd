import { createSeatdClient, type SeatdClient } from "@seatd/client/seatd-client";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { createEpisodeRepositorySqlite } from "#adapters/sqlite/episode.sqlite.ts";
import { openSeatdDatabase } from "#adapters/sqlite/seatd-database.ts";
import { hostFacts } from "#adapters/transcripts/_process-scope-fixtures.ts";
import type { StoredEpisode } from "#features/seats/episode.repository.ts";
import { parseSeatName } from "#kernel/seat-name.ts";
import type { Cleanups } from "./_cleanups.ts";
import { startOf } from "./_process-reads.ts";

/*
 * Real daemons, started from the daemon's own entry over one root and its real terminal holder, one after another as a
 * person restarts the service, and what a seat's run left behind: its process's life, read as its pid and its start,
 * the episode its daemon recorded for it, and the systemd scope that episode names.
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

/** What a seat's run recorded: its life, whether its episode is still open, and the scope it names. */
interface SeatRun {
  readonly life: Life;
  readonly isEpisodeOpen: boolean;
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
  const child = Bun.spawn([process.execPath, "--no-env-file", DAEMON], {
    cwd: place.home,
    env: Object.fromEntries([
      ["HOME", place.home],
      ["PATH", "/usr/bin:/bin"],
      [SEATD_VARIABLE.root.current, place.root],
      ["XDG_RUNTIME_DIR", Bun.env.XDG_RUNTIME_DIR],
      ["DBUS_SESSION_BUS_ADDRESS", Bun.env.DBUS_SESSION_BUS_ADDRESS],
    ]),
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  cleanups.add((): void => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
  });
  return {
    stop: async (): Promise<number | null> => {
      child.kill("SIGTERM");
      await child.exited;
      return child.exitCode;
    },
  };
}

/** A host connection to the daemon now serving `root`. Its token is read each try: each daemon writes its own. */
async function hostOf(root: string): Promise<SeatdClient> {
  let connected: SeatdClient | undefined;
  const isConnected = await holdsWithin(async (): Promise<boolean> => {
    const file = Bun.file(`${root}/host.token`);
    if (!(await file.exists())) {
      return false;
    }
    const token = (await file.text()).trim();
    const result = await createSeatdClient({ socketPath: `${root}/seatd.sock`, token });
    if (result.ok) {
      connected = result.value;
    }
    return result.ok;
  });
  if (!isConnected || connected === undefined) {
    throw new Error(`no daemon answered on ${root}`);
  }
  return connected;
}

/** The seats `list` shows, by name and pid. */
async function listedSeats(host: SeatdClient): Promise<{ readonly seat: string; readonly pid: number }[]> {
  const listed = await host.list();
  if (!listed.ok) {
    throw new Error(`list failed: ${JSON.stringify(listed.error)}`);
  }
  return listed.value.seats.map((row) => ({ seat: row.seat, pid: row.pid }));
}

/** The seat's latest episode as the root's database records it. */
function latestEpisodeOf(root: string, seat: string): StoredEpisode | undefined {
  const name = parseSeatName(seat);
  if (!name.ok) {
    throw new Error(`${seat} is not a seat name`);
  }
  using opened = openSeatdDatabase({ path: `${root}/seatd.db` });
  const episodes = createEpisodeRepositorySqlite({
    database: opened.database,
    daemonRun: (): never => {
      throw new Error("this reader records no run");
    },
  });
  return episodes.latestOf(name.value);
}

/** The seat's latest run, read while its process runs, so its start is that process's. */
function seatRunOf(root: string, seat: string): SeatRun {
  const latest = latestEpisodeOf(root, seat);
  if (latest === undefined) {
    throw new Error(`seat ${seat} has no recorded run`);
  }
  return {
    life: { pid: latest.pid, start: startOf(latest.pid) },
    isEpisodeOpen: latest.terminal === undefined,
    scope: latest.scope,
  };
}

/** Whether the seat's latest episode is still open now. */
function isEpisodeOpen(root: string, seat: string): boolean {
  const latest = latestEpisodeOf(root, seat);
  return latest !== undefined && latest.terminal === undefined;
}

/** The systemd user manager's state of the scope: `inactive` for one it no longer runs; `none` where none was made. */
function scopeStateOf(scope: string | undefined): string {
  if (scope === undefined) {
    return "none";
  }
  const shown = Bun.spawnSync(["systemctl", "--user", "show", "--property=ActiveState", "--value", scope]);
  return new TextDecoder().decode(shown.stdout).trim();
}

export type { Life, RunningDaemon, SeatRun };
export {
  holdsWithin,
  hostOf,
  isEpisodeOpen,
  isLifeEnded,
  killLife,
  listedSeats,
  scopeStateOf,
  seatRunOf,
  startDaemon,
};
