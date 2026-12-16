import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { AUTHENTICATED_IDLE_TIMEOUT_MS } from "@seatd/protocol/limits";
import type { SeatRow } from "@seatd/protocol/verb-results-roster";
import { awaitValue } from "./_awaits.ts";
import { createCleanups } from "./_cleanups.ts";
import { type CliRun, childEnvironment, jsonOf, LONG_TEST_TIMEOUT_MS, SEATD_ENTRY } from "./_cli.ts";
import { type BootedDaemon, type DaemonHome, unwrap } from "./_harness.ts";
import { memoryHolder, memoryHolderRig } from "./_memory-holder-rig.ts";

/*
 * `seatd rename` on a running pipe seat (33-session-names.md section 5, 32-pipe-seats.md section 4): a real
 * `seatd-pipe` runs a program as seat `desk`, as Claude Desktop starts one, and a caller gives it a name of its own.
 * The seat is listed by that name, still answers to the one its launcher registered, and keeps the new one when its
 * launcher loses its connection and registers the same process again, and when the daemon restarts under it. A name
 * another seat or a declaration holds, and one no seat may have, are refused, and change nothing.
 */

const PIPE_ENTRY = Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url));
const PROGRAM = ["/bin/sh", "-c", 'while read line; do echo "got $line"; done'];
const LAUNCHED = "desk";
const RENAMED = "desk-reviews";
const EXIT_REFUSED = 4;
/** What the launcher says once it registered its process again with a seatd that answered. */
const REGISTERED_AGAIN = `seat ${LAUNCHED} registered again`;

const cleanups = createCleanups();
afterEach(cleanups.runAll);
const rig = memoryHolderRig(cleanups);

interface Desk {
  readonly launcher: Bun.Subprocess<"pipe", "pipe", "pipe">;
  /** Everything the launcher wrote to its standard error so far. */
  stderr(): string;
}

