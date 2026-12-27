import { encodeFrame, FrameDecoder } from "@seatd/protocol/frame-codec";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { describeFailure } from "./client-failure.ts";
import { createSeatdClient, type SeatdClient } from "./seatd-client.ts";
import { drainOutbound } from "./socket-transport.ts";

/**
 * The daemon the client's integration tests talk to: a real unix socket and a daemon that speaks
 * protocol 1 by hand, so what is under test is the whole path: `Bun.connect`, the handshake, reply
 * order, and the event stream.
 */

/** The hex characters of a token. */
const TOKEN_HEX_LENGTH = 64;

/** The radix of the random suffix that keeps each socket apart: digits and letters. */
const SUFFIX_RADIX = 36;

/** The bytes of the length prefix a frame starts with. */
const LENGTH_PREFIX_BYTES = 4;

function isJsonObject(value: JsonValue): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type Send = (payload: JsonValue) => void;

/** The recording of one fleet daemon: the verb frames it saw, and the replies it has left. */
interface RecordingDaemon {
  readonly daemon: FakeDaemon;
  readonly seen: JsonObject[];
}

// An older daemon's hello: one from before 10e that ran claims, so a capability this build's core list
// does not name, claim-window-close, sits in the middle of the list.
const FLEET_HELLO: JsonValue = {
  ok: true,
  result: {
    authenticated: true,
    protocolVersion: 1,
    capabilities: [
      "attach-event-diverged",
      "attach-stream",
      "viewport-attach",
      "write-enc",
      "claim-window-close",
      "fleet-lifecycle",
      "fleet-messaging",
      "fleet-status",
    ],
    writeEnc: ["latin1", "base64"],
  },
};

interface FakeStream {
  readonly decoder: FrameDecoder;
  readonly reply: Send;
  flush(): void;
  write(bytes: Uint8Array): void;
}

/** Each accepted stream has its own framing and outbound queue, including independent waits. */
function streamFor(socket: Bun.Socket<undefined>): FakeStream {
  const decoder = new FrameDecoder();
  const pending: Uint8Array[] = [];
  const flush = (): void => drainOutbound(pending, (bytes) => socket.write(bytes));
  const write = (bytes: Uint8Array): void => {
    pending.push(bytes);
    if (pending.length === 1) {
      flush();
    }
  };
  return { decoder, flush, write, reply: frameWriterOf(write) };
}

export const TOKEN: string = "a".repeat(TOKEN_HEX_LENGTH);

export const HELLO: JsonValue = {
  ok: true,
  result: {
    authenticated: true,
    protocolVersion: 1,
    capabilities: ["attach-event-diverged", "attach-stream", "viewport-attach", "write-enc"],
    writeEnc: ["latin1", "base64"],
  },
};

export type DaemonScript = (frame: JsonObject, send: Send) => void;

export interface FakeDaemon {
  readonly socketPath: string;
  /** Pushes a frame outside any request, the way an event arrives. */
  send(payload: JsonValue): void;
  /** Writes bytes directly, for the frames a well-behaved daemon would never produce. */
  sendBytes(bytes: Uint8Array): void;
  disconnect(): void;
  stop(): void;
}

/** A socket path nothing else is using, in whatever temp directory this machine offers. */
export function temporarySocketPath(label: string): string {
  const directory = Bun.env.TMPDIR ?? "/tmp";
  return `${directory}/seatd-client-${label}-${Math.random().toString(SUFFIX_RADIX).slice(2)}.sock`;
}

/** Turns a raw byte writer into a frame writer, so no part of this harness names a socket type. */
export function frameWriterOf(writeBytes: (bytes: Uint8Array) => void): Send {
  return (payload: JsonValue): void => {
    const encoded = encodeFrame(payload);
    if (encoded.ok) {
      writeBytes(encoded.value);
    }
  };
}

/** What a test may hear from the fake daemon beside the frames it is sent. */
export interface FakeDaemonHooks {
  /** A connection to it closed, from either end. */
  closed?(): void;
}

export function startFakeDaemon(script: DaemonScript, hooks?: FakeDaemonHooks): FakeDaemon {
  const socketPath = temporarySocketPath("daemon");
  const streams = new Map<Bun.Socket<undefined>, FakeStream>();
  const server = Bun.listen({
    unix: socketPath,
    socket: {
      binaryType: "uint8array",
      open(socket: Bun.Socket<undefined>): void {
        streams.set(socket, streamFor(socket));
      },
      drain(socket: Bun.Socket<undefined>): void {
        streams.get(socket)?.flush();
      },
      data(socket: Bun.Socket<undefined>, chunk: Uint8Array): void {
        const stream = streams.get(socket);
        if (stream === undefined) {
          throw new Error("a frame arrived on a closed connection");
        }
        for (const frame of stream.decoder.push(chunk).frames) {
          if (frame.kind === "payload" && isJsonObject(frame.payload)) {
            script(frame.payload, stream.reply);
          }
        }
      },
      close(socket: Bun.Socket<undefined>): void {
        streams.delete(socket);
        hooks?.closed?.();
      },
    },
  });
  return {
    socketPath,
    send(payload: JsonValue): void {
      streams.values().next().value?.reply(payload);
    },
    sendBytes(bytes: Uint8Array): void {
      streams.values().next().value?.write(bytes);
    },
    disconnect(): void {
      streams.keys().next().value?.end();
    },
    stop(): void {
      server.stop(true);
    },
  };
}

/** Answers the token frame with the hello, and hands every later frame to the script. */
export function withHello(script: DaemonScript): DaemonScript {
  return (frame: JsonObject, send: Send): void => {
    if (typeof frame.token === "string") {
      send(HELLO);
      return;
    }
    script(frame, send);
  };
}

/** Records every verb frame and answers each with the next canned reply, after the `hello` the token gets. */
export function startRecordingDaemon(
  replies: readonly JsonValue[],
  hello: JsonValue = HELLO,
): RecordingDaemon {
  const seen: JsonObject[] = [];
  let answered = 0;
  const daemon = startFakeDaemon((frame: JsonObject, send: Send): void => {
    if (typeof frame.token === "string") {
      send(hello);
      return;
    }
    seen.push(frame);
    send(replies[answered] ?? { ok: true, result: {} });
    answered += 1;
  });
  return { daemon, seen };
}

/** A recording daemon whose hello is a fleet daemon's: it lists the fleet capabilities. */
export function startFleetDaemon(replies: readonly JsonValue[]): RecordingDaemon {
  return startRecordingDaemon(replies, FLEET_HELLO);
}

export async function connectTo(daemon: FakeDaemon): Promise<SeatdClient> {
  const opened = await createSeatdClient({ socketPath: daemon.socketPath, token: TOKEN });
  if (!opened.ok) {
    throw new Error(`the client did not connect: ${describeFailure(opened.error)}`);
  }
  return opened.value;
}

export function bytesOfBrokenFrame(): Uint8Array {
  const body = new TextEncoder().encode("{not json");
  const frame = new Uint8Array(LENGTH_PREFIX_BYTES + body.byteLength);
  new DataView(frame.buffer).setUint32(0, body.byteLength, false);
  frame.set(body, LENGTH_PREFIX_BYTES);
  return frame;
}
