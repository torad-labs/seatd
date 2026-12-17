import { describe, expect, test } from "bun:test";
import { encodeCheckpoint } from "@seatd/holder-protocol/holder-encoders";
import { EXACT_STOP_CAPABILITY, OUTPUT_GAP_CAPABILITY } from "@seatd/holder-protocol/holder-protocol";
import { CHECKPOINT_GRID, createFakeSocket, liveSession, SPAWN_REQUEST } from "./_holder-session-world.ts";
import { connectionOf } from "./holder-connection.ts";
import { flush, send } from "./holder-session-state.ts";

const encoder = new TextEncoder();
const DETACH_DRAIN_MS = 500;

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
        build: undefined,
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
        capabilities: [OUTPUT_GAP_CAPABILITY],
        replayBytes: 1024,
        build: undefined,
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
  test("nothing is sent after the detach frame: later writes are refused and a later spawn fails at once", async () => {
    const fake = createFakeSocket();
    fake.writeBehavior = "backpressured";
    const { session } = liveSession(fake);
    const connection = connectionOf(session, {
      welcome: {
        protocol: 1,
        holder: { pid: 100, instance: "i1", startedAt: 1 },
        capabilities: [OUTPUT_GAP_CAPABILITY],
        replayBytes: 1024,
        build: undefined,
      },
      held: [],
    });

    const draining = connection.detachAndDrain?.(DETACH_DRAIN_MS);
    expect(session.unsent).toHaveLength(1);
    expect(connection.write(1, encoder.encode("late"))).toEqual({ ok: false, error: "holderDetached" });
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
