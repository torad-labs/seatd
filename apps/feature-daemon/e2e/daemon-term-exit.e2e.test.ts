import { createSeatdClient, type SeatdClient } from "@seatd/client/seatd-client";
import { afterEach, expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { createDaemonRunRepositorySqlite } from "#adapters/sqlite/daemon-run.sqlite.ts";
import { openSeatdDatabase } from "#adapters/sqlite/seatd-database.ts";
import { SHUTDOWN_DEADLINE_MS } from "#features/daemon/daemon.types.ts";
import { createCleanups } from "./_cleanups.ts";
import { makeHome } from "./_harness.ts";
import { startRealHolder } from "./_real-holder.ts";

/*
 * A real daemon process, over a real terminal holder, ends on SIGTERM as it always has: exit 0, the run recorded
 * as graceful, well inside the deadline, and the seat it ran still running under the holder. The daemon's own entry
 * (src/main.ts) is what runs, so the end of its run (the disposal under the force deadline) is the path under test.
 */

const DAEMON = Bun.fileURLToPath(new URL("../src/main.ts", import.meta.url));
const STEP_MS = 50;
/** What a start or a stop may take on a loaded host, and what a stop that is well inside the deadline takes. */
const WAIT_MS = 30_000;
const TEST_MS = 90_000;
const WELL_INSIDE_MS: number = SHUTDOWN_DEADLINE_MS / 2;

setDefaultTimeout(TEST_MS);

const cleanups = createCleanups();
afterEach(cleanups.runAll);

/** Looks every STEP_MS until `probe` answers, and fails with `what` when WAIT_MS passes. */
async function becomes<Value>(
  what: string,
  probe: () => Promise<Value | undefined> | Value | undefined,
): Promise<Value> {
  const until = performance.now() + WAIT_MS;
  for (;;) {
    const found = await probe();
    if (found !== undefined) {
      return found;
    }
    if (performance.now() > until) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await Bun.sleep(STEP_MS);
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // ESRCH is a process that is gone; anything else (EPERM) is a process there, not ours to signal.
    return !(error instanceof Error && "code" in error && error.code === "ESRCH");
  }
}

function daemonOver(root: string, home: string): Bun.Subprocess<"ignore", "ignore", "pipe"> {
  const child = Bun.spawn([process.execPath, "--no-env-file", DAEMON], {
    cwd: home,
    env: Object.fromEntries([
      ["HOME", home],
      ["PATH", "/usr/bin:/bin"],
      [SEATD_VARIABLE.root.current, root],
      ["XDG_RUNTIME_DIR", Bun.env.XDG_RUNTIME_DIR],
      ["DBUS_SESSION_BUS_ADDRESS", Bun.env.DBUS_SESSION_BUS_ADDRESS],
    ]),
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });
  cleanups.add((): Promise<void> => {
    child.kill("SIGKILL");
    return Promise.resolve();
  });
  return child;
}

async function connectedTo(root: string): Promise<SeatdClient> {
  const token = await becomes("the host token", async (): Promise<string | undefined> => {
    const file = Bun.file(`${root}/host.token`);
    if (await file.exists()) {
      return (await file.text()).trim();
    }
    return undefined;
  });
  return await becomes("the daemon's answer", async (): Promise<SeatdClient | undefined> => {
    const result = await createSeatdClient({ socketPath: `${root}/seatd.sock`, token });
    if (result.ok) {
      return result.value;
    }
    return undefined;
  });
}

/** Whether the last run the root's database records ended gracefully, which the next start reads to skip recovery. */
function endedGracefully(root: string): boolean {
  using opened = openSeatdDatabase({ path: `${root}/seatd.db` });
  const last = createDaemonRunRepositorySqlite({ database: opened.database }).previous();
  return last?.endedGracefullyAt !== undefined;
}

test("a daemon stopped by SIGTERM exits 0, marks its run graceful, inside its deadline, and leaves its seat running", async () => {
  const home = await makeHome();
  cleanups.add(home.remove);
  const holder = await startRealHolder(home.rootDir);
  cleanups.add(holder.stop);
  const daemon = daemonOver(home.rootDir, home.dir);
  const host = await connectedTo(home.rootDir);
  const spawned = await host.spawn({ seat: "stayer", provider: "/bin/cat", workDir: home.dir });
  expect(spawned.ok).toBe(true);
  const seatPid = await becomes("the seat's pid", async (): Promise<number | undefined> => {
    const listed = await host.list();
    if (!listed.ok) {
      return undefined;
    }
    return listed.value.seats.find((row) => row.seat === "stayer")?.pid;
  });
  cleanups.add((): Promise<void> => {
    process.kill(seatPid, "SIGKILL");
    return Promise.resolve();
  });
  host.close();
  const stoppedAt = performance.now();
  daemon.kill("SIGTERM");
  const code = await becomes("the daemon's exit", (): number | undefined => daemon.exitCode ?? undefined);
  expect(code).toBe(0);
  expect(performance.now() - stoppedAt).toBeLessThan(WELL_INSIDE_MS);
  expect(endedGracefully(home.rootDir)).toBe(true);
  expect(isAlive(seatPid)).toBe(true);
});
