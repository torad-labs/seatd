import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import { encodeFrame, FrameDecoder } from "@seatd/protocol/frame-codec";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { MAX_FRAME_BYTES } from "@seatd/protocol/limits";

function encode(value: unknown): Uint8Array {
  const wire: JsonValue = JSON.parse(JSON.stringify(value));
  const encoded = encodeFrame(wire);
  if (!encoded.ok) {
    throw new Error("workflow message too large");
  }
  return encoded.value;
}

// The request limit is unchanged. A response is one immutable snapshot, even
// when history or a large result repeated in a gate needs several wire frames.
const PIECE: number = MAX_FRAME_BYTES / 2;
function responseFrames(value: unknown): Uint8Array<ArrayBuffer> {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  if (bytes.byteLength <= MAX_FRAME_BYTES) {
    return Uint8Array.from(encode(value));
  }
  const parts: Uint8Array[] = [];
  for (let i = 0; i < bytes.length; i += PIECE) {
    const piece = bytes.subarray(i, i + PIECE).toBase64();
    parts.push(encode({ piece, offset: i, last: i + PIECE >= bytes.length }));
  }
  return new Uint8Array(Bun.concatArrayBuffers(parts));
}

function decodePart(piece: string, isLast: boolean): Uint8Array {
  const part = Uint8Array.fromBase64(piece);
  if (part.length === 0 || part.length > PIECE || (!isLast && part.length !== PIECE)) {
    throw new Error("malformed workflow reply chunk");
  }
  return part;
}

class ResponseReader {
  readonly decoder = new FrameDecoder();
  readonly parts: Uint8Array[] = [];
  offset = 0;

  read(bytes: Uint8Array): JsonValue | undefined {
    for (const frame of this.decoder.push(bytes).frames) {
      if (frame.kind !== "payload" || !isJsonObjectValue(frame.payload)) {
        throw new Error("invalid workflow reply");
      }
      const { piece, offset, last } = frame.payload;
      if (piece === undefined && this.offset === 0) {
        return frame.payload;
      }
      if (typeof piece !== "string" || offset !== this.offset || typeof last !== "boolean") {
        throw new Error("non-contiguous workflow reply");
      }
      const part = decodePart(piece, last);
      this.parts.push(part);
      this.offset += part.length;
      if (last) {
        return JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(Bun.concatArrayBuffers(this.parts)),
        );
      }
    }
  }
}

export { encode, ResponseReader, responseFrames };
