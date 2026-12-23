import { encodeFrame, FrameDecoder } from "@seatd/protocol/frame-codec";
import type { JsonValue } from "@seatd/protocol/json-value.types";

async function submitSocketAction(socketPath: string, payload: JsonValue): Promise<JsonValue> {
  const encoded = encodeFrame(payload);
  if (!encoded.ok) {
    throw new Error("failed to encode action frame");
  }
  const reply = Promise.withResolvers<JsonValue>();
  const decoder = new FrameDecoder({ maxFramesPerPush: 1 });
  let pending = encoded.value;
  function write(socket: Bun.Socket): void {
    if (pending.length > 0) {
      const sent = socket.write(pending);
      if (sent < 0) {
        socket.terminate();
        return;
      }
      pending = pending.subarray(sent);
    }
  }
  await Bun.connect({
    unix: socketPath,
    socket: {
      open: write,
      drain: write,
      data(_socket: Bun.Socket, chunk: Uint8Array): void {
        const [first] = decoder.push(chunk).frames;
        if (first?.kind === "payload") {
          reply.resolve(first.payload);
        }
      },
      close(): void {
        reply.reject(new Error("no action receipt"));
      },
      error(_socket: Bun.Socket, error: Error): void {
        reply.reject(error);
      },
    },
  });
  return await reply.promise;
}

async function submitInput(
  dir: string,
  text: string,
  lane: "ordinary" | "control" = "ordinary",
): Promise<JsonValue> {
  const token = (await Bun.file(`${dir}/owner.token`).text()).trim();
  const identity: { readonly source: string } = await Bun.file(`${dir}/identity.json`).json();
  return submitSocketAction(`${dir}/actions.sock`, {
    token,
    action: {
      sender: "host",
      id: "act-sock-1",
      source: identity.source,
      expectedGeneration: 1,
      class: lane,
      kind: "input",
      payload: { text },
    },
  });
}

export { submitInput, submitSocketAction };
