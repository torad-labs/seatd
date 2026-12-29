import { FrameDecoder } from "@seatd/protocol/frame-codec";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import type { ViewportInput, ViewportPaintPhase } from "@seatd/protocol/viewport-input";
import { createOutbound, createReplier, encodingOf, fieldsOf, gridOf, textOf } from "./_stand-in-wire.ts";

/**
 * A few lines that speak protocol 1 on a real unix socket, for attach tests: the handshake, `attach`,
 * `resize` and `write`, and the events an attached client reads. What the socket does not take waits for
 * its drain, as in the daemon, so a client that stops reading shows as bytes left unsent. Only the daemon
 * is a stand-in; the client under test is the real one.
 */

const ACCEPTED: JsonValue = { ok: true, result: {} };

const DEFAULT_WRITE_ENCODINGS: readonly string[] = ["latin1", "base64"];

/** A byte holds this many values, and a code unit's low byte is what is left after dividing by it. */
const BYTE_VALUES = 256;

/** A frame body that parses to `null`, which no client can read as a message. */
const NULL_BODY = new TextEncoder().encode("null");

/** What the client sent, kept for the test to read. */
type Recording = Pick<StandInDaemon, "attaches" | "attachRequests" | "writes" | "resizes">;

/** What answering a request needs: where to record what the client sent, how to reply, and the test's script. */
interface Exchange extends Recording {
  readonly options: StandInDaemonOptions;
  readonly writeEncodings: string[];
  attachedSeat: string | undefined;
  reply(outcome: JsonValue | Promise<JsonValue>): void;
  markAttached(): void;
}

function answerHello(exchange: Exchange): void {
  exchange.reply({
    ok: true,
    result: { authenticated: true, protocolVersion: 1, capabilities: [], writeEnc: exchange.writeEncodings },
  });
}

function answerAttach(args: JsonObject, exchange: Exchange): void {
  const refusal = exchange.options.refuseAttach?.();
  if (refusal !== undefined) {
    exchange.reply({ ok: false, error: refusal.error, reason: refusal.reason });
    return;
  }
  const seat = textOf(args.seat);
  exchange.attachedSeat = seat;
  const ack: JsonObject = { attached: true, seat, writeEnc: exchange.writeEncodings };
  const grid = gridOf(args.viewport);
  exchange.attaches.push(grid);
  exchange.attachRequests.push(args);
  if (grid === undefined) {
    exchange.reply({ ok: true, result: ack });
  } else {
    exchange.reply({
      ok: true,
      result: { ...ack, viewport: { ...grid, canonicalCols: grid.cols, canonicalRows: grid.rows } },
    });
  }
  if (grid === undefined && args.inputModes === true && exchange.options.inputModeSeed !== undefined) {
    exchange.reply({ type: "event", event: "output", seat, data: exchange.options.inputModeSeed });
  }
  exchange.markAttached();
}

function answerResize(args: JsonObject, exchange: Exchange): void {
  const resize: RecordedResize = {
    cols: Number(args.cols),
    rows: Number(args.rows),
    isViewport: args.viewport === true,
  };
  exchange.resizes.push(resize);
  if (exchange.options.answerResize === undefined) {
    exchange.reply(ACCEPTED);
  } else {
    exchange.reply(exchange.options.answerResize(resize));
  }
}

function answerWrite(args: JsonObject, exchange: Exchange): void {
  const write: RecordedWrite = {
    bytes: textOf(args.bytes),
    encoding: encodingOf(args.enc),
  };
  exchange.writes.push(write);
  if (exchange.options.answerWrite === undefined) {
    exchange.reply(ACCEPTED);
  } else {
    exchange.reply(exchange.options.answerWrite(write));
  }
}

function answerRequest(request: JsonObject, exchange: Exchange): void {
  if (typeof request.token === "string") {
    answerHello(exchange);
    return;
  }
  const args = fieldsOf(request.args);
  const answer = exchange.options.answers?.[textOf(request.verb)];
  if (answer !== undefined) {
    exchange.reply({ ok: true, result: answer });
    return;
  }
  switch (request.verb) {
    case "attach":
    case "watch":
      answerAttach(args, exchange);
      return;
    case "resize":
    case "watchResize":
      answerResize(args, exchange);
      return;
    case "write":
      answerWrite(args, exchange);
      return;
    case "readScreen":
      exchange.reply({ ok: true, result: { frame: "", hash: "ready" } });
      return;
    default:
      exchange.reply({
        ok: false,
        error: "MALFORMED",
        reason: `the stand-in daemon has no ${textOf(request.verb)}`,
      });
  }
}

/** The text a write frame's `bytes` carries, decoded from base64 when the frame says so. */
function carriedText(write: RecordedWrite): string {
  if (write.encoding === "base64") {
    return atob(write.bytes);
  }
  return write.bytes;
}

interface StandInOutputOptions {
  readonly viewportInput?: ViewportInput;
  readonly viewportPaint?: ViewportPaintPhase;
}

function outputFields(chunk: string, options: StandInOutputOptions | undefined): JsonObject {
  let frame: JsonObject = { event: "output", data: chunk };
  if (options?.viewportInput !== undefined) {
    frame = { ...frame, viewportInput: { ...options.viewportInput } };
  }
  if (options?.viewportPaint !== undefined) {
    frame = { ...frame, viewportPaint: options.viewportPaint };
  }
  return frame;
}

