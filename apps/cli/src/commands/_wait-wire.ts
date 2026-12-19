import { encodeFrame } from "@seatd/protocol/frame-codec";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";

/** A wire refusal reply the stand-in daemon returns, with optional `seat-end` fields for a forgotten seat. */
interface RefusalReply {
  readonly error: string;
  readonly reason: string;
  readonly ended?: {
    readonly exitCode?: number;
    readonly signal?: string;
    readonly end?: string;
    readonly endedAt?: number;
  };
}

function sendFrame(socket: Bun.Socket<undefined>, payload: JsonValue): void {
  const encoded = encodeFrame(payload);
  if (encoded.ok) {
    socket.write(encoded.value);
  }
}

function refusalFrame(refusal: RefusalReply): JsonObject {
  const frame: JsonObject = { ok: false, error: refusal.error, reason: refusal.reason };
  if (refusal.ended !== undefined) {
    Object.assign(frame, refusal.ended);
  }
  return frame;
}

export type { RefusalReply };
export { refusalFrame, sendFrame };
