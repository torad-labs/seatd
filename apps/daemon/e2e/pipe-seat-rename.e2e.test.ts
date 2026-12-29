import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { awaitPipeRow } from "./_awaits.ts";
import { createCleanups } from "./_cleanups.ts";
import {
  type CliRun,
  childEnvironment,
  EXIT_FAILED,
  jsonOf,
  LONG_TEST_TIMEOUT_MS,
  PIPE_ENTRY,
  seatdAt,
} from "./_cli.ts";
import { type BootedDaemon, type DaemonHome, unwrap } from "./_harness.ts";
import { memoryHolder, memoryHolderRig } from "./_memory-holder-rig.ts";

/*
 * `seatd rename` on a running pipe seat: a real `seatd-pipe` runs a program as seat `desk`, as Claude Desktop starts
 * one, and a caller gives it a name of its own. The seat is listed by that name and still answers to the one its
 * launcher registered. A name another seat or a declaration holds, and one no seat may have, are refused, and change
 * nothing. How the seat keeps its new name across its launcher's reconnect, a stop of seatd and a restart is in
 * pipe-seat-rename-restart.e2e.test.ts.
 */

const PROGRAM = ["/bin/sh", "-c", 'while read line; do echo "got $line"; done'];
const LAUNCHED = "desk";
const RENAMED = "desk-reviews";

const cleanups = createCleanups();
afterEach(cleanups.runAll);
const rig = memoryHolderRig(cleanups);

/** `seatd-pipe --name desk` running the program, its standard error drained as it comes. */
async function launchDesk(home: DaemonHome): Promise<void> {
  const workDir = `${home.dir}/work`;
  await Bun.spawn(["mkdir", "-p", workDir]).exited;
  const launcher = Bun.spawn([process.execPath, PIPE_ENTRY, "--name", LAUNCHED, "--", ...PROGRAM], {
    cwd: workDir,
    env: childEnvironment({}, home.rootDir),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const draining = new Response(launcher.stderr).text();
  cleanups.add(async () => {
    launcher.kill();
    await draining;
  });
}

/** One `seatd` run against the daemon, as a person types it. */
function seatd(daemon: BootedDaemon, args: readonly string[]): Promise<CliRun> {
  return seatdAt(daemon.home.rootDir, args, { env: Object.entries(daemon.root.config.seatEnv) });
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
    const before = await awaitPipeRow(daemon, LAUNCHED);

    const renamed = await seatd(daemon, ["rename", LAUNCHED, RENAMED, "--json"]);
    expect(renamed.exitCode).toBe(0);
    expect(jsonOf(renamed)).toEqual({
      ok: true,
      command: "rename",
      result: { seat: RENAMED, from: LAUNCHED, launchedAs: LAUNCHED, sessionNamed: false },
      error: undefined,
      reason: undefined,
    });
    const row = await awaitPipeRow(daemon, RENAMED);
    expect(row).toMatchObject({ launchedAs: LAUNCHED, pid: before.pid, isPipe: true });
    expect(await namesListed(daemon)).toEqual([RENAMED]);
    expect(unwrap(await daemon.host.status(LAUNCHED)).process.pid).toBe(before.pid);

    unwrap(await daemon.host.spawn({ seat: "lab-1", provider: "claude" }));
    unwrap(await daemon.host.declare({ seat: "planned", provider: "claude", workDir: home.dir }));
    for (const [to, error] of [
      ["lab-1", "DECLARATION_EXISTS"],
      ["planned", "DECLARATION_EXISTS"],
      ["desk/reviews", "MALFORMED"],
    ] as const) {
      const refused = await seatd(daemon, ["rename", RENAMED, to, "--json"]);
      expect({ exitCode: refused.exitCode, error: jsonOf(refused).error }).toEqual({
        exitCode: EXIT_FAILED,
        error,
      });
    }
    expect((await namesListed(daemon)).toSorted()).toEqual([RENAMED, "lab-1"]);
    expect(await awaitPipeRow(daemon, RENAMED)).toMatchObject({ launchedAs: LAUNCHED, pid: before.pid });
  },
  LONG_TEST_TIMEOUT_MS,
);
