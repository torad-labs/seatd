import type { SeatdClient } from "@seatd/client/seatd-client";
import { afterEach, expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import { createCleanups } from "./_cleanups.ts";
import { makeHome } from "./_harness.ts";
import { becomes, connectedTo, daemonOver, endAtTheEnd, isAlive } from "./_real-daemon.ts";
import { startRealHolder } from "./_real-holder.ts";

/*
 * A daemon restarted by hand from inside one of its seats, over a real holder: it runs on that seat's terminal, below
 * the seat's shell or in its place, and carries its scope. Under session containment (macOS, and Linux with no systemd
 * user manager) a stop finds a seat's processes by all three, so the daemon asked to stop that seat must end what is
 * the seat's and go on serving the others, with its own terminal gone; and it must refuse where the seat is itself.
 */

const DAEMON = Bun.fileURLToPath(new URL("../src/main.ts", import.meta.url));
const TEST_MS = 90_000;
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

/** Runs the daemon's entry once the test says so, as a person types it in the seat's shell, and notes its pid. */
const TYPED = `until [ -e "$GO" ]; do sleep 0.05; done
RUN='echo $$ > "$NOTED"; exec "$0" "$@"'`;

/** What the daemon is started from: the seat's shell, which stays above it, or the seat's own program, replaced by it. */
const STARTED_FROM = {
  shell: `${TYPED}
/bin/sh -c "$RUN" "$@"
sleep 1000`,
  leader: `${TYPED}
exec /bin/sh -c "$RUN" "$@"`,
};

async function started(
  host: SeatdClient,
  spawn: Parameters<SeatdClient["spawn"]>[0],
): Promise<{ readonly pid: number }> {
  const spawned = await host.spawn(spawn);
  if (!spawned.ok) {
    throw new Error(`${spawn.seat} did not start: ${JSON.stringify(spawned.error)}`);
  }
  endAtTheEnd(cleanups, spawned.value.pid);
  return spawned.value;
}

/** Starts a seat running Bun for as long as the test does, and answers its process's pid. */
async function seatRunning(host: SeatdClient, seat: string, workDir: string): Promise<number> {
  const { pid } = await started(host, {
    seat,
    provider: process.execPath,
    workDir,
    extraArgs: ["--eval", "setInterval(() => undefined, 1_000_000);"],
  });
  return pid;
}

/** Waits until the daemon lists the seat as ended, or no more. */
async function endOf(host: SeatdClient, seat: string): Promise<void> {
  await becomes(`the end of ${seat}`, async (): Promise<true | undefined> => {
    const listed = await host.list();
    if (listed.ok && !listed.value.seats.some((row) => row.seat === seat && !row.hasExited)) {
      return true;
    }
    return undefined;
  });
}

/** A daemon a person restarted by hand inside the seat `target`, beside another seat, both held across the restart. */
interface Restarted {
  readonly host: SeatdClient;
  readonly daemon: number;
  readonly holder: number;
  readonly target: number;
  readonly beside: number;
}

async function restartedInside(from: keyof typeof STARTED_FROM): Promise<Restarted> {
  const home = await makeHome();
  cleanups.add(home.remove);
  const holder = await startRealHolder(home.rootDir);
  cleanups.add(holder.stop);
  const settings = Object.fromEntries(SESSION_CONTAINMENT);
  const place = { root: home.rootDir, home: home.dir, cleanups, isHeld: true, settings };
  const first = daemonOver(DAEMON, place);
  const before = await connectedTo(home.rootDir);
  const go = `${home.dir}/go`;
  const noted = `${home.dir}/daemon.pid`;
  const variables = [...SESSION_CONTAINMENT, ["HOME", home.dir], ["SEATD_ROOT", home.rootDir]];
  const command = ["env", ...variables.map(([name, value]) => `${name}=${value}`), process.execPath];
  const { pid: target } = await started(before, {
    seat: "target",
    provider: "/bin/sh",
    workDir: home.dir,
    extraArgs: ["-c", STARTED_FROM[from], "sh", ...command, "--no-env-file", DAEMON],
    env: Object.fromEntries([
      ["GO", go],
      ["NOTED", noted],
    ]),
  });
  const beside = await seatRunning(before, "beside", home.dir);
  before.close();
  first.kill("SIGTERM");
  expect(await first.exited).toBe(0);

  await Bun.write(go, "");
  const daemon = await becomes("the daemon's pid", async (): Promise<number | undefined> => {
    const file = Bun.file(noted);
    if (!(await file.exists())) {
      return undefined;
    }
    return Number.parseInt(await file.text(), 10) || undefined;
  });
  endAtTheEnd(cleanups, daemon);
  return { host: await connectedTo(home.rootDir), daemon, holder: holder.pid, target, beside };
}

/** The daemon still does a daemon's work: it starts a seat, ends it, and stops when told to. */
async function expectServing(running: Restarted, workDir: string): Promise<void> {
  const { host, daemon } = running;
  await seatRunning(host, "after", workDir);
  expect(await host.kill("after")).toMatchObject({ ok: true, value: { isKilled: true } });
  await endOf(host, "after");
  expect([daemon, running.holder, running.beside].map(isAlive)).toEqual([true, true, true]);
  host.close();
  process.kill(daemon, "SIGTERM");
  await becomes("the daemon's end when told to stop", (): true | undefined => {
    if (isAlive(daemon)) {
      return undefined;
    }
    return true;
  });
}

test("a daemon started from a seat's shell ends that seat when asked and serves on, its terminal gone and its other seats running", async () => {
  const running = await restartedInside("shell");
  expect(running.daemon).not.toBe(running.target);

  expect(await running.host.kill("target")).toMatchObject({ ok: true, value: { isKilled: true } });
  await endOf(running.host, "target");
  expect(isAlive(running.target)).toBe(false);

  await expectServing(running, "/");
});

test("a daemon that is a seat's own program refuses to end that seat, and serves on", async () => {
  const running = await restartedInside("leader");
  expect(running.daemon).toBe(running.target);

  expect(await running.host.kill("target")).toMatchObject({
    ok: false,
    error: { reason: "seat target runs this daemon, which never ends itself: stop the daemon instead" },
  });

  await expectServing(running, "/");
});
