import { createSeatdClient, type SeatdClient } from "@seatd/client/seatd-client";
import { reapWithThisRun } from "@seatd/host/_holder-reaper";
import type { StatusResult } from "@seatd/protocol/verb-results-status";
import { DEFAULT_LIBRARY_PATH } from "@seatd/screen-engine/rio-screen-library";

const ROOT = Bun.fileURLToPath(new URL("../../..", import.meta.url)).replace(/\/$/u, "");
const WAIT_MS = 10_000;
const POLL_MS = 50;
const START_INDEX = 19;
const SPACE = /\s+/u;
const ENTRIES = { holder: "apps/terminal-holder/src/main.ts", daemon: "apps/feature-daemon/src/main.ts" };
const OMITTED_ENV = new Set([
  "TORAD_FLEET_ROOT",
  "INVOCATION_ID",
  "NOTIFY_SOCKET",
  "WATCHDOG_USEC",
  "WATCHDOG_PID",
]);
interface State {
  readonly home: string;
  readonly root: string;
  readonly env: Readonly<Record<string, string>>;
  readonly holder: Bun.Subprocess;
  daemon: Bun.Subprocess | undefined;
  host: SeatdClient | undefined;
}
function unwrap<T>(
  result: { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown },
): T {
  if (!result.ok) {
    throw new Error(JSON.stringify(result.error));
  }
  return result.value;
}
/**
 * Polls until `read` gives a value. `budgetMs` is for a wait the usual one is too short for: a program's own write
 * after a daemon restart, where the holder reattaches the PTY and the program is scheduled before it is seen. The
 * case's own 30 s limit still bounds it.
 */
async function until<T>(
  read: () => Promise<T | undefined>,
  what: string,
  budgetMs: number = WAIT_MS,
): Promise<T> {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== undefined) {
      return value;
    }
    await Bun.sleep(POLL_MS);
  }
  throw new Error(`Timed out waiting for ${what}`);
}
async function stop(child: Bun.Subprocess): Promise<void> {
  if (child.exitCode === null) {
    child.kill("SIGTERM");
  }
  const timer = setTimeout(() => child.kill("SIGKILL"), WAIT_MS);
  try {
    await child.exited;
  } finally {
    clearTimeout(timer);
  }
}
function spawn(
  home: string,
  env: State["env"],
  program: { readonly name: keyof typeof ENTRIES; readonly entry?: string | undefined },
): Bun.Subprocess {
  return Bun.spawn([process.execPath, `${ROOT}/${program.entry ?? ENTRIES[program.name]}`], {
    cwd: ROOT,
    env,
    stdin: "ignore",
    stdout: "ignore",
    stderr: Bun.file(`${home}/${program.name}.log`),
  });
}
async function connect(state: State): Promise<SeatdClient> {
  let lastError: unknown;
  try {
    return await until(async () => {
      if (state.daemon !== undefined && state.daemon.exitCode !== null) {
        throw new Error(`Daemon ended: ${await Bun.file(`${state.home}/daemon.log`).text()}`);
      }
      let token: string;
      try {
        token = (await Bun.file(`${state.root}/host.token`).text()).trim();
      } catch (error: unknown) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
          throw error;
        }
        lastError = error;
        return;
      }
      if (token.length === 0) {
        return;
      }
      const connected = await createSeatdClient({ socketPath: `${state.root}/seatd.sock`, token });
      if (connected.ok) {
        return connected.value;
      }
      lastError = connected.error;
    }, "the independent daemon socket");
  } catch (error: unknown) {
    if (lastError !== undefined) {
      throw new Error(`${String(error)} (last startup error: ${String(lastError)})`, { cause: error });
    }
    throw error;
  }
}
async function close(state: State): Promise<void> {
  try {
    if (state.host?.isOpen === true) {
      const listing = await state.host.list();
      if (listing.ok) {
        await Promise.all(listing.value.seats.map((seat) => state.host?.kill(seat.seat)));
      }
    }
  } finally {
    state.host?.close();
    try {
      if (state.daemon !== undefined) {
        await stop(state.daemon);
      }
    } finally {
      await stop(state.holder);
      await Bun.spawn(["rm", "-rf", "--", state.home]).exited;
    }
  }
}
function rigOf(state: State): HolderActivityRig {
  return {
    home: state.home,
    holderPid: state.holder.pid,
    get daemonPid(): number {
      return state.daemon?.pid ?? 0;
    },
    get host(): SeatdClient {
      if (state.host === undefined) {
        throw new Error("Disconnected fixture");
      }
      return state.host;
    },
    stopDaemon: async (signal: "SIGTERM" | "SIGKILL"): Promise<number> => {
      const child = state.daemon;
      if (child === undefined) {
        throw new Error("No daemon to stop");
      }
      child.kill(signal);
      return await child.exited;
    },
    restart: async (): Promise<void> => {
      if (state.daemon !== undefined) {
        await stop(state.daemon);
      }
      state.host?.close();
      state.daemon = spawn(state.home, state.env, { name: "daemon" });
      state.host = await connect(state);
    },
    close: (): Promise<void> => close(state),
  };
}
export interface HolderActivityRig {
  readonly home: string;
  readonly holderPid: number;
  readonly daemonPid: number;
  readonly host: SeatdClient;
  stopDaemon(signal: "SIGTERM" | "SIGKILL"): Promise<number>;
  restart(): Promise<void>;
  close(): Promise<void>;
}
export { until, unwrap };
/**
 * Actual sibling processes, public client only, private roots and normal seat scopes; no service management.
 * `settings` are daemon variables the test sets on both processes, such as a cap's ceiling. `options.holderEntry`
 * starts the holder from another entry under the repository, such as a test-only composition of it.
 */
