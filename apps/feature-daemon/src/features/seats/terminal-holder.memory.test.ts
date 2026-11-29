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
  test("a second controller supersedes the first, which hears nothing more", async () => {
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

describe("memory terminal holder: a lost connection and a stop", () => {
  test("a lost connection keeps every terminal, and a new life of the holder has none and a new instance", async () => {
    const memory = holder();
    const heard = listener();
    const first = await connected(memory, heard);
    await started(first);
    memory.dropConnection();
    expect(heard.ends).toEqual([{ kind: "lost", reason: "the connection to the terminal holder broke" }]);
    expect((await connected(memory, listener())).held).toHaveLength(1);

    memory.crash();
    expect((await memory.connect(listener().events)).ok).toBe(false);
    memory.start();
    const fresh = await connected(memory, listener());

    expect(fresh.held).toEqual([]);
    expect(fresh.identity.instance).not.toBe(first.identity.instance);
  });

  test("a stopping holder says so, then reports each process hung up", async () => {
    const memory = holder();
    const heard = listener();
    await started(await connected(memory, heard));

    memory.stop();

    expect(heard.stops).toEqual([STOP_DEADLINE_MS]);
    expect(heard.exits).toEqual([{ code: undefined, signal: "SIGHUP" }]);
    expect(heard.ends).toEqual([{ kind: "lost", reason: "the terminal holder stopped" }]);
  });
});

describe("memory terminal holder: the replay", () => {
  test("a checkpoint stands for what came before its offset, and the resizes after it follow it", async () => {
    const memory = holder();
    const connection = await connected(memory, listener());
    const id = await started(connection);
    const [terminal] = memory.terminals;
    terminal?.emit(encoder.encode("ab"));
    connection.resize(id, { cols: 100, rows: 30 });
    connection.checkpoint(id, { offset: 2, size: { cols: 100, rows: 30 }, screen: encoder.encode("[ab]") });
    terminal?.emit(encoder.encode("cd"));
    connection.resize(id, { cols: 90, rows: 30 });

    const [held] = (await connected(memory, listener())).held;

    expect(held?.replay.size).toEqual({ cols: 100, rows: 30 });
    expect(text(held?.replay.steps ?? [])).toEqual(["[ab]", "cd", "resize 90x30"]);
    expect(held?.replay.isTruncated).toBe(false);
  });

  test("past the cap the oldest bytes and the checkpoint go, and the replay is marked truncated", async () => {
    const memory = holder();
    const connection = await connected(memory, listener());
    const id = await started(connection);
    const [terminal] = memory.terminals;
    terminal?.emit(encoder.encode("abc"));
    connection.checkpoint(id, { offset: 3, size: SPAWN_SIZE, screen: encoder.encode("[abc]") });
    terminal?.emit(encoder.encode("defgh"));
    terminal?.emit(encoder.encode("ijkl"));

    const [held] = (await connected(memory, listener())).held;

    expect(text(held?.replay.steps ?? [])).toEqual(["efgh", "ijkl"]);
    expect(held?.replay.isTruncated).toBe(true);
    expect(held?.offset).toBe(encoder.encode("abcdefghijkl").byteLength);
  });
});
