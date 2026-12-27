import { afterEach, describe, expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import { readSpawnResult } from "@seatd/protocol/verb-results-spawn";
import { readSeatInfoResult, type SeatInfoResult } from "@seatd/protocol/verb-seat-info";
import { awaitValue } from "./_awaits.ts";
import { createCleanups } from "./_cleanups.ts";
import { type BootedDaemon, unwrap } from "./_harness.ts";
import { hashShowing, memoryHolder, memoryHolderRig, SEAT, terminalOf } from "./_memory-holder-rig.ts";

/*
 * What a seat was launched with outlives the daemon that launched it (20-terminal-holder.md section 6.2). A
 * caller that asked for a retained exit, a bounded diagnostic file and an initial grid gets the same seat from
 * the next daemon: its exit stays readable, its file keeps receiving output inside the same budget, and a
 * respawn that changes nothing starts the same program at the same grid.
 */

const encoder = new TextEncoder();
const GRID = { cols: 200, rows: 50 };
const BEFORE = "before restart\r\n";
const AFTER = "after restart\r\n";
/** Room for both lines but not for the third, so the budget is shown to carry across the restart. */
const LOG_BUDGET: number = BEFORE.length + AFTER.length;
const EXIT_CODE = 23;

// Each test boots two daemons over one holder, which took over Bun's default 5 s at a load near 170.
const TEST_TIMEOUT_MS = 30_000;

setDefaultTimeout(TEST_TIMEOUT_MS);

const cleanups = createCleanups();
const { freshHome, bootOver } = memoryHolderRig(cleanups);

afterEach(cleanups.runAll);

async function seatInfo(daemon: BootedDaemon): Promise<SeatInfoResult> {
  return unwrap(await daemon.host.call("seatInfo", { args: { seat: SEAT }, read: readSeatInfoResult }));
}

async function launchedThenRestarted(): Promise<{
  readonly second: BootedDaemon;
  readonly holder: ReturnType<typeof memoryHolder>;
  readonly pid: number;
  readonly log: string;
  /** What the first daemon said the seat runs, before it stopped. */
  readonly launch: SeatInfoResult["launch"];
}> {
  const home = await freshHome();
  const holder = memoryHolder();
  const first = await bootOver(home, holder);
  // Beside the root, never in it: the daemon writes no seat output into its own folder.
  const log = `${home.dir}/reader.log`;
  const spawned = unwrap(
    await first.host.call("spawn", {
      args: {
        seat: SEAT,
        provider: "claude",
        extraArgs: ["--print", "question"],
        remainOnExit: true,
        outputLog: log,
        outputLogMaxBytes: LOG_BUDGET,
        ...GRID,
      },
      read: readSpawnResult,
    }),
  );
  terminalOf(holder, spawned.pid).emit(encoder.encode(BEFORE));
  await hashShowing(first, "before restart");
  const { launch } = await seatInfo(first);
  const stopped = await first.stop();
  if (stopped !== 0) {
    throw new Error(`the first daemon stopped with ${stopped}`);
  }
  const second = await bootOver(home, holder);
  return { second, holder, pid: spawned.pid, log, launch };
}

describe("launch options across a daemon restart", () => {
  test("the adopted launch keeps its identity and log budget through the retained exit", async () => {
    const { second, holder, pid, log, launch } = await launchedThenRestarted();
    const adopted = await seatInfo(second);
    expect(adopted).toMatchObject({ state: "live", isRetainedOnExit: true, outputLog: log });
    expect(launch).toMatchObject({ isArgvCut: false, requester: "host" });
    // The argv as executed: the caller's arguments, then the profile's naming of the session after the seat.
    expect(launch?.argv?.slice(1)).toEqual(["--print", "question", "--name", SEAT]);
    // The start comes from the holder, which keeps the terminal across the restart; this rig's daemons run on a
    // clock of their own, so the first daemon's start and the holder's are not compared.
    const taken = adopted.launch;
    expect(taken?.startedAt).toBe(terminalOf(holder, pid).spawnedAt);
    expect({ ...taken, startedAt: undefined }).toEqual({ ...launch, startedAt: undefined });

    const terminal = terminalOf(holder, pid);
    terminal.emit(encoder.encode(AFTER));
    await hashShowing(second, "after restart");
    terminal.emit(encoder.encode("past the budget\r\n"));
    await hashShowing(second, "past the budget");
    expect(await Bun.file(log).text()).toBe(BEFORE + AFTER);

    terminal.end({ code: EXIT_CODE, signal: undefined });
    const exited = await awaitValue(
      second,
      async () => {
        const facts = await seatInfo(second);
        if (facts.state === "exited") {
          return facts;
        }
      },
      { what: "the retained exit" },
    );
    expect(exited).toMatchObject({ exitCode: EXIT_CODE, isRetainedOnExit: true });
  });

  test("a respawn that changes nothing starts the same program at the same grid", async () => {
    const { second, holder, pid } = await launchedThenRestarted();
    const before = terminalOf(holder, pid).spawn;
    const respawned = unwrap(
      await second.host.call("respawn", { args: { seat: SEAT }, read: readSpawnResult }),
    );
    expect(respawned.pid).not.toBe(pid);
    const after = terminalOf(holder, respawned.pid).spawn;
    expect(after.argv).toEqual(before.argv);
    expect(after.size).toEqual(GRID);
    expect(await seatInfo(second)).toMatchObject({ state: "live", isRetainedOnExit: true });
  });
});
