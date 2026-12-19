import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import { encodeFrame, FrameDecoder } from "@seatd/protocol/frame-codec";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import {
  PIPE_PEER_SOCKET_CAPABILITY,
  PIPE_SWAP_REPORTS_CAPABILITY,
  parsePipeReport,
} from "@seatd/protocol/verb-pipe-seat";
import { HOST_TOKEN } from "./_pipe-stand-in.ts";

/*
 * A seatd for `seatd-pipe`'s tests that answers each request as the test says, by the verb it heard: with an answer,
 * with `hold`, leaving it unanswered as a stalled daemon does, or with `close`, dropping the connection as a daemon
 * that stops does. Each verb is named as it came: a report by its event (`pipeReport:started`), a registration again
 * as `pipeSpawn:adopt`. It speaks protocol 1 on a real unix socket in a root of its own, with a host token in it.
 */

type Answer = JsonValue | "hold" | "close";

interface ScriptedDaemon {
  readonly root: string;
  /** The verbs the daemon was sent, in the order they came. */
  readonly heard: string[];
  end(): void;
}

function helloOf(hasSwapReports: boolean): JsonValue {
  const capabilities = ["pipe-seats", "token-identify", "pipe-input", PIPE_PEER_SOCKET_CAPABILITY];
  if (hasSwapReports) {
    capabilities.push(PIPE_SWAP_REPORTS_CAPABILITY);
  }
  return {
    ok: true,
    result: { authenticated: true, protocolVersion: 1, capabilities, writeEnc: ["latin1"] },
  };
}

/** The verb a request names, as the daemon heard it; undefined for the hello, which names none. */
function verbHeard(payload: JsonValue): string | undefined {
  if (!isJsonObjectValue(payload) || typeof payload.verb !== "string") {
    return undefined;
  }
  const { args } = payload;
  if (!isJsonObjectValue(args)) {
    return payload.verb;
  }
  if (payload.verb === "pipeReport") {
    const report = parsePipeReport(args);
    if (report.ok) {
      return `pipeReport:${report.value.event.kind}`;
    }
  }
  if (payload.verb === "pipeSpawn" && args.adopt !== undefined) {
    return "pipeSpawn:adopt";
  }
  return payload.verb;
}

function reply(socket: Bun.Socket<FrameDecoder>, answer: Answer): void {
  if (answer === "hold") {
    return;
  }
  if (answer === "close") {
    socket.end();
    return;
  }
  const encoded = encodeFrame(answer);
  if (encoded.ok) {
    socket.write(encoded.value);
  }
}

/** A daemon on its root's socket that answers each request by `answerOf`, the verbs it heard so far before it. */
async function scriptedDaemon(
  answerOf: (verb: string, heard: readonly string[], payload: JsonValue) => Answer,
  options: { readonly hasSwapReports?: boolean } = {},
): Promise<ScriptedDaemon> {
  const root = Bun.spawnSync(["mktemp", "-d", "/tmp/seatd-pipe-scripted.XXXXXX"]).stdout.toString().trim();
  await Bun.write(`${root}/host.token`, HOST_TOKEN);
  const heard: string[] = [];
  const answerTo = (payload: JsonValue): Answer => {
    const verb = verbHeard(payload);
    if (verb === undefined) {
      return helloOf(options.hasSwapReports !== false);
    }
    const before = [...heard];
    heard.push(verb);
    return answerOf(verb, before, payload);
  };
  const server = Bun.listen<FrameDecoder>({
    unix: `${root}/seatd.sock`,
    socket: {
      binaryType: "uint8array",
      open(socket: Bun.Socket<FrameDecoder>): void {
        socket.data = new FrameDecoder();
      },
      data(socket: Bun.Socket<FrameDecoder>, chunk: Uint8Array): void {
        for (const frame of socket.data.push(chunk).frames) {
          if (frame.kind === "payload") {
            reply(socket, answerTo(frame.payload));
          }
        }
      },
    },
  });
  return {
    root,
    heard,
    end: (): void => {
      server.stop(true);
      Bun.spawnSync(["rm", "-rf", "--", root]);
    },
  };
}

export type { Answer, ScriptedDaemon };
export { scriptedDaemon };
