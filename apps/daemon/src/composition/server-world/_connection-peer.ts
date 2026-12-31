import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import { buildTokenFrame, buildVerbFrame } from "@seatd/protocol/frame-builders";
import { encodeFrame, FrameDecoder } from "@seatd/protocol/frame-codec";
import { readInboundFrame } from "@seatd/protocol/inbound-frame";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import type {
  AttachAck,
  InboundMessage,
  ResponseFrame,
  SeatEventMessage,
  SubscribeAck,
} from "@seatd/protocol/messages.types";
import type { ResizeResult } from "@seatd/protocol/verb-results-seat-input";
import { readResizeResult } from "@seatd/protocol/verb-results-seat-input";
import { readAttachAck, readSubscribeAck } from "@seatd/protocol/verb-results-streams";
import type { VerbName } from "@seatd/protocol/verb-set.types";
import { settle } from "#kernel/_settle.ts";
import type { OpenedConnection } from "#server/socket-listener.memory.ts";

/*
 * The client side of a connection in a server test: a peer that sends frames over the memory
 * listener and reads what the daemon wrote back, and the readers that turn what it read into
 * values a test asserts on. None of these asserts: a test holds every assertion, and a reader that
 * finds the wrong shape throws.
 */

/** How many microtask turns the connection's verb pump and the screen's deferred flush need to run. */
const SETTLE_TURNS = 20;
/** How many microtask turns a peer waits for the frames it expects before it gives up. */
const UNREAD_WAIT_TURNS = 200;

const encoder = new TextEncoder();

export function objectOf(value: JsonValue): JsonObject {
  if (!isJsonObjectValue(value)) {
    throw new Error("expected an object on the wire");
  }
  return value;
}

/** What a seat printed, as its PTY hands it over. */
export function utf8(text: string): Uint8Array {
  return encoder.encode(text);
}

/** Lets the connection's verb pump and the screen's deferred flush run, without sleeping. */
export function settled(): Promise<void> {
  return settle(SETTLE_TURNS);
}

/** One peer on the memory listener: sends frames, reads new replies and events. */
export class Peer {
  seenMessages = 0;
  connection: OpenedConnection;

  constructor(connection: OpenedConnection) {
    this.connection = connection;
  }

  send(payload: JsonValue): void {
    const encoded = encodeFrame(payload);
    if (!encoded.ok) {
      throw new Error("test frame too large");
    }
    this.connection.hooks.received(encoded.value);
  }

  sendBytes(chunk: Uint8Array): void {
    this.connection.hooks.received(chunk);
  }

  token(token: string): void {
    this.send(buildTokenFrame(token));
  }

  verb(verb: VerbName, args?: JsonObject): void {
    this.send(buildVerbFrame(verb, args));
  }

  unreadCount(): number {
    return this.allMessages().length - this.seenMessages;
  }

  messages(): InboundMessage[] {
    const parsed = this.allMessages();
    const fresh = parsed.slice(this.seenMessages);
    this.seenMessages = parsed.length;
    return fresh;
  }

  allMessages(): InboundMessage[] {
    const frames = new FrameDecoder();
    const outcome = frames.push(this.connection.transport.writtenBytes());
    const parsed: InboundMessage[] = [];
    for (const frame of outcome.frames) {
      if (frame.kind !== "payload") {
        throw new Error("the daemon wrote a malformed frame");
      }
      const message = readInboundFrame(frame.payload);
      if (!message.ok) {
        throw new Error(`the daemon wrote an unreadable frame: ${message.error.reason}`);
      }
      parsed.push(message.value);
    }
    return parsed;
  }
}

export async function untilUnread(peer: Peer, count: number): Promise<void> {
  for (let turn = 0; turn < UNREAD_WAIT_TURNS && peer.unreadCount() < count; turn += 1) {
    await Promise.resolve();
  }
  if (peer.unreadCount() < count) {
    throw new Error(`only ${peer.unreadCount()} of ${count} frames arrived`);
  }
}

export function onlyResponse(messages: InboundMessage[]): ResponseFrame {
  if (messages.length !== 1) {
    throw new Error(`expected one frame, got ${messages.length}`);
  }
  const [first] = messages;
  if (first === undefined || first.kind !== "response") {
    throw new Error("expected a reply");
  }
  return first.response;
}

