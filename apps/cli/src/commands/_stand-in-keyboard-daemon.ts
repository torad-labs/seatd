import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import { encodeFrame, FrameDecoder } from "@seatd/protocol/frame-codec";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";

/**
 * The stand-in daemon the keyboard commands are run against: it answers the handshake and every `write`, and
 * keeps what each `write` asked to type, so a test reads what reached the seat's terminal.
 */

/** The radix that writes a random number as letters and digits, for a socket's name. */
const BASE_36 = 36;

const HELLO: JsonValue = {
  ok: true,
  result: { authenticated: true, protocolVersion: 1, capabilities: [], writeEnc: ["latin1", "base64"] },
};

/** One `write` as the daemon received it: the seat, the text, and its encoding when one was named. */
interface Written {
  readonly seat: string;
  readonly bytes: string;
  readonly encoding: string | undefined;
}

function replyTo(socket: Bun.Socket<undefined>, payload: JsonValue): void {
  const encoded = encodeFrame(payload);
  if (encoded.ok) {
    socket.write(encoded.value);
  }
}

/** The encoding a `write` named, when it named one. */
function encodingOf(args: JsonObject): string | undefined {
  const { enc } = args;
  if (typeof enc === "string") {
    return enc;
  }
  return undefined;
}

function writtenOf(request: JsonObject): Written | undefined {
  const { args } = request;
  if (!isJsonObjectValue(args) || typeof args.seat !== "string" || typeof args.bytes !== "string") {
    return undefined;
  }
  return { seat: args.seat, bytes: args.bytes, encoding: encodingOf(args) };
}

/** What the daemon does with one request: shakes hands, or accepts a `write` and keeps it. */
function answerRequest(input: {
  readonly request: JsonObject;
  readonly socket: Bun.Socket<undefined>;
  readonly writes: Written[];
}): void {
  const { request, socket, writes } = input;
  if (typeof request.token === "string") {
    replyTo(socket, HELLO);
    return;
  }
  if (request.verb !== "write") {
    return;
  }
  const written = writtenOf(request);
  if (written !== undefined) {
    writes.push(written);
  }
  replyTo(socket, { ok: true, result: {} });
}

export interface KeyboardDaemon {
  readonly socketPath: string;
  /** Every `write` the daemon was asked for, in order. */
  readonly writes: readonly Written[];
  stop(): void;
}

/** A daemon that shakes hands and accepts every `write`, keeping each. */
export function startKeyboardDaemon(): KeyboardDaemon {
  const writes: Written[] = [];
  const socketPath = `${Bun.env.TMPDIR ?? "/tmp"}/seatd-keyboard-${Math.random().toString(BASE_36).slice(2)}.sock`;
  const decoder = new FrameDecoder();
  const server = Bun.listen({
    unix: socketPath,
    socket: {
      binaryType: "uint8array",
      data(socket: Bun.Socket<undefined>, chunk: Uint8Array): void {
        for (const frame of decoder.push(chunk).frames) {
          if (frame.kind === "payload" && isJsonObjectValue(frame.payload)) {
            answerRequest({ request: frame.payload, socket, writes });
          }
        }
      },
    },
  });
  return { socketPath, writes, stop: () => server.stop(true) };
}
