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
import type { EventQueue, EventQueueLimits } from "./event-queue.ts";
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

/** Bytes in a mebibyte, the unit the overload failure reports weight in. */
const BYTES_PER_MEBIBYTE: number = 1_048_576;

/** What an event costs besides its text: the object, its seat name, and the queue's own record. */
const EVENT_BASE_WEIGHT = 256;

/** The bytes a JavaScript string character may take. */
const STRING_CHARACTER_WEIGHT = 2;

/** Most events a connection holds for a consumer that is not reading. */
const MAX_HELD_EVENTS = 8192;

/** Most memory, in estimated bytes, those events may take: 16 MiB. */
const MAX_HELD_MEBIBYTES = 16;
const MAX_HELD_WEIGHT: number = MAX_HELD_MEBIBYTES * BYTES_PER_MEBIBYTE;

/** What the failure says when the consumer let events pile up past what a connection holds. */
function overloadFailure(): ClientFailure {
  return transportFailure(
    `overloaded: the events were not read fast enough, and more than ${MAX_HELD_EVENTS} events or ${MAX_HELD_MEBIBYTES} MiB were waiting; the connection was closed so no event is skipped silently`,
  );
}

/** What holding a number, a boolean or a null costs: a value slot in the parsed object. */
const SCALAR_WEIGHT = 8;

/** What holding an object or an array costs besides what is in it. */
const CONTAINER_WEIGHT = 32;

/** What a text costs to hold in memory, in bytes: its characters, or the object's key that names it. */
function textWeightOf(text: string): number {
  return STRING_CHARACTER_WEIGHT * text.length;
}

/**
 * An estimate of what holding `event` costs, read off every field it carries: the seat's name, the
 * output text, an exit's labels and omitted names, the viewport metadata, whatever a field holds. Nothing
 * is serialized again, and a field this build does not know yet is still counted, because the walk reads
 * the event itself and not a list of its fields.
 */
function eventWeightOf(event: ClientEvent): number {
  let weight = EVENT_BASE_WEIGHT;
  const pending: unknown[] = [event];
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value === "string") {
      weight += textWeightOf(value);
    } else if (typeof value === "object" && value !== null) {
      weight += CONTAINER_WEIGHT;
      for (const [key, inner] of Object.entries(value)) {
        weight += textWeightOf(key);
        pending.push(inner);
      }
    } else {
      weight += SCALAR_WEIGHT;
    }
  }
  return weight;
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
  /** The public client's other calls share its lifetime, never its reply queue. */
  readonly onClosed?: (() => void) | undefined;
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
  state.onClosed?.();
}

export function abandon(state: ConnectionState, reason: ClientFailure): void {
  failConnection(state, reason);
  state.transport?.close();
}

/**
 * What a connection holds for a consumer that is not reading: 8192 events or 16 MiB, whichever comes
 * first. The weight of an event is an estimate of its memory, not its bytes on the wire.
 */
export const CLIENT_EVENT_LIMITS: EventQueueLimits = {
  maxEvents: MAX_HELD_EVENTS,
  maxWeight: MAX_HELD_WEIGHT,
};

export function handleFrame(state: ConnectionState, frame: DecodedFrame): void {
  if (state.failure !== undefined) {
    return;
  }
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
    if (state.eventQueue.push(event, eventWeightOf(event)) === "overflow") {
      abandon(state, overloadFailure());
    }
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
