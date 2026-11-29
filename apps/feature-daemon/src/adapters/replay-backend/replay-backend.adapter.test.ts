import { describe, expect, test } from "bun:test";
import type {
  ProcessExit,
  ProcessSpec,
  SeatLauncher,
  SeatProcess,
} from "#features/seats/seat-launcher.port.ts";
import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";
import { parseSeatName } from "#kernel/seat-name.ts";
import { createReplayBackend, type ReplayCast, reachedMarkersOf } from "./replay-backend.adapter.ts";
import { parseCast, parseMarkers, verifyBehavioral, verifyVerbatim } from "./replay-backend.policy.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** The pid of the first seat a backend spawns. */
const FIRST_PID = 950_000;
/** The recordings here space their events a tenth of a second apart. Playback does not use the time. */
const EVENT_SPACING_SECONDS = 0.1;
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

/** One recorded event: its type, `i` for input and `o` for output, and its data. */
type RecordedEvent = readonly [type: string, payload: string];

/** Builds a cast from its events, each stamped with its time and stringified so escapes survive. */
function castOf(events: readonly RecordedEvent[], markerLines: readonly string[] = []): ReplayCast {
  const lines = events.map(([type, payload], index) =>
    JSON.stringify([(index + 1) * EVENT_SPACING_SECONDS, type, payload]),
  );
  const text = ['{"version":2,"width":80,"height":24}', ...lines].join("\n");
  const cast = parseCast(text);
  if (!cast.ok) {
    throw new Error(`cast refused: ${cast.error}`);
  }
  const markers = parseMarkers(markerLines.join("\n"));
  if (!markers.ok) {
    throw new Error(`markers refused: ${markers.error}`);
  }
  return { cast: cast.value, markers: markers.value };
}

interface SpawnedReplay {
  readonly process: SeatProcess;
  readonly output: string[];
  readonly backend: SeatLauncher;
}

async function spawnWith(replay: ReplayCast): Promise<SpawnedReplay> {
  const backend = createReplayBackend({ castFor: () => replay, firstPid: FIRST_PID });
  const spawned = await backend.spawn(SPEC);
  if (!spawned.ok) {
    throw new Error("the replay backend never fails a spawn");
  }
  const output: string[] = [];
  spawned.value.onData((chunk) => output.push(decoder.decode(chunk)));
  return { process: spawned.value, output, backend };
}

async function exitOf(seatProcess: SeatProcess): Promise<ProcessExit> {
  return await seatProcess.exited;
}

describe("cast parsing", () => {
  test("a malformed cast is refused whole, with the reason", () => {
    expect(parseCast("").ok).toBe(false);
    expect(parseCast("{}\n[0.1]\n").ok).toBe(false);
    expect(parseCast('{}\n["x","o","hi"]\n').ok).toBe(false);
    expect(parseMarkers('{"seq":"a","outputEventCount":1}').ok).toBe(false);
  });
});

describe("replay backend, playback", () => {
  test("each write plays the next recorded output event, input events skipped", async () => {
    const { process: seat, output } = await spawnWith(
      castOf([
        ["i", "typed"],
        ["o", "one\r\n"],
        ["o", "two\r\n"],
      ]),
    );
    seat.write(encoder.encode("go\r"), "caller");
    expect(output).toEqual(["one\r\n"]);
    seat.write(encoder.encode("again\r"), "caller");
    expect(output).toEqual(["one\r\n", "two\r\n"]);
  });

  test("the seat exits with code 0 when the recording runs out, and later writes do nothing", async () => {
    const { process: seat, output } = await spawnWith(castOf([["o", "only\r\n"]]));
    seat.write(encoder.encode("a"), "caller");
    seat.write(encoder.encode("b"), "caller");
    expect(output).toEqual(["only\r\n"]);
    expect(await exitOf(seat)).toEqual({ code: 0, signal: undefined });
  });

  test("a terminal reply plays nothing, so the caller's own writes still line up with the recording", async () => {
    const { process: seat, output } = await spawnWith(
      castOf([
        ["o", WHERE_OUTPUT],
        ["o", "answered\r\n"],
      ]),
    );
    seat.write(encoder.encode("go\r"), "caller");
    seat.write(encoder.encode("\u001b[1;1R"), "terminalReply");
    expect(output).toEqual([WHERE_OUTPUT]);
    seat.write(encoder.encode("next\r"), "caller");
    expect(output).toEqual([WHERE_OUTPUT, "answered\r\n"]);
  });

  test("a recording with no output exits on the first write", async () => {
    const { process: seat } = await spawnWith(castOf([["i", "typed"]]));
    seat.write(encoder.encode("a"), "caller");
    expect(await exitOf(seat)).toEqual({ code: 0, signal: undefined });
  });
});

