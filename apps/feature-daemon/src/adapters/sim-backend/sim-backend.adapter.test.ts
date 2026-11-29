import { describe, expect, test } from "bun:test";
import type {
  ProcessExit,
  ProcessSpec,
  SeatLauncher,
  SeatProcess,
} from "#features/seats/seat-launcher.port.ts";
import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";
import { parseSeatName } from "#kernel/seat-name.ts";
import { createSimBackend, type SimScript, type SimTurn } from "./sim-backend.adapter.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** The pid of the first seat a backend spawns. */
const FIRST_PID = 900_000;
/** The cursor-position query a program prints to ask where the cursor is. */
const CURSOR_POSITION_QUERY = "\u001b[6n";
const WHERE_OUTPUT = `where?${CURSOR_POSITION_QUERY}`;

function absolute(raw: string): AbsolutePath {
  const parsed = parseAbsolutePath(raw);
  if (!parsed.ok) {
    throw new Error(`test path is not absolute: ${raw}`);
  }
  return parsed.value;
}

function turn(output: string, extra: Partial<SimTurn> = {}): SimTurn {
  return {
    output: encoder.encode(output),
    exitCode: undefined,
    ...extra,
  };
}

/** The seat a test process runs for; only the terminal holder reads it. */
function testOwner(): ProcessSpec["owner"] {
  const seat = parseSeatName("launcher-test");
  if (!seat.ok) {
    throw new Error("the test seat name is not a seat name");
  }
  return { seat: seat.value, token: "test-token", isShell: false };
}

const SPEC: ProcessSpec = {
  executable: absolute("/usr/bin/claude"),
  args: [],
  cwd: absolute("/tmp"),
  env: {},
  size: { cols: 80, rows: 24 },
  scope: undefined,
  owner: testOwner(),
};

interface SpawnedSim {
  readonly process: SeatProcess;
  readonly output: string[];
  readonly backend: SeatLauncher;
}

async function spawnWith(turns: readonly SimTurn[]): Promise<SpawnedSim> {
  const script: SimScript = { turns };
  const backend = createSimBackend({ scriptFor: () => script, firstPid: FIRST_PID });
  const spawned = await backend.spawn(SPEC);
  if (!spawned.ok) {
    throw new Error("the sim backend never fails a spawn");
  }
  const output: string[] = [];
  spawned.value.onData((chunk) => output.push(decoder.decode(chunk)));
  return { process: spawned.value, output, backend };
}

async function exitOf(seatProcess: SeatProcess): Promise<ProcessExit> {
  return await seatProcess.exited;
}

describe("sim backend", () => {
  test("each write plays the next turn's output", async () => {
    const { process: seat, output } = await spawnWith([turn("one"), turn("two")]);
    seat.write(encoder.encode("go\r"), "caller");
    expect(output).toEqual(["one"]);
    seat.write(encoder.encode("again\r"), "caller");
    expect(output).toEqual(["one", "two"]);
  });

  test("writes after the last turn do nothing", async () => {
    const { process: seat, output } = await spawnWith([turn("only")]);
    seat.write(encoder.encode("a"), "caller");
    seat.write(encoder.encode("b"), "caller");
    expect(output).toEqual(["only"]);
  });

  test("a terminal reply plays no turn, so the caller's writes still line up with the turns", async () => {
    const { process: seat, output } = await spawnWith([turn(WHERE_OUTPUT), turn("done!")]);
    seat.write(encoder.encode("go\r"), "caller");
    seat.write(encoder.encode("\u001b[1;1R"), "terminalReply");
    expect(output).toEqual([WHERE_OUTPUT]);
    seat.write(encoder.encode("next\r"), "caller");
    expect(output).toEqual([WHERE_OUTPUT, "done!"]);
  });

  test("a turn with an exit code ends the seat after its output", async () => {
    const { process: seat, output } = await spawnWith([turn("bye", { exitCode: 3 }), turn("never")]);
    seat.write(encoder.encode("a"), "caller");
    seat.write(encoder.encode("b"), "caller");
    expect(output).toEqual(["bye"]);
    expect(await exitOf(seat)).toEqual({ code: 3, signal: undefined });
  });

  test("SIGKILL ends the seat, and any other signal leaves it playing, as the legacy's signal verb does", async () => {
    const { process: seat, output } = await spawnWith([turn("still here")]);
    for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
      seat.signal(signal);
    }
    seat.write(encoder.encode("a"), "caller");
    expect(output).toEqual(["still here"]);
    seat.signal("SIGKILL");
    expect(await exitOf(seat)).toEqual({ code: undefined, signal: "SIGKILL" });
  });

  test("pids count up from the first pid, and the script is chosen per spawn", async () => {
    const chosen: string[] = [];
    const backend = createSimBackend({
      scriptFor: (spec: ProcessSpec): SimScript => {
        chosen.push(spec.executable);
        return { turns: [] };
      },
      firstPid: FIRST_PID,
    });
    const pids = (await Promise.all([backend.spawn(SPEC), backend.spawn(SPEC)])).map(
      (spawned) => spawned.ok && spawned.value.pid,
    );
    expect(pids).toEqual([FIRST_PID, FIRST_PID + 1]);
    expect(chosen).toEqual(["/usr/bin/claude", "/usr/bin/claude"]);
  });
});
