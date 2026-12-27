import { describe, expect, test } from "bun:test";
import {
  encodeCheckpoint,
  encodeDetach,
  encodeRelease,
  encodeSignal,
  encodeStopExact,
} from "@seatd/holder-protocol/holder-encoders";
import { EXACT_STOP_CAPABILITY, OUTPUT_GAP_CAPABILITY } from "@seatd/holder-protocol/holder-protocol";
import { ok } from "#kernel/result.ts";
import {
  CHECKPOINT_GRID,
  createFakeSocket,
  liveSession,
  SPAWN_REQUEST,
  WELCOME,
} from "./_holder-session-world.ts";
import { connectionOf } from "./holder-connection.ts";
import { answerStop, flush, send } from "./holder-session-state.ts";

const encoder = new TextEncoder();
const DETACH_DRAIN_MS = 500;
/** The holder watches the killed process for two seconds, and its answer has one more to come. */
const STOP_ANSWER_MS = 3000;
/** How long a spawn waits for the holder's answer. */
const SPAWN_ANSWER_MS = 10_000;
const LATE_TERMINAL = 7;

describe("holder session socket write failure", () => {
  test("a rejected write ends only that session, with the original socket diagnostic", () => {
    const checkpoint = encodeCheckpoint({
      id: 1,
      offset: 0,
      ...CHECKPOINT_GRID,
      screen: encoder.encode("A"),
    });
    const rejected = createFakeSocket();
    rejected.writeBehavior = "minus-one";
    const broken = createFakeSocket();
    broken.writeBehavior = "throw";
    const first = liveSession(rejected);
    const second = liveSession(broken);
    send(first.session, checkpoint);
    expect(rejected.isEnded).toBe(true);
    expect(broken.isEnded).toBe(false);
    expect(second.disconnected).toEqual([]);
    send(second.session, checkpoint);
    expect(broken.isEnded).toBe(true);
    expect(first.disconnected).toEqual([
      { kind: "lost", reason: "writing to the terminal holder failed: socket write returned -1" },
    ]);
    expect(second.disconnected).toEqual([
      { kind: "lost", reason: "writing to the terminal holder failed: Error: EPIPE" },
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
});

test("an exact Stop a connected holder never answers is unconfirmed at its deadline, and a late answer is dropped", async () => {
  const fake = createFakeSocket();
  const { session, clock, disconnected } = liveSession(fake);
  const connection = connectionOf(session, { welcome: WELCOME, held: [] });
  const answers: boolean[] = [];
  const stopping = connection.stopExact?.(1).then((isDelivered) => answers.push(isDelivered));
  clock.advance(STOP_ANSWER_MS - 1);
  await Promise.resolve();
  expect(answers).toEqual([]);
  clock.advance(1);
  await stopping;
  answerStop(session, { request: 1, id: 1, isDelivered: true });
  expect(answers).toEqual([false]);
  expect(disconnected).toEqual([]);
});

test("a spawn a connected holder never answers fails at its deadline, and says when the terminal of a late answer has ended", async () => {
  const fake = createFakeSocket();
  const { session, clock, disconnected } = liveSession(fake);
  const connection = connectionOf(session, { welcome: WELCOME, held: [] });
  let isAnswered = false;
  const spawning = connection.spawn(SPAWN_REQUEST).then((given) => {
    isAnswered = true;
    return given;
  });
  clock.advance(SPAWN_ANSWER_MS - 1);
  await Promise.resolve();
  expect(isAnswered).toBe(false);
  clock.advance(1);
  const answer = await spawning;
  if (answer.ok) {
    throw new Error("a spawn the holder never answered succeeded");
  }
  expect(answer.error.reason).toBe("the terminal holder did not answer the spawn in time");

  fake.written.length = 0;
  session.spawns.get(1)?.(ok({ id: LATE_TERMINAL, pid: 4242 }));
  const killed = encodeSignal({ id: LATE_TERMINAL, signal: "SIGKILL" });
  const stopped = encodeStopExact({ request: 2, id: LATE_TERMINAL });
  const released = encodeRelease({ id: LATE_TERMINAL });
  if (!(killed.ok && stopped.ok && released.ok)) {
    throw new Error("the signal, the stop and the release must fit on the wire");
  }
  expect(fake.written).toEqual([killed.value, stopped.value]);
  answerStop(session, { request: 2, id: LATE_TERMINAL, isDelivered: true });
  await answer.error.lateEnd;
  expect(fake.written).toEqual([killed.value, stopped.value, released.value]);
  expect(disconnected).toEqual([]);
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
