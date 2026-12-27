import { encodeFrame } from "@seatd/protocol/frame-codec";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { FRAME_HEADER_BYTES } from "@seatd/protocol/limits";

/**
 * The raw side of a frame: a length-prefixed payload text, read off the socket and written to it, without
 * the client library's parsing, so a test sees the text exactly as the daemon framed it.
 */

/** Where in a frame's header the payload's length sits, and the byte order it is written in. */
const LENGTH_OFFSET = 0;
const IS_LITTLE_ENDIAN = false;

/** Merges the bytes held back from earlier reads with the ones a read just brought. */
function joined(held: Uint8Array, chunk: Uint8Array): Uint8Array {
  const merged = new Uint8Array(held.length + chunk.length);
  merged.set(held);
  merged.set(chunk, held.length);
  return merged;
}

export interface RawPayloads {
  /** Takes in what the socket read. Each whole frame's payload goes to the reader waiting for one, or is kept. */
  accept(chunk: Uint8Array): void;
  /** The next payload text in wire order: one already read, or the next to arrive. */
  next(): Promise<string>;
}

export function createRawPayloads(): RawPayloads {
  const payloads: string[] = [];
  const waiters: Array<(payload: string) => void> = [];
  const decoder = new TextDecoder();
  let held: Uint8Array = new Uint8Array(0);
  /** The first whole frame's payload text, taken off what is held, or undefined while it is not all here. */
  const takeFrame = (): string | undefined => {
    if (held.length < FRAME_HEADER_BYTES) {
      return undefined;
    }
    const length = new DataView(held.buffer, held.byteOffset, FRAME_HEADER_BYTES).getUint32(
      LENGTH_OFFSET,
      IS_LITTLE_ENDIAN,
    );
    const end = FRAME_HEADER_BYTES + length;
    if (held.length < end) {
      return undefined;
    }
    const payload = decoder.decode(held.subarray(FRAME_HEADER_BYTES, end));
    held = held.subarray(end);
    return payload;
  };
  return {
    accept(chunk: Uint8Array): void {
      held = joined(held, chunk);
      for (let payload = takeFrame(); payload !== undefined; payload = takeFrame()) {
        const waiter = waiters.shift();
        if (waiter === undefined) {
          payloads.push(payload);
        } else {
          waiter(payload);
        }
      }
    },
    next(): Promise<string> {
      const payload = payloads.shift();
      if (payload !== undefined) {
        return Promise.resolve(payload);
      }
      return new Promise<string>((resolve) => {
        waiters.push(resolve);
      });
    },
  };
}

/** A payload text as the wire carries it: its length as four big-endian bytes, then its UTF-8 bytes. */
export function framePayload(payload: string): Uint8Array {
  const body = new TextEncoder().encode(payload);
  const framed = new Uint8Array(FRAME_HEADER_BYTES + body.length);
  new DataView(framed.buffer).setUint32(LENGTH_OFFSET, body.length, IS_LITTLE_ENDIAN);
  framed.set(body, FRAME_HEADER_BYTES);
  return framed;
}

/** A JSON object as the wire carries it, failing the test when the frame would be too large to send. */
export function frameObject(object: JsonObject): Uint8Array {
  const encoded = encodeFrame(object);
  if (!encoded.ok) {
    throw new Error("the raw frame does not fit");
  }
  return encoded.value;
}
