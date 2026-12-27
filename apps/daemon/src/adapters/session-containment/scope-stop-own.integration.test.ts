import { expect, setDefaultTimeout, test } from "bun:test";
import { parseSeatName } from "#kernel/seat-name.ts";
import { endAll, hostFacts, programArgv, type Started, sessionScopesOf, startIn } from "./_session-worlds.ts";

/*
 * A daemon started by hand inside a seat and then asked to stop that seat ends the seat's processes, and neither
 * itself, nor its terminal holder, nor what either runs, over real processes on this host. The daemon is a program of
 * its own (_stop-own-program.ts), started with the variables the seat's own processes carry.
 */

const STOP_OWN_TEST_MS = 60_000;
/** Longer than a stop takes that waits out its hangup and its rounds; a daemon still there then has frozen itself. */
const STOP_WAIT_MS = 20_000;

setDefaultTimeout(STOP_OWN_TEST_MS);

const DAEMON_PROGRAM = Bun.fileURLToPath(new URL("./_stop-own-program.ts", import.meta.url));

/** What the daemon's program wrote: the pids it started, then what its stop answered. */
interface Written {
  readonly holder: number;
  readonly held: number;
  readonly command: number;
  readonly outcome?: string;
}

/** Runs the daemon's program in the seat `launch` started, until it exits or `STOP_WAIT_MS` passes. */
async function stopFromInside(
  started: Started,
  launch: { readonly scope: string; readonly env: Readonly<Record<string, string>> },
): Promise<{ readonly exitCode: number | null; readonly written: Written }> {
  const daemon = Bun.spawn([process.execPath, DAEMON_PROGRAM, launch.scope], {
    env: { ...Bun.env, ...launch.env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "inherit",
  });
  started.subprocesses.push(daemon);
  const ended = await Promise.race([daemon.exited, Bun.sleep(STOP_WAIT_MS)]);
  if (ended === undefined) {
    daemon.kill("SIGKILL");
  }
  const text = await new Response(daemon.stdout).text();
  const lines: Partial<Written>[] = text
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line));
  const written = Object.assign({ holder: 0, held: 0, command: 0 }, ...lines);
  started.pids.push(written.holder, written.held, written.command);
  return { exitCode: ended ?? null, written };
}

function isRunning(pid: number): boolean {
  return hostFacts.fact(pid).kind === "known";
}

test("a daemon that stops the seat it was started in ends the seat and nothing of its own", async () => {
  const started: Started = { subprocesses: [], pids: [], scopes: new Set() };
  try {
    const seat = parseSeatName("stop-own");
    if (!seat.ok) {
      throw new Error("bad seat name stop-own");
    }
    const launch = sessionScopesOf(`/tmp/seatd-stop-own-${crypto.randomUUID()}`).prepare(seat.value, {});
    if (launch === undefined) {
      throw new Error("no launch for stop-own");
    }
    const { leader, child } = await startIn(started, { launch, argv: programArgv({ kind: "ignoresStop" }) });
    const strays = await startIn(started, { launch, argv: programArgv({ kind: "strays" }) });
    const { exitCode, written } = await stopFromInside(started, launch);
    expect({ exitCode, outcome: written.outcome }).toEqual({ exitCode: 0, outcome: "stopped" });
    const own = [written.holder, written.held, written.command];
    expect(own.map(isRunning)).toEqual([true, true, true]);
    const seats = [leader, child, strays.leader, strays.child, ...(strays.strays ?? [])];
    expect(seats.filter(isRunning)).toEqual([]);
  } finally {
    await endAll(started);
  }
});
