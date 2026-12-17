import { afterAll, expect, test } from "bun:test";
import { endOwned } from "./_acp-owned-processes.ts";
import { waitUntil } from "./_acp-wait.ts";
import { captureOf, MAX_HOOK_OUTPUT_BYTES } from "./acp-hook-capture.adapter.ts";

/*
 * A hook's output pipe as the runner reads it, fed the chunks a pipe hands over: what has been read is kept when the run
 * stops, an incomplete UTF-8 tail flushed in the same turn as the stop, and no more than the bound is kept. Nothing here
 * depends on when a process wrote: the test waits until the capture has read what it was fed, then stops it.
 */

afterAll(endOwned);

const CHUNK_BYTES: number = 4096;
/** The last two bytes of a four-byte character: what a pipe hands over when it is cut inside one. */
const CUT_BYTES: number = 2;
const ENCODER = new TextEncoder();

/** A stream that hands over `chunks` and then stays open, as a pipe a child still holds does, or closes. */
function pipeOf(chunks: readonly Uint8Array[], isClosed = false): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller: ReadableStreamDefaultController<Uint8Array>): void {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      if (isClosed) {
        controller.close();
      }
    },
  });
}

test("stopping flushes what was read, an incomplete UTF-8 tail included, before anything else runs", async () => {
  const whole = ENCODER.encode("ok\u{1F600}");
  const capture = captureOf(pipeOf([whole.subarray(0, whole.length - CUT_BYTES)]));
  // The decoder holds the bytes of a character that is not whole; the text is "ok" until the stop flushes them.
  await waitUntil(() => capture.text() === "ok", "the capture to have read the chunk");
  capture.stop();
  expect(capture.text()).toBe("ok\uFFFD");
});

test("a capture keeps no more than the bound, however much is handed over after it", async () => {
  const chunk = ENCODER.encode("a".repeat(CHUNK_BYTES));
  const chunks = Array.from({ length: (MAX_HOOK_OUTPUT_BYTES / CHUNK_BYTES) * 2 }, () => chunk);
  const capture = captureOf(pipeOf(chunks, true));
  // Everything is handed over and the stream ends before the length is read, so only the bound can hold it.
  await capture.ended;
  expect(capture.text().length).toBe(MAX_HOOK_OUTPUT_BYTES);
});