export function okResult(response: ResponseFrame): JsonObject {
  if (!response.ok) {
    throw new Error(`expected a success, got ${response.error} ${response.reason}`);
  }
  return objectOf(response.result);
}

/** The one reply a peer gets to the verb it just sent. */
export async function replyTo(peer: Peer): Promise<JsonObject> {
  await untilUnread(peer, 1);
  return okResult(onlyResponse(peer.messages()));
}

export function errorOf(response: ResponseFrame): { readonly error: string } {
  if (response.ok) {
    throw new Error("expected a refusal");
  }
  return { error: response.error };
}

/** The reply that leads `messages`, which the daemon sends before anything after it. */
export function leadingResponse(messages: InboundMessage[], what: string): ResponseFrame {
  const [lead] = messages;
  if (lead === undefined || lead.kind !== "response") {
    throw new Error(`${what} does not lead`);
  }
  return lead.response;
}

export function onlyEvent(messages: InboundMessage[], index: number): SeatEventMessage {
  const message = messages[index];
  if (message === undefined || message.kind !== "event") {
    throw new Error(`expected an event at index ${index}`);
  }
  return message.event;
}

/** The events a peer read since its last read, in the order the daemon sent them. */
export function eventsRead(peer: Peer): SeatEventMessage[] {
  const messages = peer.messages();
  return messages.map((_, index) => onlyEvent(messages, index));
}

export function outputChunk(event: SeatEventMessage): string | undefined {
  if (event.kind !== "output") {
    throw new Error(`expected output, got ${event.kind}`);
  }
  return event.chunk;
}

/** The output chunks of a run of events, joined. */
export function joinedOutput(messages: InboundMessage[]): string {
  return messages.map((_, index) => outputChunk(onlyEvent(messages, index)) ?? "").join("");
}

/** Decodes an attach ack with the protocol's own reader, which refuses an ack that does not say attached. */
export function attachAckOf(response: ResponseFrame): AttachAck {
  const decoded = readAttachAck(okResult(response));
  if (!decoded.ok) {
    throw new Error(`the daemon wrote a bad attach ack: ${decoded.error.reason}`);
  }
  return decoded.value;
}

/** Decodes a viewport resize ack with the protocol's own reader. */
export function resizeAckOf(response: ResponseFrame): Extract<ResizeResult, { readonly isViewport: true }> {
  const decoded = readResizeResult(okResult(response));
  if (!decoded.ok) {
    throw new Error(`the daemon wrote a bad resize ack: ${decoded.error.reason}`);
  }
  if (!("isViewport" in decoded.value)) {
    throw new Error("the daemon answered a viewport resize without the grid");
  }
  return decoded.value;
}

/** Decodes a subscribe ack with the protocol's own reader, which refuses an ack that does not say subscribed. */
export function subscribeAckOf(response: ResponseFrame): SubscribeAck {
  const decoded = readSubscribeAck(okResult(response));
  if (!decoded.ok) {
    throw new Error(`the daemon wrote a bad subscribe ack: ${decoded.error.reason}`);
  }
  return decoded.value;
}

/** What `probeConnection` found: whether the transport was destroyed, and who the daemon says the peer is. */
export interface ConnectionProbe {
  readonly isDestroyed: boolean;
  readonly answeredSeat: JsonValue | undefined;
}

/** A connection that is alive and answers its next verb as the host. */
export const ANSWERS_AS_HOST: ConnectionProbe = { isDestroyed: false, answeredSeat: "host" };

/** Asks the connection `whoami`, unless its transport is already destroyed. */
export async function probeConnection(peer: Peer): Promise<ConnectionProbe> {
  const { isDestroyed } = peer.connection.transport;
  if (isDestroyed) {
    return { isDestroyed, answeredSeat: undefined };
  }
  peer.verb("whoami");
  await untilUnread(peer, 1);
  return { isDestroyed, answeredSeat: okResult(onlyResponse(peer.messages())).seat };
}

/** Every later write to the peer takes nothing, as a client that stopped reading. */
export function stallTransport(peer: Peer, writes: number): void {
  for (let index = 0; index < writes; index += 1) {
    peer.connection.transport.takeScript.push(0);
  }
}

/** The client reads again. */
export function drainTransport(peer: Peer): void {
  peer.connection.transport.takeScript.length = 0;
  peer.connection.hooks.drained();
}
