import { encodeProgramFrame, ProgramMessageReader } from "@seatd/client/program-frames";
import { encodeFrame, FrameDecoder } from "@seatd/protocol/frame-codec";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { PROGRAM_PREFACE } from "@seatd/protocol/limits";
import { requestOf, textOf } from "../session/_stand-in-wire.ts";

/*
 * A stand-in daemon that hosts programs, on a real unix socket in a root of the test's own: one live seat, `api`, and
 * a program channel that answers each request with the next answer the test lists, or closes the connection on it.
 */

const TOKEN_LENGTH = 64;
const SEAT = "api";
/** The program channel closes with the request in hand, as a daemon going away does. */
const DISCONNECT = "disconnect";
const HELLO: JsonObject = {
  authenticated: true,
  protocolVersion: 1,
  capabilities: ["fleet-lifecycle", "program-control-v1"],
  writeEnc: ["latin1"],
};

interface ProgramDaemon {
  readonly root: string;
  /** The program actions asked, in order. */
  readonly actions: readonly string[];
  end(): void;
}

interface Connection {
  readonly frames: FrameDecoder;
  /** Set once the connection's first byte says it is a program channel. */
  program: ProgramMessageReader | undefined;
}

function roster(...ids: readonly string[]): JsonValue {
  return { ok: true, reply: [...ids] };
}

/** The daemon's answer on its seat channel, where every stop meets a name no seat has. */
function seatAnswer(request: JsonObject): JsonValue {
  if (typeof request.token === "string") {
    return { ok: true, result: HELLO };
  }
  switch (request.verb) {
    case "whoami":
      return { ok: true, result: { seat: "host" } };
    case "list":
      return { ok: true, result: { seats: [{ seat: SEAT, pid: 1 }] } };
    default:
      return { ok: false, error: "UNKNOWN_SEAT", reason: "unknown seat" };
  }
}

function answerSeats(socket: Bun.Socket<Connection>, bytes: Uint8Array): void {
  for (const frame of socket.data.frames.push(bytes).frames) {
    if (frame.kind === "payload") {
      const encoded = encodeFrame(seatAnswer(requestOf(frame.payload)));
      if (encoded.ok) {
        socket.write(encoded.value);
      }
    }
  }
}

async function startProgramDaemon(answers: JsonValue[]): Promise<ProgramDaemon> {
  const root = `${Bun.env.TMPDIR ?? "/tmp"}/seatd-programs-${crypto.randomUUID()}`;
  await Bun.write(`${root}/host.token`, "a".repeat(TOKEN_LENGTH));
  const actions: string[] = [];
  const answerProgram = (socket: Bun.Socket<Connection>, request: JsonObject): void => {
    actions.push(textOf(request.action));
    const answer = answers.shift() ?? DISCONNECT;
    if (answer === DISCONNECT) {
      socket.end();
      return;
    }
    socket.write(encodeProgramFrame(answer));
  };
  const server = Bun.listen<Connection>({
    unix: `${root}/seatd.sock`,
    socket: {
      binaryType: "uint8array",
      open(socket: Bun.Socket<Connection>): void {
        socket.data = { frames: new FrameDecoder(), program: undefined };
      },
      data(socket: Bun.Socket<Connection>, chunk: Uint8Array): void {
        let bytes = chunk;
        if (chunk[0] === PROGRAM_PREFACE && socket.data.program === undefined) {
          socket.data.program = new ProgramMessageReader();
          bytes = chunk.subarray(1);
        }
        if (socket.data.program === undefined) {
          answerSeats(socket, bytes);
          return;
        }
        const request = socket.data.program.read(bytes);
        if (request !== undefined) {
          answerProgram(socket, requestOf(request));
        }
      },
    },
  });
  return {
    root,
    actions,
    end: (): void => {
      server.stop(true);
      Bun.spawnSync(["rm", "-rf", "--", root]);
    },
  };
}

export { DISCONNECT, roster, SEAT, startProgramDaemon };
