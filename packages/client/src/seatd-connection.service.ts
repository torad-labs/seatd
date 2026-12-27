import { ISOLATED_SEATS_CAPABILITY } from "@seatd/protocol/capabilities";
import { buildTokenFrame, buildVerbFrame } from "@seatd/protocol/frame-builders";
import type { DecodedFrame } from "@seatd/protocol/frame-codec";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import type { HelloMessage, ResponseFrame } from "@seatd/protocol/messages.types";
import { err, ok, type ParseResult, type Result } from "@seatd/protocol/protocol-result";
import { readResizeResult } from "@seatd/protocol/verb-results-seat-input";
import { otherHelloVersion, readHelloResult } from "@seatd/protocol/verb-results-streams";
import type { VerbName, VerbResultMap } from "@seatd/protocol/verb-set.types";
import { VERB_TABLE } from "@seatd/protocol/verbs";
import {
  type ClientFailure,
  closedFailure,
  type HelloMismatch,
  helloFailure,
  protocolFailure,
  refusedFailure,
  transportFailure,
} from "./client-failure.ts";
import { EventQueue } from "./event-queue.ts";
import {
  abandon,
  CLIENT_EVENT_LIMITS,
  type ConnectionState,
  exchange,
  failConnection,
  handleFrame,
  secondsText,
} from "./frame-exchange.service.ts";
import { withOptIns } from "./opt-ins.policy.ts";
import type { ClientEvent } from "./seatd-client.types.ts";
import { openSocketTransport, type SocketTransport } from "./socket-transport.ts";

/** What a handshake that went through leaves: the open socket and the daemon's hello. */
interface Greeting {
  readonly socket: SocketTransport;
  readonly hello: HelloMessage;
}

/** Sends one verb and reads its reply with `read`: a refusal and a reply `read` cannot take are failures. */
async function sendVerbReadBy<Value>(
  state: ConnectionState,
  verb: string,
  request: VerbRead<Value>,
): Promise<Result<Value, ClientFailure>> {
  const reply = await exchange(state, buildVerbFrame(verb, request.args), {
    label: `the ${verb} request`,
    milliseconds: state.replyTimeoutMs,
    onResponse(response: ResponseFrame): void {
      if (
        request.localViewportGeneration !== undefined &&
        typeof request.args?.seat === "string" &&
        typeof request.args.cols === "number" &&
        typeof request.args.rows === "number" &&
        response.ok &&
        readResizeResult(response.result).ok
      ) {
        state.localViewports.set(request.args.seat, {
          generation: request.localViewportGeneration,
          cols: request.args.cols,
          rows: request.args.rows,
        });
      }
    },
  });
  if (!reply.ok) {
    return err(reply.error);
  }
  if (!reply.value.ok) {
    return err(refusedFailure(reply.value.error, reply.value.reason, { ended: reply.value.ended }));
  }
  const read = request.read(reply.value.result);
  if (!read.ok) {
    return err(protocolFailure(read.error.reason));
  }
  return ok(read.value);
}

/** How a hello this build refused differs from seatd's: another protocol version, or another program's reply. */
function helloMismatchOf(result: JsonValue): HelloMismatch {
  const protocolVersion = otherHelloVersion(result);
  if (protocolVersion === undefined) {
    return { kind: "notSeatd" };
  }
  return { kind: "otherVersion", protocolVersion };
}

/** Presents the token and reads the hello the daemon answers with, on the socket just opened. */
async function presentToken(
  state: ConnectionState,
  socket: SocketTransport,
  token: string,
  launcherKey: string | undefined,
): Promise<Result<Greeting, ClientFailure>> {
  const tokenReply = await exchange(state, {
    ...buildTokenFrame(token),
    ...(launcherKey !== undefined && { launcherKey }),
  });
  if (!tokenReply.ok) {
    return err(tokenReply.error);
  }
  if (!tokenReply.value.ok) {
    return err(refusedFailure(tokenReply.value.error, tokenReply.value.reason));
  }
  const hello = readHelloResult(tokenReply.value.result);
  if (!hello.ok) {
    return err(helloFailure(hello.error.reason, helloMismatchOf(tokenReply.value.result)));
  }
  return ok({ socket, hello: hello.value });
}

/** Connects, presents the token, and reads the hello the daemon answers with. */
async function handshake(
  state: ConnectionState,
  options: ConnectionOptions,
): Promise<Result<Greeting, ClientFailure>> {
  const opened = await openSocketTransport({
    socketPath: options.socketPath,
    onFrame: (frame: DecodedFrame): void => {
      handleFrame(state, frame);
    },
    onClose: (reason: string): void => {
      failConnection(state, transportFailure(reason));
    },
  });
  if (!opened.ok) {
    return err(opened.error);
  }
  state.transport = opened.value;
  // The handshake's time may have run out while the socket was still connecting.
  if (state.failure !== undefined) {
    opened.value.close();
    return err(state.failure);
  }
  return presentToken(state, opened.value, options.token, options.launcherKey);
}

/** The handshake, held to its time: a daemon that does not answer in time is a transport failure. */
async function handshakeWithin(
  state: ConnectionState,
  options: ConnectionOptions,
): Promise<Result<Greeting, ClientFailure>> {
  const timeoutMs = options.handshakeTimeoutMs;
  let pendingTimeout: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<Result<never, ClientFailure>>((resolve) => {
    pendingTimeout = setTimeout(() => {
      resolve(err(transportFailure(`seatd did not answer the handshake within ${secondsText(timeoutMs)}`)));
    }, timeoutMs);
  });
  const greeted = await Promise.race([handshake(state, options), timedOut]);
  clearTimeout(pendingTimeout);
  return greeted;
}

