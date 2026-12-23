import { describe, expect, test } from "bun:test";
import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";
import type { SeatExit } from "./seat.types.ts";
import { createTerminalHolderMemory, type TerminalHolderMemory } from "./terminal-holder.memory.ts";
import type {
  HolderConnection,
  HolderDisconnect,
  HolderEvents,
  ReplayStep,
  TerminalSpawn,
} from "./terminal-holder.port.ts";

/*
 * The memory holder keeps the holder's rules (20-terminal-holder.md sections 2 to 5), since the
 * adoption, handover and reconnect tests run over it.
 */

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const SPAWN_SIZE = { cols: 80, rows: 24 };
const CAP_BYTES = 8;
/** The time the holder reads, which no test here moves. */
const NOW_MS = 42;
/** How long a stopping holder gives its controller before it closes every terminal. */
const STOP_DEADLINE_MS = 10_000;

/** What a controller heard, beside the events it hears it through. */
interface Heard {
  readonly events: HolderEvents;
  readonly chunks: string[];
  readonly exits: SeatExit[];
  readonly stops: number[];
  readonly ends: HolderDisconnect[];
}

function listener(): Heard {
  const heard: Heard = {
    chunks: [],
    exits: [],
    stops: [],
    ends: [],
    events: {
      output: (_id: number, chunk: Uint8Array): void => {
        heard.chunks.push(decoder.decode(chunk));
      },
      exited: (_id: number, exit: SeatExit): void => {
        heard.exits.push(exit);
      },
      stopping: (deadlineMs: number): void => {
        heard.stops.push(deadlineMs);
      },
      disconnected: (cause: HolderDisconnect): void => {
        heard.ends.push(cause);
      },
    },
  };
  return heard;
}

function holder(): TerminalHolderMemory {
  return createTerminalHolderMemory({
    firstPid: 7000,
    holderPid: 500,
    replayBytes: CAP_BYTES,
    now: () => NOW_MS,
  });
}

function absolute(raw: string): AbsolutePath {
  const parsed = parseAbsolutePath(raw);
  if (!parsed.ok) {
    throw new Error(`test path ${raw} is not absolute`);
  }
  return parsed.value;
}

const SPAWN: TerminalSpawn = {
  argv: ["/usr/bin/claude"],
  cwd: absolute("/srv/seatd"),
  env: Object.fromEntries([["TERM", "xterm-256color"]]),
  size: SPAWN_SIZE,
  terminalName: "xterm-256color",
  tag: { seat: "eli-1" },
};

async function connected(memory: TerminalHolderMemory, heard: Heard): Promise<HolderConnection> {
  const connection = await memory.connect(heard.events);
  if (!connection.ok) {
    throw new Error(`the memory holder refused: ${connection.error.reason}`);
  }
  return connection.value;
}

async function started(connection: HolderConnection): Promise<number> {
  const spawned = await connection.spawn(SPAWN);
  if (!spawned.ok) {
    throw new Error(`the memory holder refused a spawn: ${spawned.error.reason}`);
  }
  return spawned.value.id;
}

function text(steps: readonly ReplayStep[]): readonly string[] {
  return steps.map((step) => {
    if (step.kind === "output") {
      return decoder.decode(step.bytes);
    }
    return `resize ${step.size.cols}x${step.size.rows}`;
  });
}

describe("memory terminal holder: its controller", () => {
  test("only the new controller gets live bytes and terminal exits when the holder stops", async () => {
    const memory = holder();
    const first = listener();
    const firstConnection = await connected(memory, first);
    await started(firstConnection);
    const second = listener();
    await connected(memory, second);

    memory.terminals[0]?.emit(encoder.encode("hi"));

    expect(first.ends).toEqual([{ kind: "superseded" }]);
    expect(first.chunks).toEqual([]);
    expect(second.chunks).toEqual(["hi"]);
    memory.stop();
    expect(second.stops).toEqual([STOP_DEADLINE_MS]);
    expect(second.exits).toEqual([{ code: undefined, signal: "SIGHUP" }]);
    expect(second.ends).toEqual([{ kind: "lost", reason: "the terminal holder stopped" }]);
    expect(first.stops).toEqual([]);
    expect(first.exits).toEqual([]);
    expect(first.ends).toEqual([{ kind: "superseded" }]);
  });

  test("a detached controller's terminals are held, with what they wrote meanwhile, for the next", async () => {
    const memory = holder();
    const first = await connected(memory, listener());
    const id = await started(first);
    memory.terminals[0]?.emit(encoder.encode("one"));
    first.detach();
    memory.terminals[0]?.emit(encoder.encode("two"));
    memory.terminals[0]?.end({ code: 0, signal: undefined });

    const next = await connected(memory, listener());

    expect(next.identity.instance).toBe(first.identity.instance);
    expect(next.held.map((held) => held.id)).toEqual([id]);
    expect(next.held[0]?.offset).toBe(encoder.encode("onetwo").byteLength);
    expect(next.held[0]?.exit).toEqual({ code: 0, signal: undefined });
    expect(text(next.held[0]?.replay.steps ?? [])).toEqual(["one", "two"]);
  });
});

describe("memory terminal holder: the replay", () => {
  test("replay caps apply per terminal: only the overflowing stream loses its checkpoint and oldest bytes", async () => {
    const memory = holder();
    const connection = await connected(memory, listener());
    const id = await started(connection);
    const busyId = await started(connection);
    const [terminal, busy] = memory.terminals;
    terminal?.emit(encoder.encode("ab"));
    busy?.emit(encoder.encode("abc"));
    connection.resize(id, { cols: 100, rows: 30 });
    connection.checkpoint(id, { offset: 2, size: { cols: 100, rows: 30 }, screen: encoder.encode("[ab]") });
    connection.checkpoint(busyId, { offset: 3, size: SPAWN_SIZE, screen: encoder.encode("[abc]") });
    terminal?.emit(encoder.encode("cd"));
    busy?.emit(encoder.encode("defgh"));
    connection.resize(id, { cols: 90, rows: 30 });

    busy?.emit(encoder.encode("ijkl"));
    const [held, truncated] = (await connected(memory, listener())).held;
    expect(held?.id).toBe(id);
    expect(truncated?.id).toBe(busyId);

    expect(held?.replay.size).toEqual({ cols: 100, rows: 30 });
    expect(text(held?.replay.steps ?? [])).toEqual(["[ab]", "cd", "resize 90x30"]);
    expect(held?.replay.isTruncated).toBe(false);
    expect(text(truncated?.replay.steps ?? [])).toEqual(["efgh", "ijkl"]);
    expect(truncated?.replay.isTruncated).toBe(true);
    expect(truncated?.offset).toBe(encoder.encode("abcdefghijkl").byteLength);
  });
});
