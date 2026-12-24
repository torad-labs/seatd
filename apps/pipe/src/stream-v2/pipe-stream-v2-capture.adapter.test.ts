import { expect, test } from "bun:test";
import { PIPE_EVENT_CHUNK_BYTES, type PipeEventBody } from "@seatd/protocol/pipe-events";
import { decodeOutputFrameBytes } from "@seatd/protocol/pipe-stream-v2";
import { ChildCapture } from "../pipe/pipe-child-capture.adapter.ts";
import { createDrainTrigger, readStreamWithDrain } from "../pipe/pipe-stream-drain.service.ts";
import { SYSTEM_TIMER } from "../pipe/pipe-timer.service.ts";
import { createMemoryPipeJournal } from "./pipe-journal.memory.ts";
import { pipeEventsOf } from "./pipe-legacy-events.service.ts";
import { nativeSession } from "./pipe-native-session.service.ts";
import { recordStreamChild } from "./pipe-stream-v2-capture.adapter.ts";

const CHILD_PID = 4100;
const BURST = 4_194_304;
const QUIET_MS = 150;

function captureBurst(): {
  bytes: Uint8Array<ArrayBuffer>;
  capture: ChildCapture;
  events: PipeEventBody[];
  recorded(): Uint8Array;
  observed(): Uint8Array;
  journal: ReturnType<typeof createMemoryPipeJournal>;
} {
  const journal = createMemoryPipeJournal({ source: "burst" });
  const bytes = new TextEncoder().encode(`${"begin".padEnd(BURST - "end".length, "x")}end`);
  const stdout = new ReadableStream<Uint8Array>({
    start(controller: ReadableStreamDefaultController<Uint8Array>): void {
      controller.enqueue(bytes);
      controller.close();
    },
  });
  const stderr = new ReadableStream<Uint8Array>({
    start: (controller: ReadableStreamDefaultController<Uint8Array>): void => controller.close(),
  });
  const events: PipeEventBody[] = [];
  const observe = pipeEventsOf((body) => {
    events.push(body);
  });
  const recorder = recordStreamChild(
    {
      journal,
      signals: new Map(),
      timer: SYSTEM_TIMER,
      quietFlushMs: QUIET_MS,
      parentPid: null,
      isRead: false,
    },
    1,
    { pid: CHILD_PID, command: "burst", cwd: "/tmp" },
  );
  const capture = new ChildCapture(
    { pending: new Set(), timer: SYSTEM_TIMER },
    { pid: CHILD_PID, stdout, stderr, exitCode: null, signalCode: null },
    true,
    [observe(1, CHILD_PID), recorder],
  );
  const observed = (): Uint8Array =>
    new Uint8Array(
      Bun.concatArrayBuffers(
        events.flatMap((event) => {
          if (event.kind === "data" && event.stream === "stdout") {
            return [Uint8Array.fromBase64(event.base64)];
          }
          return [];
        }),
      ),
    );
  const recorded = (): Uint8Array =>
    new Uint8Array(
      Bun.concatArrayBuffers(
        journal.after(0).flatMap((frame) => {
          if (frame.kind === "output" && frame.descriptor === "stdout") {
            return [decodeOutputFrameBytes(frame)];
          }
          return [];
        }),
      ),
    );
  return { bytes, capture, events, observed, recorded, journal };
}

test("one large child read cannot fill the journal ahead of a stalled relay", async () => {
  const { capture, bytes, events, recorded, observed } = captureBurst();
  const delivered: Uint8Array[] = [];
  let stalled = 0;
  for await (const chunk of capture.output("stdout")) {
    if (delivered.length === 0) {
      stalled = recorded().byteLength;
      capture.died({ code: 0, signal: undefined });
    }
    delivered.push(chunk);
  }
  await Array.fromAsync(capture.output("stderr"));
  await capture.finish();
  expect(stalled).toBeGreaterThan(0);
  expect(stalled).toBeLessThan(bytes.byteLength);
  expect(new Uint8Array(Bun.concatArrayBuffers(delivered))).toEqual(bytes);
  expect(recorded()).toEqual(bytes);
  expect(observed()).toEqual(bytes);
  // The journal's forwarding budget must not introduce extra v1 sequence numbers into a single read.
  expect(events.filter((event) => event.kind === "data")).toHaveLength(
    Math.ceil(bytes.byteLength / PIPE_EVENT_CHUNK_BYTES),
  );
});

test("a silent descendant cannot hold the old capture open beyond the native relay's drain", async () => {
  const events: PipeEventBody[] = [];
  const observe = pipeEventsOf((event) => events.push(event));
  const stdout = new ReadableStream<Uint8Array>();
  const stderr = new ReadableStream<Uint8Array>({
    start: (controller: ReadableStreamDefaultController<Uint8Array>): void => controller.close(),
  });
  const capture = new ChildCapture(
    { pending: new Set(), timer: SYSTEM_TIMER },
    { pid: CHILD_PID, stdout, stderr, exitCode: null, signalCode: null },
    true,
    [observe(1, CHILD_PID)],
  );
  const exit = { code: 0, signal: undefined };
  const launch = nativeSession(() => ({
    pid: CHILD_PID,
    input: { write: (): void => undefined, end: (): void => undefined },
    output: capture.output("stdout"),
    exited: Promise.resolve(exit),
    signal: (): void => undefined,
  }));
  const { output } = launch.start([], { cwd: "/", env: {} });
  if (output === undefined) {
    throw new Error("missing native stdout");
  }
  try {
    const drain = createDrainTrigger();
    const reading = readStreamWithDrain(output, { drain, onChunk: () => Promise.resolve() });
    await Array.fromAsync(capture.output("stderr"));
    capture.died(exit);
    drain.trigger(0);
    await reading;
    expect(events).toEqual([
      { kind: "started", child: 1, pid: CHILD_PID },
      { kind: "incomplete", child: 1, stream: "stdout" },
      { kind: "exited", child: 1, code: 0, signal: null },
    ]);
  } finally {
    await capture.finish();
  }
});

test("abandoning a partially forwarded burst cannot revive its remaining bytes", async () => {
  const { capture, events, observed, recorded, journal } = captureBurst();
  const iterator = capture.output("stdout")[Symbol.asyncIterator]();
  await iterator.next();
  expect(recorded().byteLength).toBeLessThan(BURST);
  capture.abandonOutput();
  const stopped = recorded().byteLength;
  capture.died({ code: 0, signal: undefined });
  expect((await iterator.next()).done).toBe(true);
  await Array.fromAsync(capture.output("stderr"));
  await capture.finish();
  expect(recorded().byteLength).toBe(stopped);
  expect(observed()).toEqual(recorded());
  expect(events.filter((event) => event.kind !== "data")).toEqual([
    { kind: "started", child: 1, pid: CHILD_PID },
    { kind: "incomplete", child: 1, stream: "stdout" },
    { kind: "exited", child: 1, code: 0, signal: null },
  ]);
  expect(journal.after(0)).toContainEqual(expect.objectContaining({ kind: "gap", stream: "stdout" }));
});
