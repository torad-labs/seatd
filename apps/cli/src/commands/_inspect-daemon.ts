import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import { encodeFrame, FrameDecoder } from "@seatd/protocol/frame-codec";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";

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

function reply(socket: Bun.Socket<undefined>, payload: JsonValue, shouldClose = false): void {
  const encoded = encodeFrame(payload);
  if (encoded.ok) {
    socket.write(encoded.value);
  }
  if (shouldClose) {
    socket.end();
  }
}

/** The daemon's reply to the token: the hello of a protocol 1 daemon that offers `capabilities`. */
export function hello(capabilities: readonly string[]): JsonValue {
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

/** A socket-edge fixture answering the handshake and one inspection verb. */
export function startDaemon(
  response: JsonValue | ((request: JsonObject) => JsonValue),
  options: {
    readonly verb?: string;
    readonly shouldCloseAfterReply?: boolean;
    readonly root?: string;
    readonly capabilities?: readonly string[] | undefined;
    /** The whole reply to the token, in place of seatd's hello: what a daemon that is not seatd answers. */
    readonly hello?: JsonValue;
  } = {},
): { readonly socketPath: string; stop(): void } {
  const { root, verb = "status" } = options;
  let socketPath = `/tmp/seatd-inspect-${crypto.randomUUID()}.sock`;
  if (root !== undefined) {
    socketPath = `${root}/seatd.sock`;
  }
  const decoder = new FrameDecoder();
  const greeting =
    options.hello ?? hello(options.capabilities ?? ["seat-status", "seat-info", "styled-screen"]);
  const server = Bun.listen({
    unix: socketPath,
    socket: {
      binaryType: "uint8array",
      data(socket: Bun.Socket<undefined>, chunk: Uint8Array): void {
        for (const frame of decoder.push(chunk).frames) {
          if (frame.kind === "payload" && isJsonObjectValue(frame.payload)) {
            const request = frame.payload;
            if (typeof request.token === "string") {
              reply(socket, greeting);
            } else if (request.verb === verb) {
              reply(socket, answerTo(response, request), options.shouldCloseAfterReply);
            }
          }
        }
      },
    },
  });
  return { socketPath, stop: () => server.stop(true) };
}
