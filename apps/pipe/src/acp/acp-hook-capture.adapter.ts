import { describeError, errorCode } from "./acp-error.policy.ts";

/*
 * One output pipe of a hook, read as it comes, so that what arrived is kept when the run stops waiting on it. Stopping
 * flushes at once what has been read, an incomplete UTF-8 tail included, and cancels the read. What the hook wrote in
 * the instant it was stopped, if it had not been read yet, may be dropped: nothing waits for it. Bun gives no read that
 * does not wait, so the promise is of what was read, not of everything written.
 */

/** Most bytes retained from a single hook's stdout or stderr; extra output is still drained without buffering. */
const MAX_HOOK_OUTPUT_BYTES = 1_048_576;

/** One output pipe read as it comes, so what arrived is kept when the run stops waiting on it. */
interface PipeCapture {
  readonly ended: Promise<void>;
  text(): string;
  stop(): void;
}

async function drainChunks(
  nextChunk: () => Promise<IteratorResult<Uint8Array>>,
  append: (bytes: Uint8Array) => void,
): Promise<void> {
  const source: AsyncIterable<Uint8Array> = {
    [Symbol.asyncIterator]: (): AsyncIterator<Uint8Array> => ({ next: nextChunk }),
  };
  for await (const chunk of source) {
    append(chunk);
  }
}

function captureOf(stream: ReadableStream<Uint8Array>): PipeCapture {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let retainedBytes = 0;
  let isFlushed = false;
  const flush = (): void => {
    if (!isFlushed) {
      isFlushed = true;
      text += decoder.decode();
    }
  };
  const nextChunk = async (): Promise<IteratorResult<Uint8Array>> => {
    const read = await reader.read();
    if (read.done) {
      return { value: undefined, done: true };
    }
    return { value: read.value, done: false };
  };
  const ended = drainChunks(nextChunk, (bytes: Uint8Array): void => {
    if (isFlushed) {
      return;
    }
    const remaining = MAX_HOOK_OUTPUT_BYTES - retainedBytes;
    if (remaining <= 0) {
      flush();
      return;
    }
    let slice = bytes;
    if (bytes.byteLength > remaining) {
      slice = bytes.subarray(0, remaining);
    }
    retainedBytes += slice.byteLength;
    text += decoder.decode(slice, { stream: true });
    if (retainedBytes >= MAX_HOOK_OUTPUT_BYTES) {
      flush();
    }
  })
    .then(flush)
    .catch((error: unknown) => {
      if (errorCode(error) !== "ERR_INVALID_STATE") {
        process.stderr.write(`seatd-pipe: hook output read failed: ${describeError(error)}\n`);
      }
      flush();
    });
  return {
    ended,
    text: (): string => text,
    stop: (): void => {
      flush();
      reader.cancel().catch((error: unknown) => {
        if (errorCode(error) !== "ERR_INVALID_STATE") {
          process.stderr.write(`seatd-pipe: could not cancel hook output reader: ${describeError(error)}\n`);
        }
      });
    },
  };
}

export type { PipeCapture };
export { captureOf, MAX_HOOK_OUTPUT_BYTES };
