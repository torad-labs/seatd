import { managed, type SeatdClient } from "@seatd/client/seatd-client";
import type { ManagedLaunch } from "@seatd/protocol/managed-pipes";
import { ROOT_FILE } from "@seatd/protocol/root-folder";
import { openFleetStore } from "#adapters/sqlite/fleet.sqlite.ts";
import type { Launch, Registration } from "../src/extensions/fleet/managed.port.ts";
import type { Cleanups } from "./_cleanups.ts";
import { unwrap } from "./_harness.ts";
import { until } from "./_holder-activity-rig.ts";
import { DEADLINE, launchKey, managedFixture, type Ready, ready } from "./_managed-pipe.ts";
import type { PlainDaemon, PlainPlace } from "./_plain-daemon.ts";
import { isRunning } from "./_real-holder.ts";

/* A managed session that comes back, with a real daemon, launcher and program, and what a test does to it. */

const STEP = 25;
const LIMIT = 3;
/** Longer than the wait before a second start, so that one which should not come would have. */
const PAST_FIRST_WAIT_MS = 3500;
const SEAT = "brain";

function home(cleanups: Cleanups): Promise<PlainPlace> {
  return managedFixture(cleanups).home();
}
function boot(cleanups: Cleanups, place: PlainPlace): Promise<PlainDaemon> {
  return managedFixture(cleanups).boot(place);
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
async function gone(pid: number): Promise<void> {
  const deadline = Date.now() + DEADLINE;
  while (await isRunning(pid)) {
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
    if (await isRunning(pid)) {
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
