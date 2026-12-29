import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import type { SeatRow } from "@seatd/protocol/verb-results-roster";
import { realPathOf } from "#adapters/host-files/root-folder.adapter.ts";
import { awaitDelivery, awaitPipeRow, awaitValue } from "./_awaits.ts";
import { bootWithWorkDir, childEnvironment, LONG_TEST_TIMEOUT_MS, PIPE_ENTRY } from "./_cli.ts";
import { createFleetWorld, type FleetDaemon } from "./_fleet.ts";
import { scriptOf, unwrap } from "./_harness.ts";

/*
 * `seatd-pipe` against a booted daemon: the launcher Claude Desktop names, run as its own process with its
 * standard streams on pipes, as Desktop runs it. Its program reads and writes those pipes itself, with nothing
 * between, while seatd lists it as a pipe seat and keeps the exit it reports.
 */

const PROGRAM_EXIT = 7;
const PROGRAM = ["/bin/sh", "-c", `read line; echo "got $line"; exit ${PROGRAM_EXIT}`];
const world = createFleetWorld();
afterEach(world.runAll);

function rowOf(daemon: FleetDaemon, seat: string): Promise<SeatRow | undefined> {
  return daemon.host.list().then((listed) => unwrap(listed).seats.find((row) => row.seat === seat));
}

/** Starts `seatd-pipe` the way Desktop does: its own process, stdin and stdout on pipes, in the session's folder. */
function launch(
  daemon: FleetDaemon,
  input: { readonly workDir: string; readonly args: readonly string[] },
): Bun.Subprocess<"pipe", "pipe", "pipe"> {
  return Bun.spawn([process.execPath, PIPE_ENTRY, ...input.args], {
    cwd: input.workDir,
    env: childEnvironment({}, daemon.home.rootDir),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
}

test(
  "a program run through seatd-pipe keeps its own pipes, is listed as a pipe seat that takes no typing, exits with its own code and leaves the list",
  async () => {
    const { daemon, workDir } = await bootWithWorkDir(world, { scriptFor: scriptOf([]) });
    const child = launch(daemon, { workDir, args: ["--name", "desk", "--", ...PROGRAM] });
    const running = await awaitPipeRow(daemon, "desk");
    // seatd-pipe reports the folder its program runs in as the system names it, every link followed.
    expect(running).toMatchObject({
      seat: "desk",
      hasExited: false,
      isPipe: true,
      workDir: realPathOf(workDir),
    });
    expect(running.pid).not.toBe(child.pid);
    const typed = await daemon.host.write({ seat: "desk", bytes: "typed\r" });
    expect(typed).toMatchObject({ ok: false, error: { kind: "refused", error: "BACKEND_DENIED" } });
    const sent = unwrap(
      await daemon.host.sendMessage({ seat: "desk", text: "a message", delivery: "terminal" }),
    );
    const delivery = await awaitDelivery(daemon, sent.messageId, { states: ["failed"] });
    const submitted = await daemon.host.submit({ seat: "desk", text: "a turn" });
    expect(submitted).toMatchObject({ ok: false, error: { kind: "refused", error: "BACKEND_DENIED" } });
    expect(delivery.failureReason).toBe("pipe seat: its input belongs to the program that started it");
    child.stdin.write("hello\n");
    await child.stdin.end();
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect({ code, stdout, stderr }).toEqual({ code: PROGRAM_EXIT, stdout: "got hello\n", stderr: "" });
    // Its caller holds its exit and nothing may start it again, so it leaves the list rather than stand there dead.
    await awaitValue(daemon, async () => (await rowOf(daemon, "desk")) === undefined || undefined, {
      what: "the pipe seat leaving the list",
    });
  },
  LONG_TEST_TIMEOUT_MS,
);

test(
  "a pipe seat whose launcher is killed, so no exit is ever reported, leaves the list once its program has ended",
  async () => {
    const { daemon, workDir } = await bootWithWorkDir(world, { scriptFor: scriptOf([]) });
    // The program waits on its input, which ends with the launcher that holds it.
    const child = launch(daemon, { workDir, args: ["--name", "desk", "--", "/bin/sh", "-c", "read line"] });
    await awaitPipeRow(daemon, "desk");
    child.kill("SIGKILL");
    await child.exited;
    expect(
      await awaitValue(daemon, async () => (await rowOf(daemon, "desk")) === undefined || undefined, {
        what: "the pipe seat leaving the list with no exit reported",
      }),
    ).toBe(true);
  },
  LONG_TEST_TIMEOUT_MS,
);

test(
  "a program run through seatd-pipe with no seatd to reach runs all the same, on its own pipes",
  async () => {
    const { home, workDir } = await world.newScene();
    const child = Bun.spawn([process.execPath, PIPE_ENTRY, "--", ...PROGRAM], {
      cwd: workDir,
      env: childEnvironment({ root: "/tmp/seatd-pipe-e2e-no-daemon" }, home.rootDir),
      stdin: new Blob(["hello\n"]),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect({ code, stdout }).toEqual({ code: PROGRAM_EXIT, stdout: "got hello\n" });
    expect(stderr).toContain("the program runs without a seat");
  },
  LONG_TEST_TIMEOUT_MS,
);
