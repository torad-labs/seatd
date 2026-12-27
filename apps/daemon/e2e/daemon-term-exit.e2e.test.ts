import { afterEach, expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import { createDaemonRunRepositorySqlite } from "#adapters/sqlite/daemon-run.sqlite.ts";
import { openSeatdDatabase } from "#adapters/sqlite/seatd-database.ts";
import { SHUTDOWN_DEADLINE_MS } from "#features/daemon/daemon.types.ts";
import { createCleanups } from "./_cleanups.ts";
import { makeHome } from "./_harness.ts";
import { becomes, connectedTo, daemonOver, endAtTheEnd, isAlive } from "./_real-daemon.ts";
import { startRealHolder } from "./_real-holder.ts";

/*
 * A real daemon process, over a real terminal holder, ends on SIGTERM as it always has: exit 0, the run recorded
 * as graceful, well inside the deadline, and the seat it ran still running under the holder. The daemon's own entry
 * (src/main.ts) is what runs, so the end of its run (the disposal under the force deadline) is the path under test.
 */

const DAEMON = Bun.fileURLToPath(new URL("../src/main.ts", import.meta.url));
const TEST_MS = 90_000;
const WELL_INSIDE_MS: number = SHUTDOWN_DEADLINE_MS / 2;

setDefaultTimeout(TEST_MS);

const cleanups = createCleanups();
afterEach(cleanups.runAll);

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
  const daemon = daemonOver(DAEMON, { root: home.rootDir, home: home.dir, cleanups, isHeld: true });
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
  endAtTheEnd(cleanups, seatPid);
  host.close();
  const stoppedAt = performance.now();
  daemon.kill("SIGTERM");
  const code = await becomes("the daemon's exit", (): number | undefined => daemon.exitCode ?? undefined);
  expect(code).toBe(0);
  expect(performance.now() - stoppedAt).toBeLessThan(WELL_INSIDE_MS);
  expect(endedGracefully(home.rootDir)).toBe(true);
  expect(isAlive(seatPid)).toBe(true);
});
