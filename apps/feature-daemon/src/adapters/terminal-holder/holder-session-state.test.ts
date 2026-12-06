import { describe, expect, test } from "bun:test";
import { encodeCheckpoint } from "@seatd/holder-protocol/holder-encoders";
import { createHolderFrameDecoder } from "@seatd/holder-protocol/holder-frames";
import { EXACT_STOP_CAPABILITY } from "@seatd/holder-protocol/holder-protocol";
import type {
  HolderConnection,
  HolderDisconnect,
  HolderRefusal,
  TerminalSpawn,
} from "#features/seats/terminal-holder.port.ts";
import { parseAbsolutePath } from "#kernel/absolute-path.ts";
import { createMemoryLogger } from "#kernel/logger.memory.ts";
import { createManualClock } from "#kernel/manual-clock.memory.ts";
import type { Result } from "#kernel/result.ts";
import { connectionOf } from "./holder-connection.ts";
import { createSession, flush, type Session, type SessionSocket, send } from "./holder-session-state.ts";

const encoder = new TextEncoder();
const DETACH_DRAIN_MS = 500;
const CHECKPOINT_GRID = { cols: 80, rows: 24 };
const ROOT = parseAbsolutePath("/");
if (!ROOT.ok) {
  throw new Error("/ is not an absolute path");
}
const SPAWN_REQUEST: TerminalSpawn = {
  argv: ["/usr/bin/true"],
  cwd: ROOT.value,
  env: {},
  size: CHECKPOINT_GRID,
  terminalName: "xterm-256color",
  tag: { seat: "eli-1" },
};

interface FakeSocket {
  readonly socket: SessionSocket;
  readonly written: Uint8Array[];
  endCount: number;
  flushCount: number;
  writeBehavior: "full" | "prefix" | "backpressured" | "minus-one" | "throw";
}

function createFakeSocket(): FakeSocket {
  const written: Uint8Array[] = [];
  const fake: FakeSocket = {
    written,
    endCount: 0,
    flushCount: 0,
    writeBehavior: "full",
    socket: {
      write: (bytes: Uint8Array): number => {
        if (fake.writeBehavior === "minus-one") {
          return -1;
        }
        if (fake.writeBehavior === "throw") {
          throw new Error("EPIPE");
        }
        if (fake.writeBehavior === "backpressured") {
          return 0;
        }
        if (fake.writeBehavior === "prefix") {
          written.push(bytes.slice(0, 1));
          return 1;
        }
        written.push(Uint8Array.from(bytes));
        return bytes.byteLength;
      },
      flush: (): void => {
        fake.flushCount += 1;
      },
      end: (): void => {
        fake.endCount += 1;
      },
    },
  };
  return fake;
}

function liveSession(fake: FakeSocket): {
  readonly session: Session;
  readonly disconnected: HolderDisconnect[];
} {
  const disconnected: HolderDisconnect[] = [];
  const answer = Promise.withResolvers<Result<HolderConnection, HolderRefusal>>();
  const session = createSession({
    logger: createMemoryLogger(),
    clock: createManualClock(),
    events: {
      output: (): void => undefined,
      exited: (): void => undefined,
      stopping: (): void => undefined,
      disconnected: (cause: HolderDisconnect): void => {
        disconnected.push(cause);
      },
    },
    socket: fake.socket,
    decoder: createHolderFrameDecoder(),
    answer,
  });
  session.phase = { kind: "live" };
  return { session, disconnected };
}

describe("holder session socket write failure", () => {
  test("socket.write() returning -1 ends the session as a connection failure instead of looping", () => {
    const fake = createFakeSocket();
    fake.writeBehavior = "minus-one";
    const { session, disconnected } = liveSession(fake);

    send(session, encodeCheckpoint({ id: 1, offset: 0, ...CHECKPOINT_GRID, screen: encoder.encode("A") }));

    expect(session.phase.kind).toBe("ended");
    expect(fake.endCount).toBe(1);
    expect(disconnected).toEqual([
      { kind: "lost", reason: "writing to the terminal holder failed: socket write returned -1" },
    ]);
  });

  test("a broken socket after one byte of an exact Stop does not confirm delivery", async () => {
    const fake = createFakeSocket();
    fake.writeBehavior = "prefix";
    const { session, disconnected } = liveSession(fake);
    const connection = connectionOf(session, {
      welcome: {
        protocol: 1,
        holder: { pid: 100, instance: "i1", startedAt: 1 },
        capabilities: [EXACT_STOP_CAPABILITY],
        replayBytes: 1024,
      },
      held: [],
    });
    const stopping = connection.stopExact?.(1);
    expect(fake.written.map((part) => part.byteLength)).toEqual([1]);
    fake.writeBehavior = "throw";
    flush(session);
    expect(await stopping).toBe(false);
    expect(disconnected).toMatchObject([{ kind: "lost" }]);
  });

  test("synchronous socket.write() throws end the session cleanly", () => {
    const fake = createFakeSocket();
    fake.writeBehavior = "throw";
    const { session, disconnected } = liveSession(fake);

    send(session, encodeCheckpoint({ id: 1, offset: 0, ...CHECKPOINT_GRID, screen: encoder.encode("A") }));

    expect(session.phase.kind).toBe("ended");
    expect(fake.endCount).toBe(1);
    expect(disconnected).toEqual([
      { kind: "lost", reason: "writing to the terminal holder failed: Error: EPIPE" },
    ]);
  });
});

describe("holder session detach drain", () => {
  test("detachAndDrain waits until queued checkpoint and detach frames drain before ending the socket", async () => {
    const fake = createFakeSocket();
    fake.writeBehavior = "backpressured";
    const { session, disconnected } = liveSession(fake);
    const connection = connectionOf(session, {
      welcome: {
        protocol: 1,
        holder: { pid: 100, instance: "i1", startedAt: 1 },
        capabilities: [],
        replayBytes: 1024,
      },
      held: [],
    });

    connection.checkpoint(1, { offset: 0, size: CHECKPOINT_GRID, screen: encoder.encode("ABC") });
    const draining = connection.detachAndDrain?.(DETACH_DRAIN_MS);

    expect(session.unsent.length).toBe(2);
    expect(fake.endCount).toBe(0);

    fake.writeBehavior = "full";
    flush(session);
    await draining;
    expect(session.unsent).toHaveLength(0);
    expect(fake.written).toHaveLength(2);
    expect(fake.endCount).toBe(1);
    expect(fake.flushCount).toBe(1);
    expect(disconnected).toEqual([]);
  });
});

describe("holder session after its detach frame", () => {
  test("nothing is sent after the detach frame: later writes are dropped and a later spawn fails at once", async () => {
    const fake = createFakeSocket();
    fake.writeBehavior = "backpressured";
    const { session } = liveSession(fake);
    const connection = connectionOf(session, {
      welcome: {
        protocol: 1,
        holder: { pid: 100, instance: "i1", startedAt: 1 },
        capabilities: [],
        replayBytes: 1024,
      },
      held: [],
    });

    const draining = connection.detachAndDrain?.(DETACH_DRAIN_MS);
    expect(session.unsent).toHaveLength(1);
    connection.write(1, encoder.encode("late"));
    connection.checkpoint(1, { offset: 0, size: CHECKPOINT_GRID, screen: encoder.encode("ABC") });
    expect(session.unsent).toHaveLength(1);
    expect(await connection.spawn(SPAWN_REQUEST)).toMatchObject({ ok: false });

    fake.writeBehavior = "full";
    flush(session);
    await draining;
    expect(fake.written).toHaveLength(1);
    expect(fake.endCount).toBe(1);
  });
});
