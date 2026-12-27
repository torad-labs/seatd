import type { BrokerChannel } from "@seatd/host/confinement.port";

const MAX_STREAM_CAPTURE_BYTES = 262_144;

interface Capture {
  readonly text: string;
  readonly outputBytes: number;
  readonly outputDigest: string;
  readonly isTruncated: boolean;
}

async function capture(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
): Promise<Capture> {
  const hash = new Bun.CryptoHasher("sha256");
  const decoder = new TextDecoder();
  let text = "";
  let outputBytes = 0;
  async function drain(): Promise<void> {
    const chunk = await reader.read();
    if (chunk.done) {
      return;
    }
    const remaining = MAX_STREAM_CAPTURE_BYTES - outputBytes;
    if (remaining > 0) {
      text += decoder.decode(chunk.value.subarray(0, remaining), { stream: true });
    }
    hash.update(chunk.value);
    outputBytes += chunk.value.byteLength;
    return drain();
  }
  try {
    await drain();
  } catch (error) {
    if (!signal.aborted) {
      throw error;
    }
  }
  const truncated = outputBytes > MAX_STREAM_CAPTURE_BYTES;
  if (!truncated) {
    text += decoder.decode();
  }
  return { text, outputBytes, outputDigest: hash.digest("hex"), isTruncated: truncated };
}

/**
 * Reads a bounded UTF-8 prefix from a confined child's stdout/stderr stream and stops
 * promptly when `stopSignal` fires (after child exit or revocation) so a lingering
 * grandchild holding the descriptor open cannot hang the turn.
 */
async function readBoundedStream(
  stream: ReadableStream<Uint8Array>,
  stopSignal: AbortSignal,
): Promise<Capture> {
  const reader = stream.getReader();

  const onStop = (): void => {
    void reader.cancel().catch((cancelError: unknown) => {
      if (!stopSignal.aborted) {
        throw cancelError;
      }
    });
  };
  if (stopSignal.aborted) {
    onStop();
  }
  stopSignal.addEventListener("abort", onStop, { once: true });
  try {
    return await capture(reader, stopSignal);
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

const encoder = new TextEncoder();
function byteLength(value: string): number {
  return encoder.encode(value).byteLength;
}
function encodeOutput(
  stdout: Capture,
  { exitCode, outcome, limit }: { exitCode: number; outcome: string; limit: number },
): string {
  const { text, outputDigest, outputBytes, isTruncated } = stdout;

  const encode = (prefix: string, isClipped: boolean): string =>
    JSON.stringify({
      outcome,
      fields: { stdout: prefix, exitCode, outputDigest, outputBytes, truncated: isClipped },
    });
  let content = encode(text, isTruncated);
  // JSON escaping can expand even a short, complete capture beyond the grant.
  if (byteLength(content) > limit) {
    let available = limit - byteLength(encode("", true));
    let end = 0;
    for (const character of text) {
      available -= byteLength(JSON.stringify(character)) - 2;
      if (available < 0) {
        break;
      }
      end += character.length;
    }
    content = encode(text.slice(0, end), true);
  }
  return content;
}

export type { Capture };
export { chunksOf, encodeOutput, readBoundedStream };