/** `seatd-pipe --name desk` running the program, its standard error read as it comes. */
async function launchDesk(home: DaemonHome): Promise<Desk> {
  const workDir = `${home.dir}/work`;
  await Bun.spawn(["mkdir", "-p", workDir]).exited;
  const launcher = Bun.spawn([process.execPath, PIPE_ENTRY, "--name", LAUNCHED, "--", ...PROGRAM], {
    cwd: workDir,
    env: childEnvironment({}, home.rootDir),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  let written = "";
  const decoder = new TextDecoder();
  const reading = (async (): Promise<void> => {
    for await (const chunk of launcher.stderr) {
      written += decoder.decode(chunk, { stream: true });
    }
  })();
  cleanups.add(async () => {
    launcher.kill();
    await reading;
  });
  return { launcher, stderr: () => written };
}

/** One `seatd` run against the daemon, as a person types it. */
async function seatd(daemon: BootedDaemon, args: readonly string[]): Promise<CliRun> {
  const child = Bun.spawn([process.execPath, SEATD_ENTRY, ...args], {
    env: childEnvironment({ env: Object.entries(daemon.root.config.seatEnv) }, daemon.home.rootDir),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

/** The pipe seat's row once it runs, by whichever name it is listed under. */
function deskRow(daemon: Pick<BootedDaemon, "root" | "host">, listedAs: string): Promise<SeatRow> {
  return awaitValue(
    daemon,
    async () => {
      const row = unwrap(await daemon.host.list()).seats.find((listed) => listed.seat === listedAs);
      if (row?.isPipe === true && row.pid !== undefined && row.pid > 0) {
        return row;
      }
    },
    { what: `the pipe seat listed as ${listedAs}` },
  );
}

function namesListed(daemon: Pick<BootedDaemon, "host">): Promise<readonly string[]> {
  return daemon.host.list().then((listed) => unwrap(listed).seats.map((row) => row.seat));
}

test(
  "a running pipe seat takes the name its caller gives it, answers to both, and is refused a name it may not have",
  async () => {
    const home = await rig.freshHome();
    const daemon = await rig.bootOver(home, memoryHolder());
    await launchDesk(home);
    const before = await deskRow(daemon, LAUNCHED);

    const renamed = await seatd(daemon, ["rename", LAUNCHED, RENAMED, "--json"]);
    expect(renamed.exitCode).toBe(0);
    expect(jsonOf(renamed)).toEqual({
      ok: true,
      command: "rename",
      result: { seat: RENAMED, from: LAUNCHED, launchedAs: LAUNCHED, sessionNamed: false },
      error: undefined,
      reason: undefined,
    });
    const row = await deskRow(daemon, RENAMED);
    expect(row).toMatchObject({ launchedAs: LAUNCHED, pid: before.pid, isPipe: true });
    expect(await namesListed(daemon)).toEqual([RENAMED]);
    expect(unwrap(await daemon.host.status(LAUNCHED)).process.pid).toBe(before.pid);

    unwrap(await daemon.host.spawn({ seat: "eli-1", provider: "claude" }));
    unwrap(await daemon.host.declare({ seat: "planned", provider: "claude", workDir: home.dir }));
    for (const [to, error] of [
      ["eli-1", "DECLARATION_EXISTS"],
      ["planned", "DECLARATION_EXISTS"],
      ["desk/reviews", "MALFORMED"],
    ] as const) {
      const refused = await seatd(daemon, ["rename", RENAMED, to, "--json"]);
      expect({ exitCode: refused.exitCode, error: jsonOf(refused).error }).toEqual({
        exitCode: EXIT_REFUSED,
        error,
      });
    }
    expect((await namesListed(daemon)).toSorted()).toEqual([RENAMED, "eli-1"]);
    expect(await deskRow(daemon, RENAMED)).toMatchObject({ launchedAs: LAUNCHED, pid: before.pid });
  },
  LONG_TEST_TIMEOUT_MS,
);

test(
  "a renamed pipe seat keeps its name when its launcher loses its connection, and across a restart of seatd",
  async () => {
    const home = await rig.freshHome();
    const holder = memoryHolder();
    const first = await rig.bootOver(home, holder);
    const desk = await launchDesk(home);
    const before = await deskRow(first, LAUNCHED);
    unwrap(await first.host.seatRename(LAUNCHED, RENAMED));

    // Every connection idle past its lease is closed, the launcher's held one among them, so it connects again and,
    // asking `identify`, hears the seat's new name: it registers the same process under the one it launched.
    first.root.clock.advance(AUTHENTICATED_IDLE_TIMEOUT_MS + 1);
    const host = await first.connect(first.hostToken);
    cleanups.add(() => host.close());
    const reconnected = { root: first.root, host };
    await awaitValue(reconnected, () => desk.stderr().includes(REGISTERED_AGAIN) || undefined, {
      what: "the launcher registering its seat again after its connection closed",
    });
    expect(desk.stderr()).not.toContain("would not register");
    expect(await deskRow(reconnected, RENAMED)).toMatchObject({ launchedAs: LAUNCHED, pid: before.pid });
    expect(await namesListed(reconnected)).toEqual([RENAMED]);

    expect(await first.stop()).toBe(0);
    const second = await rig.bootOver(home, holder);
    expect(await deskRow(second, RENAMED)).toMatchObject({ launchedAs: LAUNCHED, pid: before.pid });
    expect(await namesListed(second)).toEqual([RENAMED]);
    expect(unwrap(await second.host.status(LAUNCHED)).process.pid).toBe(before.pid);

    desk.launcher.stdin.write("hello\n");
    await desk.launcher.stdin.end();
    const [code, stdout] = await Promise.all([
      desk.launcher.exited,
      new Response(desk.launcher.stdout).text(),
    ]);
    expect({ code, stdout }).toEqual({ code: 0, stdout: "got hello\n" });
  },
  LONG_TEST_TIMEOUT_MS,
);
