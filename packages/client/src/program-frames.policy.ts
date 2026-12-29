import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { FRAME_HEADER_BYTES, MAX_FRAME_BYTES } from "@seatd/protocol/limits";

// One framing contract for both daemon and client.
const PROGRAM_FRAME_HEADER_BYTES: number = FRAME_HEADER_BYTES;
const MAX_PROGRAM_FRAME_BYTES: number = MAX_FRAME_BYTES;
const PROGRAM_MESSAGE_PIECE_BYTES: number = MAX_FRAME_BYTES / 2;
const MAX_PROGRAM_PLAN_BYTES = 1_048_576;
const MAX_PROGRAM_REQUEST_BYTES: number = MAX_PROGRAM_PLAN_BYTES + MAX_FRAME_BYTES;

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });
const EMPTY_BYTES = new Uint8Array(0);
const BOM_FIRST = 0xef;
const BOM_SECOND = 0xbb;
const BOM_THIRD = 0xbf;

function encodeProgramFrame(value: unknown): Uint8Array<ArrayBuffer> {
  const body = UTF8_ENCODER.encode(JSON.stringify(value));
  if (body.byteLength === 0 || body.byteLength > MAX_PROGRAM_FRAME_BYTES) {
    throw new Error("workflow message too large");
  }
  const frame = new Uint8Array(PROGRAM_FRAME_HEADER_BYTES + body.byteLength);
  new DataView(frame.buffer).setUint32(0, body.byteLength, false);
  frame.set(body, PROGRAM_FRAME_HEADER_BYTES);
  return frame;
}

function encodeProgramMessage(value: unknown): Uint8Array<ArrayBuffer> {
  const bytes = UTF8_ENCODER.encode(JSON.stringify(value));
  if (bytes.byteLength <= MAX_PROGRAM_FRAME_BYTES) {
    return encodeProgramFrame(value);
  }
  const parts: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.length; offset += PROGRAM_MESSAGE_PIECE_BYTES) {
    const piece = bytes.subarray(offset, offset + PROGRAM_MESSAGE_PIECE_BYTES).toBase64();
    const isLast = offset + PROGRAM_MESSAGE_PIECE_BYTES >= bytes.length;
    parts.push(encodeProgramFrame({ piece, offset, last: isLast }));
  }
  return new Uint8Array(Bun.concatArrayBuffers(parts));
}

function decodeChunkPart(piece: string, isLast: boolean): Uint8Array {
  let part: Uint8Array;
  try {
    part = Uint8Array.fromBase64(piece);
  } catch (error) {
    throw new Error("malformed workflow message chunk", { cause: error });
  }
  if (
    part.length === 0 ||
    part.length > PROGRAM_MESSAGE_PIECE_BYTES ||
    (!isLast && part.length !== PROGRAM_MESSAGE_PIECE_BYTES)
  ) {
    throw new Error("malformed workflow message chunk");
  }
  return part;
}

function decodeFrameBody(body: Uint8Array): JsonObject {
  if (body[0] === BOM_FIRST && body[1] === BOM_SECOND && body[2] === BOM_THIRD) {
    throw new Error("invalid workflow message");
  }
  const parsed: JsonValue = JSON.parse(UTF8_DECODER.decode(body));
  if (!isJsonObjectValue(parsed)) {
    throw new Error("invalid workflow message");
  }
  return parsed;
}

function readFrameLength(view: Uint8Array, position: number): number {
  const length = new DataView(view.buffer, view.byteOffset + position, PROGRAM_FRAME_HEADER_BYTES).getUint32(
    0,
    false,
  );
  if (length === 0 || length > MAX_PROGRAM_FRAME_BYTES) {
    throw new Error("invalid workflow message");
  }
  return length;
}

/**
 * Decodes one single- or multi-frame program message from arbitrary socket chunks.
 * Rejects trailing bytes after the completed message.
 */
class ProgramMessageReader {
  readonly #limit: number;
  readonly #parts: Uint8Array[] = [];
  #carried: Uint8Array = EMPTY_BYTES;
  #offset = 0;

  constructor(limit: number = Number.POSITIVE_INFINITY) {
    this.#limit = limit;
  }

  read(bytes: Uint8Array): JsonValue | undefined {
    let view = bytes;
    if (this.#carried.byteLength > 0) {
      view = new Uint8Array(Bun.concatArrayBuffers([this.#carried, bytes]));
    }
    let position = 0;
    while (view.byteLength - position >= PROGRAM_FRAME_HEADER_BYTES) {
      const length = readFrameLength(view, position);
      if (view.byteLength - position - PROGRAM_FRAME_HEADER_BYTES < length) {
        break;
      }
      const bodyStart = position + PROGRAM_FRAME_HEADER_BYTES;
      const bodyEnd = bodyStart + length;
      const payload = decodeFrameBody(view.subarray(bodyStart, bodyEnd));
      position = bodyEnd;
      const message = this.#take(payload);
      if (message !== undefined) {
        if (position < view.byteLength) {
          throw new Error("unexpected bytes after a workflow message");
        }
        this.#carried = EMPTY_BYTES;
        return message;
      }
    }
    if (position === view.byteLength) {
      this.#carried = EMPTY_BYTES;
    } else {
      this.#carried = Uint8Array.from(view.subarray(position));
    }
    return undefined;
  }

  #take(payload: JsonObject): JsonValue | undefined {
    const { piece, offset, last } = payload;
    if (piece === undefined && this.#offset === 0) {
      return payload;
    }
    if (typeof piece !== "string" || offset !== this.#offset || typeof last !== "boolean") {
      throw new Error("non-contiguous workflow message");
    }
    const part = decodeChunkPart(piece, last);
    this.#offset += part.length;
    if (this.#offset > this.#limit) {
      throw new Error("workflow message too large");
    }
    this.#parts.push(part);
    if (last === false) {
      return undefined;
    }
    return JSON.parse(UTF8_DECODER.decode(Bun.concatArrayBuffers(this.#parts)));
  }
}

export {
  encodeProgramFrame,
  encodeProgramMessage,
  MAX_PROGRAM_FRAME_BYTES,
  MAX_PROGRAM_PLAN_BYTES,
  MAX_PROGRAM_REQUEST_BYTES,
  PROGRAM_FRAME_HEADER_BYTES,
  PROGRAM_MESSAGE_PIECE_BYTES,
  ProgramMessageReader,
};
