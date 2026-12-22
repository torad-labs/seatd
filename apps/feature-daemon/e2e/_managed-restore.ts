import { managed, type SeatdClient } from "@seatd/client/seatd-client";
import type { ManagedLaunch, ManagedRequest } from "@seatd/protocol/managed-pipes";
import { ROOT_FILE } from "@seatd/protocol/root-folder";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { openFleetStore } from "#adapters/sqlite/fleet.sqlite.ts";
import type { Registration } from "../src/extensions/fleet/managed.port.ts";
import type { createCleanups } from "./_cleanups.ts";
import { unwrap } from "./_harness.ts";
import { until } from "./_holder-activity-rig.ts";
import { DEADLINE, launchKey, type Ready, ready } from "./_managed-pipe.ts";
import {
  bootPlainDaemon,
  type PlainDaemon,
  type PlainPlace,
  plainPlace,
  removePlace,
} from "./_plain-daemon.ts";

/* A managed session that comes back, with a real daemon, launcher and program, and what a test does to it. */

const STEP = 25;
const LIMIT = 3;
/** Longer than the wait before a second start, so that one which should not come would have. */
const PAST_FIRST_WAIT_MS = 3500;
const SEAT = "brain";
const LAUNCHER = Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url));
const SETTINGS: Readonly<Record<string, string>> = {
  [SEATD_VARIABLE.managedLauncher.current]: LAUNCHER,
  [SEATD_VARIABLE.allowUncapped.current]: "1",
};
type Launch = Extract<ManagedRequest, { op: "launch" }>;
type Cleanups = ReturnType<typeof createCleanups>;

async function home(cleanups: Cleanups): Promise<PlainPlace> {
  const place = await plainPlace("private");
  cleanups.add(() => removePlace(place));
  return place;
}
async function boot(cleanups: Cleanups, place: PlainPlace): Promise<PlainDaemon> {
  const daemon = await bootPlainDaemon(place, SETTINGS);
  cleanups.add(() => daemon.close());
  return daemon;
}
function launchOf(place: PlainPlace, argv: readonly string[] = ["/bin/cat"]): Launch {
  return {
    op: "launch",
    launchKey,
    session: "run-a:brain",
    seat: SEAT,
    restore: true,
    template: { id: "brain", workspace: "isolated", cwd: place.home, argv, adapter: "raw" },
  };
}
async function inspect(host: SeatdClient): Promise<ManagedLaunch> {
  return unwrap(await managed(host, { op: "inspect", launchKey }));
}
/** The launch once `isMet` holds of it. */
async function once(host: SeatdClient, isMet: (row: ManagedLaunch) => boolean): Promise<ManagedLaunch> {
  const deadline = Date.now() + DEADLINE;
  let row = await inspect(host);
  while (!isMet(row)) {
    if (Date.now() > deadline) {
      throw new Error(`the launch stayed as ${JSON.stringify(row)}`);
    }
    await Bun.sleep(STEP);
    row = await inspect(host);
  }
  return row;
}
/** The episode that came after `last`, once it is ready. */
async function after(host: SeatdClient, last: ManagedLaunch): Promise<Ready> {
  await once(host, (row) => row.source !== last.source && row.status === "ready");
  return await ready(host);
}
/** The process a launch wrote down. A launch is ready a moment before its launcher has named the program it started. */
async function pidIn(row: ManagedLaunch, name: "launcher.pid" | "program.json"): Promise<number> {
  return await until(async () => {
    const said: number | { readonly pid?: number } = await Bun.file(`${row.directory}/${name}`).json();
    if (typeof said === "number") {
      return said;
    }
    return said.pid;
  }, `the process in ${name}`);
}
function isThere(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") {
      return false;
    }
    throw error;
  }
}
async function gone(pid: number): Promise<void> {
  const deadline = Date.now() + DEADLINE;
  while (isThere(pid)) {
    if (Date.now() > deadline) {
      throw new Error(`process ${pid} did not end`);
    }
    await Bun.sleep(STEP);
  }
}
type Store = ReturnType<typeof openFleetStore>;
function inStore<T>(place: PlainPlace, use: (store: Store, record: Registration) => T): T {
  using store = openFleetStore(`${place.root}/${ROOT_FILE.database}.fleet`);
  const record = store.launch(launchKey);
  if (record === undefined) {
    throw new Error("no saved launch");
  }
  return use(store, record);
}
/** The launch as it is saved. Unlike `inspect`, this does not make the daemon look at it. */
function saved(place: PlainPlace): Registration {
  return inStore(place, (_store, record) => record);
}
/** Waits until `isMet` holds of the launch as it is saved. */
async function onceSaved(place: PlainPlace, isMet: (record: Registration) => boolean): Promise<void> {
  const deadline = Date.now() + DEADLINE;
  while (!isMet(saved(place))) {
    if (Date.now() > deadline) {
      throw new Error(`the saved launch stayed as ${JSON.stringify(saved(place).receipt)}`);
    }
    await Bun.sleep(STEP);
  }
}
/** Changes the saved launch while no daemon runs. */
function rewrite(place: PlainPlace, change: (record: Registration) => Registration): void {
  inStore(place, (store, record) => store.saveLaunch(change(record)));
}
/** The program in the session's terminal, once it is another one than `last`. */
async function terminalPid(host: SeatdClient, last?: number): Promise<number> {
  return await until(async () => {
    const rows = unwrap(await host.list()).seats;
    const pid = rows.find((row) => row.seat === `${SEAT}-tty` && !row.hasExited)?.pid;
    if (typeof pid === "number" && pid !== last) {
      return pid;
    }
  }, "the session's terminal");
}

/** Kills what runs of a session whose daemon is gone. A program that reads its input ends with its launcher. */
async function killed(row: ManagedLaunch): Promise<void> {
  const pids = [await pidIn(row, "launcher.pid"), await pidIn(row, "program.json")];
  for (const pid of pids) {
    if (isThere(pid)) {
      process.kill(pid, "SIGKILL");
    }
    await gone(pid);
  }
}

export {
  after,
  boot,
  gone,
  home,
  inStore,
  inspect,
  isThere,
  killed,
  LIMIT,
  launchOf,
  once,
  onceSaved,
  PAST_FIRST_WAIT_MS,
  pidIn,
  rewrite,
  SEAT,
  saved,
  terminalPid,
};
