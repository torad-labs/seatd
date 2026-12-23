import { isActionReceipt } from "@seatd/protocol/action-receipt";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import { encodeFrame, FrameDecoder } from "@seatd/protocol/frame-codec";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { AUTH_DEADLINE_MS } from "@seatd/protocol/limits";
import type { ActionKey, ActionReceipt, ActionRequest } from "@seatd/protocol/pipe-actions.types";

async function exchangeAction(directory: string, request: ActionRequest): Promise<ActionReceipt | null> {
  const encoded = encodeFrame(request);
  if (!encoded.ok) {
    throw new Error("invalid managed action");
  }
  const reply = Promise.withResolvers<JsonValue>();
  const decoder = new FrameDecoder({ maxFramesPerPush: 1 });
  let remaining = encoded.value;
  function fail(): void {
    reply.reject(new Error("managed action outcome unknown"));
  }
  function write(socket: Bun.Socket): void {
    if (remaining.length === 0) {
      return;
    }
    const count = socket.write(remaining);
    if (count < 0) {
      fail();
      return;
    }
    remaining = remaining.subarray(count);
  }
  const peer = await Bun.connect({
    unix: `${directory}/actions.sock`,
    socket: {
      data(_socket: Bun.Socket, chunk: Uint8Array): void {
        const result = decoder.push(chunk);
        const [frame] = result.frames;
        if (frame === undefined) {
          return;
        }
        if (frame.kind !== "payload" || result.hasHitFrameCap) {
          fail();
          return;
        }
        reply.resolve(frame.payload);
      },
      drain: write,
      close: fail,
      error: fail,
    },
  });
  const deadline = setTimeout(fail, AUTH_DEADLINE_MS);
  try {
    write(peer);
    const row = await reply.promise;
    if ("lookup" in request && isJsonObjectValue(row) && row.error === "missing") {
      return null;
    }
    let key: ActionKey;
    if ("lookup" in request) {
      key = request.lookup;
    } else {
      key = request.action;
    }
    if (!isActionReceipt(row) || row.id !== key.id || row.sender !== key.sender) {
      throw new Error("receiver refused managed request");
    }
    return row;
  } finally {
    clearTimeout(deadline);
    peer.terminate();
  }
}

export { exchangeAction };