export async function holderActivityRig(
  settings: Readonly<Record<string, string>> = {},
  options: { readonly holderEntry?: string } = {},
): Promise<HolderActivityRig> {
  const home = `/tmp/seatd-holder-activity-${crypto.randomUUID()}`;
  const root = `${home}/state`;
  if ((await Bun.spawn(["mkdir", "-m", "700", "-p", root, `${home}/work`]).exited) !== 0) {
    throw new Error("Private fixture setup failed");
  }
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(Bun.env)) {
    if (value !== undefined && !OMITTED_ENV.has(key)) {
      env[key] = value;
    }
  }
  env.HOME = home;
  env.SEATD_ROOT = root;
  env.SEATD_SCREEN_ENGINE_LIBRARY = DEFAULT_LIBRARY_PATH;
  Object.assign(env, settings);
  const state: State = {
    home,
    root,
    env,
    holder: spawn(home, env, { name: "holder", entry: options.holderEntry }),
    daemon: undefined,
    host: undefined,
  };
  // A suite's rig is closed by its test or its `afterAll`; this ends the holder with the run when neither did.
  reapWithThisRun(state.holder);
  try {
    await until(
      async () =>
        (await Bun.file(`${home}/holder.log`).text()).includes("the holder is listening") || undefined,
      "the independent holder",
    );
    state.daemon = spawn(home, env, { name: "daemon" });
    state.host = await connect(state);
    return rigOf(state);
  } catch (error) {
    await close(state);
    throw error;
  }
}
export async function statusWhen(
  rig: HolderActivityRig,
  seat: string,
  options: { accepts(status: StatusResult): boolean },
): Promise<StatusResult> {
  let latest: StatusResult | undefined;
  try {
    return await until(async () => {
      const answer = await rig.host.status(seat);
      if (!answer.ok) {
        return;
      }
      latest = answer.value;
      if (options.accepts(latest)) {
        return latest;
      }
    }, `public ${seat} activity`);
  } catch (error) {
    throw new Error(
      `${String(error)}: ${JSON.stringify(latest?.activity)}\n${await Bun.file(`${rig.home}/daemon.log`).text()}\n${await Bun.file(`${rig.home}/holder.log`).text()}`,
      { cause: error },
    );
  }
}
export async function startIdentity(pid: number): Promise<string> {
  const stat = await Bun.file(`/proc/${pid}/stat`).text();
  const value = stat
    .slice(stat.lastIndexOf(") ") + 2)
    .trim()
    .split(SPACE)[START_INDEX];
  if (value === undefined) {
    throw new Error("No live PID start identity");
  }
  return value;
}
