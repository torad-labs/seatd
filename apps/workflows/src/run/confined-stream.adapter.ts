import type { BrokerChannel } from "@seatd/host/confinement.port";

const MAX_STREAM_CAPTURE_BYTES = 262_144;

function readNextChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  state: { output: string; totalBytes: number; readonly decoder: TextDecoder },
  stopSignal: AbortSignal,
): Promise<string> {
  return reader.read().then(
    (chunk): Promise<string> | string => {
      if (chunk.done || chunk.value === undefined) {
        return state.output + state.decoder.decode();
      }
      if (state.totalBytes < MAX_STREAM_CAPTURE_BYTES) {
        const remaining = MAX_STREAM_CAPTURE_BYTES - state.totalBytes;
        let slice = chunk.value;
        if (chunk.value.byteLength > remaining) {
          slice = chunk.value.subarray(0, remaining);
        }
        state.output += state.decoder.decode(slice, { stream: true });
        state.totalBytes += slice.byteLength;
      }
      return readNextChunk(reader, state, stopSignal);
    },
    (error: unknown): string => {
      if (stopSignal.aborted) {
        return state.output + state.decoder.decode();
      }
      throw error;
    },
  );
}

/**
 * Reads a bounded UTF-8 prefix from a confined child's stdout/stderr stream and stops
 * promptly when `stopSignal` fires (after child exit or revocation) so a lingering
 * grandchild holding the descriptor open cannot hang the turn.
 */
async function readBoundedStream(
  stream: ReadableStream<Uint8Array>,
  stopSignal: AbortSignal,
): Promise<string> {
  const reader = stream.getReader();
  const state = { output: "", totalBytes: 0, decoder: new TextDecoder("utf-8") };
  const onStop = (): void => {
    void reader.cancel().catch((cancelError: unknown) => {
      if (!stopSignal.aborted) {
        throw cancelError;
      }
    });
  };
  if (stopSignal.aborted) {
    onStop();
    reader.releaseLock();
    return "";
  }
  stopSignal.addEventListener("abort", onStop, { once: true });
  try {
    return await readNextChunk(reader, state, stopSignal);
  } finally {
    stopSignal.removeEventListener("abort", onStop);
    reader.releaseLock();
  }
}

function chunksOf(channel: BrokerChannel): AsyncIterable<Uint8Array> {
  return {
    [Symbol.asyncIterator]: (): AsyncIterator<Uint8Array> => ({
      async next(): Promise<IteratorResult<Uint8Array>> {
        if (channel.isClosed) {
          return { done: true, value: undefined };
        }
        const chunk = await channel.read();
        if (chunk === null) {
          return { done: true, value: undefined };
        }
        return { done: false, value: chunk };
      },
    }),
  };
}

export { chunksOf, readBoundedStream };
