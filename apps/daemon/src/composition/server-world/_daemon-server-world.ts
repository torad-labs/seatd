import { createMemoryLogger } from "@seatd/host/logger.memory";
import { createManualClock, type ManualClock } from "@seatd/host/manual-clock.memory";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import { buildTokenFrame, buildVerbFrame } from "@seatd/protocol/frame-builders";
import { encodeFrame, FrameDecoder } from "@seatd/protocol/frame-codec";
import { readInboundFrame } from "@seatd/protocol/inbound-frame";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import type { InboundMessage, ResponseFrame } from "@seatd/protocol/messages.types";
import type { DaemonBuilds } from "@seatd/protocol/verb-builds";
import type { VerbName } from "@seatd/protocol/verb-set.types";
import type { DaemonServer } from "#features/daemon/daemon-server.port.ts";
import { createServer } from "#server/daemon-server.service.ts";
import {
  createMemoryListener,
  type MemoryListener,
  type OpenedConnection,
} from "#server/socket-listener.memory.ts";
import { createMemoryFeatures, type MemoryFeatures } from "./feature-ports.memory.ts";

const SETTLE_TURNS = 20;
const UNTIL_UNREAD_TURNS = 100;

export const SOCKET_PATH = "/tmp/seatd-daemon-test.sock";

export function objectOf(value: JsonValue): JsonObject {
  if (!isJsonObjectValue(value)) {
    throw new Error("expected an object on the wire");
  }
  return value;
}

export function arrayOf(value: JsonValue): readonly JsonValue[] {
  if (!Array.isArray(value)) {
    throw new Error("expected an array on the wire");
  }
  return value;
}

export function stringOf(value: JsonValue | undefined): string {
  if (typeof value !== "string") {
    throw new Error("expected a string on the wire");
  }
  return value;
}

/** Lets the connection's verb pump run, without sleeping. */
export async function settled(): Promise<void> {
  for (let turn = 0; turn < SETTLE_TURNS; turn += 1) {
    await Promise.resolve();
  }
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

  responses(): ResponseFrame[] {
    return this.messages().map((message) => {
      if (message.kind !== "response") {
        throw new Error(`expected a reply, got ${message.kind}`);
      }
      return message.response;
    });
  }

  allMessages(): InboundMessage[] {
    const decoder = new FrameDecoder();
    const outcome = decoder.push(this.connection.transport.writtenBytes());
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
  for (let turn = 0; turn < UNTIL_UNREAD_TURNS && peer.unreadCount() < count; turn += 1) {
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

export function errorOf(response: ResponseFrame): { readonly error: string } {
  if (response.ok) {
    throw new Error("expected a refusal");
  }
  return { error: response.error };
}

export interface World {
  readonly features: MemoryFeatures;
  readonly clock: ManualClock;
  readonly listener: MemoryListener;
  readonly server: DaemonServer;
}

/** The real daemon, booted to ready over the server: it takes the socket and publishes the host token. */
/** A started daemon over memory features; `builds` answers `options.builds`, else a source daemon with no holder. */
export async function startedWorld(
  options: { readonly builds?: DaemonBuilds; readonly maxSeats?: number } = {},
): Promise<World> {
  const clock = createManualClock();
  const features = createMemoryFeatures({ clock, socketPath: SOCKET_PATH, ...options });
  const listener = createMemoryListener();
  const server = createServer({ listener, features: features.ports, clock, logger: createMemoryLogger() });
  await features.runDaemon(server);
  return { features, clock, listener, server };
}

export async function connected(world: World, token: string): Promise<Peer> {
  const peer = new Peer(world.listener.openConnection());
  peer.token(token);
  await untilUnread(peer, 1);
  return peer;
}

export async function hostPeer(world: World): Promise<Peer> {
  return await connected(world, world.features.hostToken());
}
