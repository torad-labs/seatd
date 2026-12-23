import { describe, expect, test } from "bun:test";
import type { ProcessSpec, SeatLauncher, SeatProcess } from "#features/seats/seat-launcher.port.ts";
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
}

async function spawnWith(turns: readonly SimTurn[]): Promise<SpawnedSim> {
  const script: SimScript = { turns };
  const backend = createSimBackend({ scriptFor: () => script, firstPid: FIRST_PID });
  return await spawnSeat(backend, SPEC);
}

async function spawnSeat(backend: SeatLauncher, spec: ProcessSpec): Promise<SpawnedSim> {
  const spawned = await backend.spawn(spec);
  if (!spawned.ok) {
    throw new Error("the sim backend never fails a spawn");
  }
  const output: string[] = [];
  spawned.value.onData((chunk) => output.push(decoder.decode(chunk)));
  return { process: spawned.value, output };
}

describe("sim backend", () => {
  test("only caller writes consume turns and nothing plays once the script is exhausted", async () => {
    const { process: seat, output } = await spawnWith([turn(WHERE_OUTPUT), turn("done!")]);
    seat.write(encoder.encode("go\r"), "caller");
    seat.write(encoder.encode("\u001b[1;1R"), "terminalReply");
    expect(output).toEqual([WHERE_OUTPUT]);
    seat.write(encoder.encode("next\r"), "caller");
    expect(output).toEqual([WHERE_OUTPUT, "done!"]);
    seat.write(encoder.encode("again\r"), "caller");
    expect(output).toEqual([WHERE_OUTPUT, "done!"]);
  });

  test("a turn with an exit code ends the seat after its output", async () => {
    const { process: seat, output } = await spawnWith([turn("bye", { exitCode: 3 }), turn("never")]);
    seat.write(encoder.encode("a"), "caller");
    seat.write(encoder.encode("b"), "caller");
    expect(output).toEqual(["bye"]);
    expect(await seat.exited).toEqual({ code: 3, signal: undefined });
  });

  test("SIGKILL ends the seat, and any other signal leaves it playing, as the legacy's signal verb does", async () => {
    const { process: seat, output } = await spawnWith([turn("still here")]);
    for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
      seat.signal(signal);
    }
    seat.write(encoder.encode("a"), "caller");
    expect(output).toEqual(["still here"]);
    seat.signal("SIGKILL");
    expect(await seat.exited).toEqual({ code: undefined, signal: "SIGKILL" });
  });

  test("pids count up from the first pid, and the script is chosen per spawn", async () => {
    const backend = createSimBackend({
      scriptFor: (spec: ProcessSpec) => ({ turns: [turn(spec.executable)] }),
      firstPid: FIRST_PID,
    });
    const [first, second] = await Promise.all([
      spawnSeat(backend, SPEC),
      spawnSeat(backend, { ...SPEC, executable: absolute("/usr/bin/other") }),
    ]);
    first.process.write(encoder.encode("go"), "caller");
    second.process.write(encoder.encode("go"), "caller");
    expect([first.process.pid, second.process.pid]).toEqual([FIRST_PID, FIRST_PID + 1]);
    expect(first.output).toEqual(["/usr/bin/claude"]);
    expect(second.output).toEqual(["/usr/bin/other"]);
  });
});
