import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import { encodeFrame, FrameDecoder } from "@seatd/protocol/frame-codec";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { MAX_FRAME_BYTES } from "@seatd/protocol/limits";
import type { ReactionPlan } from "@seatd/workflow/reactions";

function encode(value: unknown): Uint8Array {
  const wire: JsonValue = JSON.parse(JSON.stringify(value));
  const encoded = encodeFrame(wire);
  if (!encoded.ok) {
    throw new Error("workflow message too large");
  }
  return encoded.value;
}

/**
 * What a plan may come to as JSON. Every activity carries its own program, so a plan is as large as its programs, and a
 * run is written whole, plan and all, at each frame of its sessions' journals.
 */
const MAX_PLAN_BYTES = 1_048_576;
/** A request is a plan and a few words beside it. */
const MAX_REQUEST_BYTES: number = MAX_PLAN_BYTES + MAX_FRAME_BYTES;

// A message is one immutable snapshot, even when it needs several wire frames: a request with a plan's programs in it,
// or a response with history or a large result repeated in a gate.
const PIECE: number = MAX_FRAME_BYTES / 2;
/** Whoever hands out a plan or starts one asks this, so that no plan passes the one and is refused by the other. */
function requireFit(plan: ReactionPlan): void {
  const bytes = new TextEncoder().encode(JSON.stringify(plan)).byteLength;
  if (bytes > MAX_PLAN_BYTES) {
    throw new Error(`the plan is ${bytes} bytes, and a run takes at most ${MAX_PLAN_BYTES}`);
  }
}

/** Rejects shared service capabilities without a bound endpoint before live admission reserves sibling resources. */
function requireBoundServices(plan: ReactionPlan): void {
  for (const cap of plan.caps ?? []) {
    if (cap.kind === "service" && cap.endpoint === undefined) {
      throw new Error(`Shared service ${cap.id} requires a bound endpoint before live admission`);
    }
  }
}

function messageFrames(value: unknown): Uint8Array<ArrayBuffer> {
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
    throw new Error("malformed workflow message chunk");
  }
  return part;
}

class MessageReader {
  readonly decoder = new FrameDecoder();
  readonly limit: number;
  readonly parts: Uint8Array[] = [];
  offset = 0;
  constructor(limit: number = Number.POSITIVE_INFINITY) {
    this.limit = limit;
  }

  /** The message once all of it is there. Nothing may follow it on the same connection. */
  read(bytes: Uint8Array): JsonValue | undefined {
    const { frames } = this.decoder.push(bytes);
    for (const [index, frame] of frames.entries()) {
      if (frame.kind !== "payload" || !isJsonObjectValue(frame.payload)) {
        throw new Error("invalid workflow message");
      }
      const message = this.#take(frame.payload);
      if (message !== undefined) {
        if (index + 1 < frames.length || this.decoder.bufferedByteLength > 0) {
          throw new Error("unexpected bytes after a workflow message");
        }
        return message;
      }
    }
  }

  #take(payload: JsonObject): JsonValue | undefined {
    const { piece, offset, last } = payload;
    if (piece === undefined && this.offset === 0) {
      return payload;
    }
    if (typeof piece !== "string" || offset !== this.offset || typeof last !== "boolean") {
      throw new Error("non-contiguous workflow message");
    }
    const part = decodePart(piece, last);
    this.offset += part.length;
    if (this.offset > this.limit) {
      throw new Error("workflow message too large");
    }
    this.parts.push(part);
    if (last === false) {
      return undefined;
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Bun.concatArrayBuffers(this.parts)));
  }
}

export { MAX_PLAN_BYTES, MAX_REQUEST_BYTES, MessageReader, messageFrames, requireBoundServices, requireFit };
