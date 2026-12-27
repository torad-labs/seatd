import {
  INBOX_MAX_LINE_BYTES,
  INBOX_REVISION,
  type InboxAnswer,
  inboxAnswerLine,
  readInboxLine,
} from "@seatd/protocol/inbox";
import type { Logger } from "#kernel/logger.port.ts";
import type { InboxTransport } from "./inbox-transport.port.ts";
import { TURN_INBOX_KEPT_MS } from "./turn-inbox.types.ts";
import type { InboxFollower, TurnQueue } from "./turn-queue-state.service.ts";

const LINE_FEED = 0x0a;
const MAX_UNSENT_BYTES = 4_194_304;
const MAX_INBOX_CONNECTIONS = 64;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** What a listener calls on one accepted connection, and what the sockets service ends it with. */
interface InboxConnection {
  received(chunk: Uint8Array): void;
  drained(): void;
  closed(): void;
  /** Writes what is still unsent, in order, then ends the connection: the seat's socket is going. */
  end(): void;
}

interface OpenConnection {
  readonly queue: TurnQueue;
  readonly transport: InboxTransport;
  readonly logger: Logger | undefined;
  readonly onEnded: (() => void) | undefined;
  /** The bytes of a line begun and not yet ended. */
  pending: Uint8Array;
  /** Answers the transport has not taken yet, in order. */
  unsent: Uint8Array;
  lastDurable: string | undefined;
  isEnded: boolean;
}

function concat(left: Uint8Array, right: Uint8Array): Uint8Array {
  if (left.byteLength === 0) {
    return right;
  }
  const joined = new Uint8Array(left.byteLength + right.byteLength);
  joined.set(left);
  joined.set(right, left.byteLength);
  return joined;
}

function safeEnd(transport: InboxTransport, logger: Logger | undefined): void {
  try {
    transport.end();
  } catch (error) {
    logger?.warn("inbox connection end failed", { error });
  }
}

function safeDestroy(transport: InboxTransport, logger: Logger | undefined): void {
  try {
    transport.destroy();
  } catch (error) {
    logger?.warn("inbox connection destroy failed", { error });
  }
}

function dropConnection(connection: OpenConnection, follower: InboxFollower): void {
  connection.isEnded = true;
  connection.unsent = new Uint8Array(0);
  connection.pending = new Uint8Array(0);
  connection.queue.drop(follower);
  connection.onEnded?.();
}

function flush(connection: OpenConnection, follower: InboxFollower, isFollowUp = false): void {
  if (connection.unsent.byteLength === 0 || connection.isEnded) {
    return;
  }
  let took: number;
  try {
    took = connection.transport.write(connection.unsent);
  } catch (error) {
    if (isFollowUp && error instanceof Error && "code" in error && error.code === "EPIPE") {
      connection.logger?.info("sender disconnected after durable acceptance before entering");
    } else {
      connection.logger?.warn("inbox connection write threw; dropping broken socket", { error });
    }
    dropConnection(connection, follower);
    safeDestroy(connection.transport, connection.logger);
    return;
  }
  if (took < 0) {
    connection.logger?.warn("inbox connection write returned negative count; dropping broken socket", {
      took,
    });
    dropConnection(connection, follower);
    safeDestroy(connection.transport, connection.logger);
    return;
  }
  if (took > 0) {
    connection.unsent = connection.unsent.slice(took);
  }
}

function send(connection: OpenConnection, answer: InboxAnswer, follower: InboxFollower): void {
  if (connection.isEnded) {
    return;
  }
  const encoded = encoder.encode(inboxAnswerLine(answer));
  if (connection.unsent.byteLength + encoded.byteLength > MAX_UNSENT_BYTES) {
    dropConnection(connection, follower);
    safeEnd(connection.transport, connection.logger);
    return;
  }
  const isEntering = answer.receipt === "entering" && connection.lastDurable === answer.id;
  const isFollowUp = isEntering && connection.unsent.byteLength === 0;
  connection.lastDurable = undefined;
  connection.unsent = concat(connection.unsent, encoded);
  flush(connection, follower, isFollowUp);
  if (answer.receipt === "accepted" && answer.durable && connection.unsent.byteLength === 0) {
    connection.lastDurable = answer.id;
  }
}

/** A line over the cap is refused with no id and the connection ends: past it the daemon would hold an unbounded line. */
function endOverLong(connection: OpenConnection, follower: InboxFollower): void {
  send(
    connection,
    {
      receipt: "refused",
      reason: "too-large",
      detail: `a line must be at most ${INBOX_MAX_LINE_BYTES} bytes`,
    },
    follower,
  );
  if (connection.isEnded) {
    return;
  }
  dropConnection(connection, follower);
  safeEnd(connection.transport, connection.logger);
}

