import { expect, test } from "bun:test";
import { decodeOutputFrameBytes } from "@seatd/protocol/pipe-stream-v2";
import { SYSTEM_TIMER } from "../pipe/pipe-timer.service.ts";
import { createMemoryPipeJournal } from "./pipe-journal.memory.ts";
import { ChildV2Capture } from "./pipe-stream-v2-capture.adapter.ts";

const CHILD_PID = 4100;
const BURST = 4_194_304;
const QUIET_MS = 150;

function captureBurst(): {
  bytes: Uint8Array<ArrayBuffer>;
  capture: ChildV2Capture;
  recorded(): Uint8Array;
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
  const capture = new ChildV2Capture(
    {
      journal,
      signals: new Map(),
      pending: new Set(),
      timer: SYSTEM_TIMER,
      quietFlushMs: QUIET_MS,
      parentPid: null,
      generation: 0,
    },
    { pid: CHILD_PID, stdout, stderr, command: "burst", cwd: "/tmp" },
    true,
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
  return { bytes, capture, recorded, journal };
}

test("one large child read cannot fill the journal ahead of a stalled relay", async () => {
  const { capture, bytes, recorded } = captureBurst();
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
});

test("abandoning a partially forwarded burst cannot revive its remaining bytes", async () => {
  const { capture, recorded, journal } = captureBurst();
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
  expect(journal.after(0)).toContainEqual(expect.objectContaining({ kind: "gap", stream: "stdout" }));
});