describe("replay backend, markers", () => {
  test("a full playback is verbatim against its own cast, and markers are reached in order", async () => {
    const replay = castOf(
      [
        ["o", "started\r\n"],
        ["o", "working\r\n"],
        ["o", "done\r\n"],
      ],
      [
        '{"seq":0,"marker":"boot","outputEventCount":1,"screenModelHash":"h1"}',
        '{"seq":1,"marker":"finished","outputEventCount":3}',
      ],
    );
    const { process: seat, output } = await spawnWith(replay);
    seat.write(encoder.encode("a"), "caller");
    expect(reachedMarkersOf(seat)).toEqual(["boot"]);
    seat.write(encoder.encode("b"), "caller");
    seat.write(encoder.encode("c"), "caller");
    expect(verifyVerbatim(output.join(""), replay.cast)).toBe(true);
    expect(verifyBehavioral(reachedMarkersOf(seat), replay.markers)).toBe(true);
    expect(verifyVerbatim(`${output.join("")}extra`, replay.cast)).toBe(false);
    expect(verifyBehavioral(["finished", "boot"], replay.markers)).toBe(false);
  });

  test("a marker kind the recording repeats is reached each time, so an exact replay is behaviorally faithful", async () => {
    const replay = castOf(
      [
        ["o", "prompt\r\n"],
        ["o", "tool\r\n"],
        ["o", "prompt\r\n"],
      ],
      [
        '{"seq":0,"marker":"prompt","outputEventCount":1}',
        '{"seq":1,"marker":"tool","outputEventCount":2}',
        '{"seq":2,"marker":"prompt","outputEventCount":3}',
      ],
    );
    const { process: seat } = await spawnWith(replay);
    for (const key of ["a", "b", "c"]) {
      seat.write(encoder.encode(key), "caller");
    }
    expect(reachedMarkersOf(seat)).toEqual(["prompt", "tool", "prompt"]);
    expect(verifyBehavioral(reachedMarkersOf(seat), replay.markers)).toBe(true);
    expect(verifyBehavioral(["prompt", "tool"], replay.markers)).toBe(false);
  });
});

describe("replay backend, signals and spawning", () => {
  test("SIGKILL ends the seat", async () => {
    const killed = await spawnWith(castOf([["o", "x"]]));
    killed.process.signal("SIGKILL");
    expect(await exitOf(killed.process)).toEqual({ code: undefined, signal: "SIGKILL" });
  });

  test("any other signal and a resize leave the seat playing, as the legacy's signal verb does", async () => {
    const { process: seat, output } = await spawnWith(castOf([["o", "x"]]));
    seat.resize({ cols: 100, rows: 40 });
    for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
      seat.signal(signal);
    }
    seat.write(encoder.encode("a"), "caller");
    expect(output).toEqual(["x"]);
    expect(await exitOf(seat)).toEqual({ code: 0, signal: undefined });
  });

  test("pids count up from the first pid, and the cast is chosen per spawn", async () => {
    const chosen: string[] = [];
    const backend = createReplayBackend({
      castFor: (spec: ProcessSpec): ReplayCast => {
        chosen.push(spec.executable);
        return castOf([]);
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
