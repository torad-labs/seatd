import { FrameDecoder } from "@seatd/protocol/frame-codec";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import {
  createOutbound,
  createReplier,
  type Outbound,
  requestOf,
  textOf,
} from "../session/_stand-in-wire.ts";

/*
 * A stand-in daemon for `seatd top`, on a real unix socket in a root of the test's own. It answers the verbs a test
 * gives it, each connection's in the order asked, and refuses every other as an unknown seat.
 */

const TOKEN_LENGTH = 64;

interface Connection {
  readonly decoder: FrameDecoder;
  readonly outbound: Outbound;
  reply(outcome: JsonValue | Promise<JsonValue>): void;
}

interface TopDaemon {
  readonly root: string;
  /** Every verb asked, on every connection, in order. */
  readonly asked: readonly string[];
  end(): void;
}

async function startTopDaemon(
  answers: ReadonlyMap<string, () => JsonValue | Promise<JsonValue>>,
): Promise<TopDaemon> {
  const root = `${Bun.env.TMPDIR ?? "/tmp"}/seatd-top-${crypto.randomUUID()}`;
  await Bun.write(`${root}/host.token`, "a".repeat(TOKEN_LENGTH));
  const asked: string[] = [];
  const answerTo = (request: JsonObject): JsonValue | Promise<JsonValue> => {
    if (typeof request.token === "string") {
      const result = {
        authenticated: true,
        protocolVersion: 1,
        capabilities: ["fleet-status"],
        writeEnc: ["latin1"],
      };
      return { ok: true, result };
    }
    const verb = textOf(request.verb);
    asked.push(verb);
    return answers.get(verb)?.() ?? { ok: false, error: "UNKNOWN_SEAT", reason: "unknown seat" };
  };
  const server = Bun.listen<Connection>({
    unix: `${root}/seatd.sock`,
    socket: {
      binaryType: "uint8array",
      open(socket: Bun.Socket<Connection>): void {
        const outbound = createOutbound();
        outbound.adopt(socket);
        socket.data = { decoder: new FrameDecoder(), outbound, reply: createReplier(outbound) };
      },
      data(socket: Bun.Socket<Connection>, chunk: Uint8Array): void {
        for (const frame of socket.data.decoder.push(chunk).frames) {
          if (frame.kind === "payload") {
            socket.data.reply(answerTo(requestOf(frame.payload)));
          }
        }
      },
      drain(socket: Bun.Socket<Connection>): void {
        socket.data.outbound.flush();
      },
    },
  });
  return {
    root,
    asked,
    end: (): void => {
      server.stop(true);
      Bun.spawnSync(["rm", "-rf", "--", root]);
    },
  };
}

export type { TopDaemon };
export { startTopDaemon };
