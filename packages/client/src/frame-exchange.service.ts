import { type DecodedFrame, encodeFrame } from "@seatd/protocol/frame-codec";
import { readInboundFrame } from "@seatd/protocol/inbound-frame";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { ResponseFrame } from "@seatd/protocol/messages.types";
import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import {
  type ClientFailure,
  closedFailure,
  protocolFailure,
  refusedFailure,
  transportFailure,
} from "./client-failure.ts";
import type { EventQueue } from "./event-queue.ts";
import type { ClientEvent, LocalViewport } from "./seatd-client.types.ts";
import type { SocketTransport } from "./socket-transport.ts";

/** The milliseconds in a second, for the waits a failure's text reports in seconds. */
const MILLISECONDS_PER_SECOND = 1000;

type ResponseResolver = (outcome: Result<ResponseFrame, ClientFailure>) => void;

/**
 * Writes one frame. The failure that keeps it from going: the connection already failed or is closed,
 * the request is too large for one frame, or the socket is gone. A request too large never leaves the
 * client, so it is refused here with `MALFORMED`, the code the daemon gives a frame it cannot take.
 */
function writeRequest(state: ConnectionState, frame: JsonObject): ClientFailure | undefined {
  if (state.failure !== undefined) {
    return state.failure;
  }
  const active = state.transport;
  if (active === undefined || !active.isOpen) {
    return closedFailure("the connection is closed");
  }
  const encoded = encodeFrame(frame);
  if (!encoded.ok) {
    const { byteLength, maxByteLength } = encoded.error;
    return refusedFailure(
      "MALFORMED",
      `request too large: it takes ${byteLength} bytes, at most ${maxByteLength} fit in one frame`,
    );
  }
  if (!active.write(encoded.value)) {
    return transportFailure("the connection is gone");
  }
  return undefined;
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

/**
 * Joins the queue of callers waiting for a reply. Called in the same synchronous step as the write, so
 * the order calls were made in is the order their replies are claimed in.
 */
function awaitReply(
  state: ConnectionState,
  deadline: ExchangeOptions | undefined,
): Promise<Result<ResponseFrame, ClientFailure>> {
  return new Promise<Result<ResponseFrame, ClientFailure>>((resolve) => {
    let pendingDeadline: ReturnType<typeof setTimeout> | undefined;
    state.waitingForReply.push((outcome) => {
      clearTimeout(pendingDeadline);
      try {
        if (outcome.ok) {
          deadline?.onResponse?.(outcome.value);
        }
      } catch (error) {
        const failure = protocolFailure(`could not apply the ordered reply: ${errorMessageOf(error)}`);
        resolve(err(failure));
        abandon(state, failure);
        return;
      }
      resolve(outcome);
    });
    if (deadline !== undefined) {
      pendingDeadline = setTimeout(() => {
        abandon(
          state,
          transportFailure(
            `seatd did not answer ${deadline.label} within ${secondsText(deadline.milliseconds)}`,
          ),
        );
      }, deadline.milliseconds);
    }
  });
}

/** How long one reply may take, and what the failure says it was waiting for when the time runs out. */
export interface ExchangeOptions {
  readonly label: string;
  readonly milliseconds: number;
  /** Runs before the next decoded frame, including frames sharing the response's socket read. */
  onResponse?(response: ResponseFrame): void;
}

/** What the socket's handlers and the connection's calls share. */
export interface ConnectionState {
  /** The callers waiting for a reply, in request order: a reply is claimed by the first of them. */
  readonly waitingForReply: ResponseResolver[];
  readonly eventQueue: EventQueue<ClientEvent>;
  readonly replyTimeoutMs: number;
  transport: SocketTransport | undefined;
  failure: ClientFailure | undefined;
  readonly localViewports: Map<string, LocalViewport>;
}

/** A wait as a failure's text reports it: in seconds. */
export function secondsText(milliseconds: number): string {
  return `${milliseconds / MILLISECONDS_PER_SECOND} s`;
}

/** Answers every waiting call with the same failure and ends the event stream. */
export function failConnection(state: ConnectionState, reason: ClientFailure): void {
  state.failure ??= reason;
  while (state.waitingForReply.length > 0) {
    state.waitingForReply.shift()?.(err(reason));
  }
  state.eventQueue.end();
}

export function abandon(state: ConnectionState, reason: ClientFailure): void {
  failConnection(state, reason);
  state.transport?.close();
}

export function handleFrame(state: ConnectionState, frame: DecodedFrame): void {
  if (frame.kind === "malformed") {
    abandon(state, protocolFailure("seatd sent a malformed frame"));
    return;
  }
  const message = readInboundFrame(frame.payload);
  if (!message.ok) {
    abandon(state, protocolFailure(message.error.reason));
    return;
  }
  if (message.value.kind === "event") {
    let event: ClientEvent = message.value.event;
    const localViewport = state.localViewports.get(event.seat);
    if (localViewport !== undefined) {
      event = { ...event, localViewport };
    }
    state.eventQueue.push(event);
    return;
  }
  const resolve = state.waitingForReply.shift();
  if (resolve === undefined) {
    abandon(state, protocolFailure("seatd sent a reply no request was waiting for"));
    return;
  }
  resolve(ok(message.value.response));
}

/**
 * Writes one frame and waits for the reply that request order assigns to it. `deadline`, when given, is
 * how long the reply may take: when it passes, the connection is abandoned and every call waiting on it,
 * this one first, fails, because a reply that comes late could no longer be told from the next one's.
 */
export function exchange(
  state: ConnectionState,
  frame: JsonObject,
  deadline?: ExchangeOptions,
): Promise<Result<ResponseFrame, ClientFailure>> {
  const notSent = writeRequest(state, frame);
  if (notSent !== undefined) {
    return Promise.resolve(err(notSent));
  }
  return awaitReply(state, deadline);
}
