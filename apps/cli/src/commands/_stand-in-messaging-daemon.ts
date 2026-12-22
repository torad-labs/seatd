import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import { encodeFrame, FrameDecoder } from "@seatd/protocol/frame-codec";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";

/**
 * The stand-in daemon `sendMessage --wait` is run against: a few lines that answer the handshake and the one
 * verb the scenario needs, so the connection that drops is a connection the client actually held.
 */

/** The radix that writes a random number as letters and digits, for a socket's name. */
const BASE_36 = 36;

function hello(canWatch: boolean): JsonValue {
  const capabilities = ["fleet-messaging"];
  if (canWatch) {
    capabilities.push("delivery-state-wait");
  }
  return {
    ok: true,
    result: {
      authenticated: true,
      protocolVersion: 1,
      capabilities,
      writeEnc: ["latin1", "base64"],
    },
  };
}

function acceptedReply(): JsonValue {
  return { ok: true, result: { messageId: MESSAGE_ID, state: "queued" } };
}

interface DaemonScenario {
  readonly onStatusRead: Reaction;
  readonly statusAnswer: JsonValue | undefined;
  /** What the daemon answers a `sendMessage` with. Left out, the message is accepted as queued. */
  readonly acceptedAnswer: JsonValue | undefined;
}

interface DaemonLog {
  readonly verbs: string[];
  readonly sendMessageArgs: JsonObject[];
  statusReads: number;
}

function replyTo(socket: Bun.Socket<undefined>, payload: JsonValue): void {
  const encoded = encodeFrame(payload);
  if (encoded.ok) {
    socket.write(encoded.value);
  }
}

/** Whether the daemon hangs up on this status read instead of answering it. */
function hangsUpOn(input: { readonly onStatusRead: Reaction; readonly statusReads: number }): boolean {
  if (input.onStatusRead === "hang-up") {
    return true;
  }
  return input.onStatusRead === "answer-once-then-hang-up" && input.statusReads > 1;
}

/** What the daemon does with one request: shakes hands, accepts a message, or reacts to a status read. */
function answerRequest(input: {
  readonly request: JsonObject;
  readonly socket: Bun.Socket<undefined>;
  readonly scenario: DaemonScenario;
  readonly log: DaemonLog;
}): void {
  const { request, socket, scenario, log } = input;
  if (typeof request.token === "string") {
    replyTo(socket, hello(scenario.onStatusRead === "watch"));
    return;
  }
  if (request.verb === "sendMessage") {
    if (isJsonObjectValue(request.args)) {
      log.sendMessageArgs.push(request.args);
    }
    replyTo(socket, scenario.acceptedAnswer ?? acceptedReply());
    return;
  }
  if (request.verb !== "deliveryStatus") {
    return;
  }
  log.statusReads += 1;
  if (scenario.onStatusRead === "watch" && log.statusReads > 1) {
    const { args } = request;
    const row = scenario.statusAnswer;
    if (
      isJsonObjectValue(args) &&
      args.afterState === "actuated" &&
      typeof args.timeoutMs === "number" &&
      isJsonObjectValue(row) &&
      isJsonObjectValue(row.result)
    ) {
      replyTo(socket, { ok: true, result: { ...row.result, state: "confirmed" } });
    } else {
      socket.end();
    }
    return;
  }
  if (hangsUpOn({ onStatusRead: scenario.onStatusRead, statusReads: log.statusReads })) {
    socket.end();
    return;
  }
  replyTo(socket, scenario.statusAnswer ?? acceptedReply());
}

/** How the daemon meets each status read: answers it, hangs up on it, or answers the first and hangs up on the next. */
export type Reaction = "watch" | "answer" | "hang-up" | "answer-once-then-hang-up";

export interface Daemon {
  readonly socketPath: string;
  /** The verbs the daemon was asked for, in order. */
  readonly verbs: readonly string[];
  /** The arguments sent with each sendMessage verb. */
  readonly sendMessageArgs: readonly JsonObject[];
  stop(): void;
}

/** A daemon that accepts a message, then reacts to the status read the way the scenario says. */
export function startDaemon(scenario: DaemonScenario): Daemon {
  const log: DaemonLog = { verbs: [], sendMessageArgs: [], statusReads: 0 };
  const socketPath = `${Bun.env.TMPDIR ?? "/tmp"}/seatd-messaging-${Math.random().toString(BASE_36).slice(2)}.sock`;
  const decoder = new FrameDecoder();
  const server = Bun.listen({
    unix: socketPath,
    socket: {
      binaryType: "uint8array",
      data(socket: Bun.Socket<undefined>, chunk: Uint8Array): void {
        for (const frame of decoder.push(chunk).frames) {
          if (frame.kind === "payload" && isJsonObjectValue(frame.payload)) {
            const request = frame.payload;
            if (typeof request.verb === "string") {
              log.verbs.push(request.verb);
            }
            answerRequest({ request, socket, scenario, log });
          }
        }
      },
    },
  });
  return {
    socketPath,
    verbs: log.verbs,
    sendMessageArgs: log.sendMessageArgs,
    stop: () => server.stop(true),
  };
}

/** The id the daemon gives the message it accepts. */
export const MESSAGE_ID = "m-7f3a";
