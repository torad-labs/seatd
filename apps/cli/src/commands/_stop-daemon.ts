import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import { encodeFrame, FrameDecoder } from "@seatd/protocol/frame-codec";
import type { JsonValue } from "@seatd/protocol/json-value.types";

/*
 * The stand-in daemon `seatd stop` across a restart is tried against: a few lines on a real unix socket in a root of
 * the test's own, answering each handshake and each stop with the next answer the scenario lists, the way a quiesced
 * daemon and then the next one would, or holding a request as a wedged daemon does.
 */

const TOKEN_LENGTH = 64;
const SEAT = "builder-1";
const HELLO: JsonValue = {
  ok: true,
  result: {
    authenticated: true,
    protocolVersion: 1,
    capabilities: ["fleet-lifecycle"],
    writeEnc: ["latin1"],
  },
};
const QUIESCED: JsonValue = {
  ok: false,
  error: "BACKEND_DENIED",
  reason: "server is quiesced — not accepting new frames",
};
const STALE_TOKEN: JsonValue = { ok: false, error: "PRINCIPAL_DENIED", reason: "invalid or missing token" };
const KILLED: JsonValue = { ok: true, result: { killed: true } };
const UNKNOWN: JsonValue = { ok: false, error: "UNKNOWN_SEAT", reason: `unknown seat: ${SEAT}` };
/** The daemon closes the connection with the stop in hand instead of answering it, as one going away does. */
const CLOSE_CONNECTION = "close the connection";
/** The daemon takes the request and never answers it, as a wedged one does. */
const HOLD = "hold the request";

/** What the stand-in daemon answers, one per try: each handshake's, and each stop's. */
interface Answers {
  readonly handshakes?: JsonValue[];
  readonly stops: JsonValue[];
}

/** What one test made: its root folder and the daemon on it, if any, which `end` removes. */
interface Scene {
  readonly root: string;
  stopsAsked(): number;
  /** Settles once the daemon has taken a request and is holding it. Never, where no daemon does. */
  held(): Promise<void>;
  end(): void;
}

/** The answer to one request: the next handshake's to a token, the next stop's to a stop, nothing to the rest. */
function answerOf(request: JsonValue, answers: Answers): JsonValue | undefined {
  if (!isJsonObjectValue(request)) {
    return undefined;
  }
  if (typeof request.token === "string") {
    return answers.handshakes?.shift() ?? HELLO;
  }
  if (request.verb === "stop") {
    return answers.stops.shift() ?? HOLD;
  }
  return undefined;
}

function isStop(request: JsonValue): boolean {
  return isJsonObjectValue(request) && request.verb === "stop";
}

/** Tells everyone waiting for a held request that one is held. */
function wakeHeld(answer: JsonValue | undefined, waiters: (() => void)[]): void {
  if (answer !== HOLD) {
    return;
  }
  for (const wake of waiters.splice(0)) {
    wake();
  }
}

/** A daemon on the root's socket that answers each handshake and each stop with the next of its answers. */
function daemonAt(
  root: string,
  answers: Answers,
): { stopsAsked(): number; held(): Promise<void>; stop(): void } {
  const asked = { stops: 0 };
  const heldWaiters: (() => void)[] = [];
  const server = Bun.listen<FrameDecoder>({
    unix: `${root}/seatd.sock`,
    socket: {
      binaryType: "uint8array",
      open(socket: Bun.Socket<FrameDecoder>): void {
        socket.data = new FrameDecoder();
      },
      data(socket: Bun.Socket<FrameDecoder>, chunk: Uint8Array): void {
        const payloads = socket.data.push(chunk).frames.flatMap((frame) => {
          if (frame.kind === "payload") {
            return [frame.payload];
          }
          return [];
        });
        for (const request of payloads) {
          const answer = answerOf(request, answers);
          if (isStop(request)) {
            asked.stops += 1;
          }
          wakeHeld(answer, heldWaiters);
          if (answer === CLOSE_CONNECTION) {
            socket.end();
            return;
          }
          const encoded = encodeFrame(answer ?? null);
          if (answer !== undefined && answer !== HOLD && encoded.ok) {
            socket.write(encoded.value);
          }
        }
      },
    },
  });
  return {
    stopsAsked: (): number => asked.stops,
    held: (): Promise<void> =>
      new Promise<void>((wake: () => void): void => {
        heldWaiters.push(wake);
      }),
    stop: (): void => server.stop(true),
  };
}

/**
 * A root folder of the test's own, with a host token in it when `hasToken`, and, when `answers` are given, a
 * daemon on its socket. Integration tests run side by side, so each test ends its own scene.
 */
async function sceneOf(input: { readonly hasToken: boolean; readonly answers?: Answers }): Promise<Scene> {
  const made = Bun.spawnSync(["mktemp", "-d", "/tmp/seatd-stop-restart.XXXXXX"]);
  if (made.exitCode !== 0) {
    throw new Error(made.stderr.toString());
  }
  const root = made.stdout.toString().trim();
  const removeRoot = (): void => {
    Bun.spawnSync(["rm", "-rf", "--", root]);
  };
  if (input.hasToken) {
    await Bun.write(`${root}/host.token`, "a".repeat(TOKEN_LENGTH));
  }
  if (input.answers === undefined) {
    const never = (): Promise<void> => new Promise<void>((): void => undefined);
    return { root, stopsAsked: (): number => 0, held: never, end: removeRoot };
  }
  const daemon = daemonAt(root, input.answers);
  return {
    root,
    stopsAsked: (): number => daemon.stopsAsked(),
    held: (): Promise<void> => daemon.held(),
    end: (): void => {
      daemon.stop();
      removeRoot();
    },
  };
}

export type { Answers, Scene };
export { CLOSE_CONNECTION, HOLD, KILLED, QUIESCED, SEAT, STALE_TOKEN, sceneOf, UNKNOWN };