function takeLine(connection: OpenConnection, follower: InboxFollower, text: string): void {
  const request = readInboxLine(text);
  if (request.kind === "refused") {
    send(
      connection,
      {
        id: request.id,
        receipt: "refused",
        reason: request.reason,
        detail: request.detail,
      },
      follower,
    );
    return;
  }
  if (request.kind === "hello") {
    send(
      connection,
      {
        hello: true,
        receipt: "done",
        rev: INBOX_REVISION,
        durable: true,
        keepsMs: TURN_INBOX_KEPT_MS,
      },
      follower,
    );
    return;
  }
  connection.queue.receive(request, follower);
}

/** Takes every whole line iteratively without per-line buffer slicing, leaving any partial tail in `pending`. */
function takeLines(connection: OpenConnection, follower: InboxFollower): void {
  const { pending } = connection;
  let offset = 0;
  while (!connection.isEnded) {
    const newline = pending.indexOf(LINE_FEED, offset);
    if (newline === -1) {
      const remaining = pending.byteLength - offset;
      if (remaining > INBOX_MAX_LINE_BYTES) {
        connection.pending = new Uint8Array(0);
        endOverLong(connection, follower);
        return;
      }
      if (offset > 0) {
        connection.pending = pending.slice(offset);
      }
      return;
    }
    const lineLength = newline - offset;
    if (lineLength > INBOX_MAX_LINE_BYTES) {
      connection.pending = new Uint8Array(0);
      endOverLong(connection, follower);
      return;
    }
    const line = pending.subarray(offset, newline);
    offset = newline + 1;
    takeLine(connection, follower, decoder.decode(line));
  }
}

/**
 * One connection to one seat's inbox socket: it frames lines across chunks, hands each request to the seat's queue
 * with itself as the follower, and writes the answers in the order the queue gives them, keeping what the
 * transport did not take for `drained`. It holds no delivery state of its own: closing it loses nothing.
 */
function createInboxConnection(deps: {
  readonly queue: TurnQueue;
  readonly transport: InboxTransport;
  readonly logger?: Logger | undefined;
  readonly onEnded?: (() => void) | undefined;
}): InboxConnection {
  const connection: OpenConnection = {
    queue: deps.queue,
    transport: deps.transport,
    logger: deps.logger,
    onEnded: deps.onEnded,
    pending: new Uint8Array(0),
    unsent: new Uint8Array(0),
    lastDurable: undefined,
    isEnded: false,
  };
  const follower: InboxFollower = {
    senderPeer: () => deps.transport.senderPeer?.(),
    write: (answer: InboxAnswer): void => send(connection, answer, follower),
  };
  return {
    received: (chunk: Uint8Array): void => {
      if (connection.isEnded) {
        return;
      }
      connection.pending = concat(connection.pending, chunk);
      takeLines(connection, follower);
    },
    drained: (): void => flush(connection, follower),
    closed: (): void => {
      if (connection.isEnded) {
        return;
      }
      dropConnection(connection, follower);
    },
    end: (): void => {
      if (connection.isEnded) {
        return;
      }
      flush(connection, follower);
      if (connection.isEnded) {
        return;
      }
      dropConnection(connection, follower);
      safeEnd(deps.transport, deps.logger);
    },
  };
}

const NOOP_INBOX_CONNECTION: InboxConnection = {
  received: (): void => undefined,
  drained: (): void => undefined,
  closed: (): void => undefined,
  end: (): void => undefined,
};

function createInboxSocketHandler(socket: {
  readonly queue: TurnQueue;
  readonly connections: Set<InboxConnection>;
  readonly logger?: Logger | undefined;
}): { opened(transport: InboxTransport): InboxConnection } {
  return {
    opened: (transport: InboxTransport): InboxConnection => {
      if (socket.connections.size >= MAX_INBOX_CONNECTIONS) {
        safeEnd(transport, socket.logger);
        return NOOP_INBOX_CONNECTION;
      }
      let connection: InboxConnection | undefined;
      connection = createInboxConnection({
        queue: socket.queue,
        transport,
        logger: socket.logger,
        onEnded: (): void => {
          if (connection !== undefined) {
            socket.connections.delete(connection);
          }
        },
      });
      socket.connections.add(connection);
      const live = connection;
      return {
        received: (chunk: Uint8Array): void => live.received(chunk),
        drained: (): void => live.drained(),
        closed: (): void => {
          socket.connections.delete(live);
          live.closed();
        },
        end: (): void => live.end(),
      };
    },
  };
}

export type { InboxConnection };
export { createInboxConnection, createInboxSocketHandler };
