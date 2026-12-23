import { describe, expect, test } from "bun:test";
import { encodeCheckpoint, encodeDetach } from "@seatd/holder-protocol/holder-encoders";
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

    expect(fake.isEnded).toBe(true);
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

    expect(fake.isEnded).toBe(true);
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

    const screen = encoder.encode("ABC");
    connection.checkpoint(1, { offset: 0, size: CHECKPOINT_GRID, screen });
    const draining = connection.detachAndDrain?.(DETACH_DRAIN_MS);
    expect(connection.write(1, encoder.encode("late"))).toEqual({ ok: false, error: "holderDetached" });
    connection.checkpoint(1, { offset: 1, size: CHECKPOINT_GRID, screen: encoder.encode("late") });
    expect(await connection.spawn(SPAWN_REQUEST)).toMatchObject({ ok: false });
    expect(fake.isEnded).toBe(false);

    fake.writeBehavior = "full";
    flush(session);
    await draining;
    const checkpoint = encodeCheckpoint({ id: 1, offset: 0, ...CHECKPOINT_GRID, screen });
    const detach = encodeDetach();
    if (!(checkpoint.ok && detach.ok)) {
      throw new Error("the checkpoint and detach must fit on the wire");
    }
    expect(fake.flushed).toEqual([checkpoint.value, detach.value]);
    expect(fake.written).toEqual([...fake.flushed]);
    expect(fake.isEnded).toBe(true);
    expect(disconnected).toEqual([]);
  });
});
