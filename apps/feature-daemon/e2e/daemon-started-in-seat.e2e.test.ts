import type { SeatdClient } from "@seatd/client/seatd-client";
import { afterEach, expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import { hostFacts } from "#adapters/transcripts/_process-scope-fixtures.ts";
import { createCleanups } from "./_cleanups.ts";
import { makeHome } from "./_harness.ts";
import { becomes, connectedTo, daemonOver, endAtTheEnd, isAlive } from "./_real-daemon.ts";
import { startRealHolder } from "./_real-holder.ts";

/*
 * A daemon restarted by hand from inside one of its seats carries that seat's scope, as a shell in the seat hands it on.
 * Under session containment (macOS, and Linux with no systemd user manager) a stop finds a seat's processes by that
 * scope, so the daemon asked to stop that seat must end the seat and go on serving the others, over a real holder.
 */

const DAEMON = Bun.fileURLToPath(new URL("../src/main.ts", import.meta.url));
const TEST_MS = 90_000;
const SCOPE = "SEATD_SCOPE";
/** A user manager that cannot be reached, so Linux runs its seats in session containment as a Mac does. */
const SESSION_CONTAINMENT: readonly (readonly [string, string])[] = [
  ["SEATD_ALLOW_UNCAPPED", "1"],
  ["SEATD_SCOPE_STOP_TIMEOUT_SECONDS", "1"],
  ["XDG_RUNTIME_DIR", "/nonexistent/seatd-e2e"],
  ["DBUS_SESSION_BUS_ADDRESS", "unix:path=/nonexistent/seatd-e2e/bus"],
];

setDefaultTimeout(TEST_MS);

const cleanups = createCleanups();
afterEach(cleanups.runAll);

/** Starts a seat running Bun, whose environment every host shows, and answers its process's pid. */
async function seatRunning(
  host: SeatdClient,
  start: { readonly seat: string; readonly workDir: string },
): Promise<number> {
  const { seat, workDir } = start;
  const spawned = await host.spawn({
    seat,
    provider: process.execPath,
    workDir,
    extraArgs: ["--eval", "setInterval(() => undefined, 1_000_000);"],
  });
  if (!spawned.ok) {
    throw new Error(`${seat} did not start: ${JSON.stringify(spawned.error)}`);
  }
  endAtTheEnd(cleanups, spawned.value.pid);
  return spawned.value.pid;
}

/** The scope the process at `pid` was placed in, once its program has started with it. */
function scopeOf(pid: number): Promise<string> {
  return becomes("the seat's scope", (): string | undefined => {
    const read = hostFacts().environment(pid, [SCOPE]);
    if (read.kind !== "known") {
      return undefined;
    }
    return read.value.get(SCOPE);
  });
}

test("a daemon started inside a seat ends that seat when asked and serves on, its holder and other seats running", async () => {
  const home = await makeHome();
  cleanups.add(home.remove);
  const holder = await startRealHolder(home.rootDir);
  cleanups.add(holder.stop);
  const place = { root: home.rootDir, home: home.dir, cleanups, isHeld: true };
  const first = daemonOver(DAEMON, { ...place, settings: Object.fromEntries(SESSION_CONTAINMENT) });
  const before = await connectedTo(home.rootDir);
  const target = await seatRunning(before, { seat: "target", workDir: home.dir });
  const beside = await seatRunning(before, { seat: "beside", workDir: home.dir });
  const scope = await scopeOf(target);
  before.close();
  first.kill("SIGTERM");
  expect(await first.exited).toBe(0);

  const settings = Object.fromEntries([...SESSION_CONTAINMENT, [SCOPE, scope]]);
  const second = daemonOver(DAEMON, { ...place, settings });
  const host = await connectedTo(home.rootDir);
  expect(await host.kill("target")).toMatchObject({ ok: true });
  await becomes("the stopped seat's end", async (): Promise<true | undefined> => {
    const listed = await host.list();
    if (
      listed.ok &&
      !isAlive(target) &&
      !listed.value.seats.some((row) => row.seat === "target" && !row.hasExited)
    ) {
      return true;
    }
    return undefined;
  });
  expect([second.exitCode, isAlive(holder.pid), isAlive(beside)]).toEqual([null, true, true]);
  host.close();
});