export interface RecordedWrite {
  readonly bytes: string;
  readonly encoding: string | undefined;
}

export interface RecordedResize {
  readonly cols: number;
  readonly rows: number;
  readonly isViewport: boolean;
}

export interface StandInDaemonOptions {
  onClose?(): void;
  /** The `writeEnc` the hello and the attach acknowledgement advertise. */
  readonly writeEncodings?: readonly string[];
  /** Generated seed offered only to a frontend that explicitly requests input modes. */
  readonly inputModeSeed?: string;
  /** The reply to each write, which may come late. Left out, every write is accepted at once. */
  answerWrite?(write: RecordedWrite): JsonValue | Promise<JsonValue>;
  /** The reply to each resize, which may come late. Left out, every resize is accepted at once. */
  answerResize?(resize: RecordedResize): JsonValue | Promise<JsonValue>;
  /** The refusal each `attach` or `watch` gets, or undefined to accept it. Left out, every one is accepted. */
  refuseAttach?(): { readonly error: string; readonly reason: string } | undefined;
  /** Results by verb, such as `seatInfo`'s or `readScreen`'s. A verb left out answers as the stand-in otherwise does. */
  readonly answers?: Readonly<Record<string, JsonValue>>;
}

export interface StandInDaemon {
  readonly socketPath: string;
  /** The viewport each attach asked for, or undefined for a `--raw` one. */
  readonly attaches: Array<{ readonly cols: number; readonly rows: number } | undefined>;
  /** Exact wire arguments, including optional fields an older daemon would ignore. */
  readonly attachRequests: JsonObject[];
  readonly writes: RecordedWrite[];
  readonly resizes: RecordedResize[];
  /** Resolves once a client has attached. */
  attached(): Promise<void>;
  /** Output from the attached seat, or from another seat the connection was never told about. */
  output(chunk: string, seat?: string, options?: StandInOutputOptions): void;
  exit(): void;
  /** The payload-free exit a daemon sends when it drops a viewport stream the seat outlives. */
  streamEnded(): void;
  diverged(): void;
  /** A frame no client can read: a body that parses to `null`. */
  sendMalformed(): void;
  /**
   * Bytes the socket has not taken yet, as the daemon's outbound queue holds them. They pile up only
   * while the client is not reading.
   */
  readonly unsentBytes: number;
  /** Ends the connection from the daemon's side, as a restart or an idle lease does. */
  drop(): void;
  stop(): void;
}

/** The bytes a write frame stands for, read back as the daemon's `write` verb reads them. */
export function bytesOfWrite(write: RecordedWrite): Uint8Array {
  if (write.encoding === undefined) {
    return new TextEncoder().encode(write.bytes);
  }
  return Uint8Array.from(carriedText(write), (unit) => unit.charCodeAt(0) % BYTE_VALUES);
}

/** The text the seat was sent: every write's bytes joined before they are decoded, so a character may span two. */
export function inputOf(daemon: StandInDaemon): string {
  return new TextDecoder().decode(
    Uint8Array.from(daemon.writes.flatMap((write) => Array.from(bytesOfWrite(write)))),
  );
}

export function startStandInDaemon(socketPath: string, options: StandInDaemonOptions = {}): StandInDaemon {
  const outbound = createOutbound();
  const attachment = Promise.withResolvers<void>();
  const recording: Recording = { attaches: [], attachRequests: [], writes: [], resizes: [] };
  const exchange: Exchange = {
    ...recording,
    options,
    writeEncodings: [...(options.writeEncodings ?? DEFAULT_WRITE_ENCODINGS)],
    attachedSeat: undefined,
    reply: createReplier(outbound),
    markAttached: attachment.resolve,
  };
  const decoder = new FrameDecoder();
  const server = Bun.listen({
    unix: socketPath,
    socket: {
      binaryType: "uint8array",
      open(socket: Bun.Socket<undefined>): void {
        outbound.adopt(socket);
      },
      close: (): void => options.onClose?.(),
      drain(): void {
        outbound.flush();
      },
      data(_socket: Bun.Socket<undefined>, chunk: Uint8Array): void {
        for (const frame of decoder.push(chunk).frames) {
          if (frame.kind === "payload" && typeof frame.payload === "object" && frame.payload !== null) {
            answerRequest(fieldsOf(frame.payload), exchange);
          }
        }
      },
    },
  });
  const event = (fields: JsonObject, seat: string | undefined): void => {
    if (seat !== undefined) {
      outbound.sendPayload({ type: "event", seat, ...fields });
    }
  };
  return {
    socketPath,
    ...recording,
    attached: (): Promise<void> => attachment.promise,
    output(chunk: string, seat?: string, paint?: StandInOutputOptions): void {
      event(outputFields(chunk, paint), seat ?? exchange.attachedSeat);
    },
    exit(): void {
      event({ event: "exit", exitCode: 0, signal: 0 }, exchange.attachedSeat);
    },
    streamEnded(): void {
      event({ event: "exit" }, exchange.attachedSeat);
    },
    diverged(): void {
      event({ event: "diverged" }, exchange.attachedSeat);
    },
    sendMalformed(): void {
      outbound.sendBytes(Uint8Array.of(0, 0, 0, NULL_BODY.length, ...NULL_BODY));
    },
    get unsentBytes(): number {
      return outbound.unsentBytes();
    },
    drop(): void {
      outbound.end();
    },
    stop(): void {
      server.stop(true);
    },
  };
}
