import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import { encodeFrame, FrameDecoder } from "@seatd/protocol/frame-codec";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";

function hello(capabilities: readonly string[]): JsonValue {
  return {
    ok: true,
    result: {
      authenticated: true,
      protocolVersion: 1,
      capabilities: [...capabilities],
      writeEnc: ["latin1", "base64"],
    },
  };
}

/** The fixture's answer: fixed, or made from the request it answers. */
function answerTo(
  response: JsonValue | ((request: JsonObject) => JsonValue),
  request: JsonObject,
): JsonValue {
  if (typeof response === "function") {
    return response(request);
  }
  return response;
}

/** A socket-edge fixture answering the handshake and one inspection verb. */
export function startDaemon(
  response: JsonValue | ((request: JsonObject) => JsonValue),
  options: {
    readonly verb?: string;
    readonly root?: string;
    readonly capabilities?: readonly string[] | undefined;
  } = {},
): { readonly socketPath: string; stop(): void } {
  const { root, verb = "status" } = options;
  let socketPath = `/tmp/seatd-inspect-${crypto.randomUUID()}.sock`;
  if (root !== undefined) {
    socketPath = `${root}/seatd.sock`;
  }
  const decoder = new FrameDecoder();
  const server = Bun.listen({
    unix: socketPath,
    socket: {
      binaryType: "uint8array",
      data(socket: Bun.Socket<undefined>, chunk: Uint8Array): void {
        const reply = (payload: JsonValue): void => {
          const encoded = encodeFrame(payload);
          if (encoded.ok) {
            socket.write(encoded.value);
          }
        };
        for (const frame of decoder.push(chunk).frames) {
          if (frame.kind === "payload" && isJsonObjectValue(frame.payload)) {
            const request = frame.payload;
            if (typeof request.token === "string") {
              reply(hello(options.capabilities ?? ["fleet-status", "seat-info", "styled-screen"]));
            } else if (request.verb === verb) {
              reply(answerTo(response, request));
            }
          }
        }
      },
    },
  });
  return { socketPath, stop: () => server.stop(true) };
}