function connectionOf(state: ConnectionState, greeting: Greeting): SeatdConnection {
  const { socket, hello } = greeting;
  function guarded<Value>(verb: string, request: VerbRead<Value>): Promise<Result<Value, ClientFailure>> {
    if (
      ["spawnIsolated", "isolationStatus", "isolationReconcile"].includes(verb) &&
      !hello.capabilities.includes(ISOLATED_SEATS_CAPABILITY)
    ) {
      return Promise.resolve(
        err(refusedFailure("BACKEND_DENIED", `daemon does not advertise ${ISOLATED_SEATS_CAPABILITY}`)),
      );
    }
    return sendVerbReadBy(state, verb, request);
  }
  return {
    hello,
    get isOpen(): boolean {
      return state.failure === undefined && socket.isOpen;
    },
    get failure(): ClientFailure | undefined {
      return state.failure;
    },
    sendVerb<Name extends VerbName>(
      verb: Name,
      args?: JsonObject,
    ): Promise<Result<VerbResultMap[Name], ClientFailure>> {
      return guarded(verb, {
        args: withOptIns(args, {
          advertised: hello.capabilities,
          added: VERB_TABLE[verb].addedCapabilities ?? [],
        }),
        read: VERB_TABLE[verb].readResult,
      });
    },
    sendVerbReadBy<Value>(verb: string, request: VerbRead<Value>): Promise<Result<Value, ClientFailure>> {
      return guarded(verb, request);
    },
    events(): AsyncGenerator<ClientEvent, void, void> {
      return state.eventQueue.events();
    },
    pauseReads(): void {
      socket.pauseReads();
    },
    resumeReads(): void {
      socket.resumeReads();
    },
    close(): void {
      failConnection(state, closedFailure("the client was closed"));
      socket.close();
    },
  };
}

/** How a verb's reply is read: `args` is what the verb is sent with, `read` takes the reply's result. */
export interface VerbRead<Value> {
  readonly args: JsonObject | undefined;
  read(result: JsonValue): ParseResult<Value>;
  readonly localViewportGeneration?: number | undefined;
}

/** What the daemon is asked for at connect time: where it listens, the token, and how long each wait may take. */
export interface ConnectionOptions {
  /** Ends a dedicated call while its socket is opening or waiting for hello. */
  readonly signal?: AbortSignal;
  onClosed?(): void;
  readonly launcherKey?: string | undefined;
  readonly socketPath: string;
  readonly token: string;
  readonly handshakeTimeoutMs: number;
  readonly replyTimeoutMs: number;
}

/**
 * The daemon's side of one connection, with no verb in it yet: the hello, the verbs' replies in
 * request order, and the event stream. The verbs themselves are the client's.
 */
export interface SeatdConnection {
  /** What the daemon said when it accepted the token. */
  readonly hello: HelloMessage;
  readonly isOpen: boolean;
  /** Why the connection ended, once it has. The first cause is kept. Undefined while it is open. */
  readonly failure: ClientFailure | undefined;
  /**
   * Sends a core verb and reads its reply with the reader that matches it. Each opt-in the verb's spec
   * names and the hello offers is sent as `true`, unless `args` sets it.
   */
  sendVerb<Name extends VerbName>(
    verb: Name,
    args?: JsonObject,
  ): Promise<Result<VerbResultMap[Name], ClientFailure>>;
  /** Sends any verb and reads its reply with `request.read`. */
  sendVerbReadBy<Value>(verb: string, request: VerbRead<Value>): Promise<Result<Value, ClientFailure>>;
  events(): AsyncGenerator<ClientEvent, void, void>;
  pauseReads(): void;
  resumeReads(): void;
  close(): void;
}

/**
 * Connects, sends the token, and returns the connection once the daemon has answered with its hello.
 * A refused token comes back as a failure rather than a connection that cannot be used. The whole
 * handshake is bounded: a daemon that does not answer in time is a transport failure, and the
 * connection is closed so its late answer is never read.
 */
export async function openSeatdConnection(
  options: ConnectionOptions,
): Promise<Result<SeatdConnection, ClientFailure>> {
  const state: ConnectionState = {
    waitingForReply: [],
    onClosed: options.onClosed,
    eventQueue: new EventQueue<ClientEvent>(CLIENT_EVENT_LIMITS),
    replyTimeoutMs: options.replyTimeoutMs,
    transport: undefined,
    failure: undefined,
    localViewports: new Map(),
  };
  const cancelled = closedFailure("the client cancelled the connection before dispatch");
  if (options.signal?.aborted === true) {
    return err(cancelled);
  }
  const cancel = (): void => abandon(state, cancelled);
  options.signal?.addEventListener("abort", cancel, { once: true });
  const greeted = await handshakeWithin(state, options);
  options.signal?.removeEventListener("abort", cancel);
  if (!greeted.ok) {
    // Closes the socket, now or as soon as a connect still under way completes, and answers the token's
    // request if it is still waiting, so nothing the daemon sends later is read.
    abandon(state, greeted.error);
    return err(greeted.error);
  }
  return ok(connectionOf(state, greeted.value));
}
