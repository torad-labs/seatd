import { encodePipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2";
import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import type { PipeJournal } from "../../stream-v2/pipe-journal.port.ts";
import {
  bindStreamV2Socket,
  MAX_REQUEST_BYTES,
  newSocketClientState,
  parseSocketRequest,
  type SocketClientState,
  type SocketRequest,
  writeQueuedSocketBytes,
} from "./pipe-stream-v2-socket-bind.adapter.ts";

/*
 * Live Unix domain socket endpoint for Pipe Stream v2 (`DIR/stream-v2.sock`, mode 0600).
 * Historical catch-up replays cursor-by-cursor on socket `drain` so large durable journals never
 * overflow a reconnecting reader's pending bound; once live, a stalled reader past its pending
 * bound is disconnected immediately without holding up the child or sibling readers.
 */

const DEFAULT_SOCKET_PENDING_BYTES = 262_144;
const DEFAULT_SOCKET_PENDING_CHUNKS = 1024;
const FINAL_FLUSH_MS = 500;
const LINE_FEED = 0x0a;
const encoder = new TextEncoder();

interface PipeStreamV2SocketOptions {
  readonly directory: string;
  readonly journal: PipeJournal;
  readonly maxPendingBytes?: number;
  readonly maxPendingChunks?: number;
}

interface PipeStreamV2SocketServer {
  readonly socketPath: string;
  readonly drained: Promise<void>;
  clientCount(): number;
  close(): void;
}

interface SocketServerState {
  readonly journal: PipeJournal;
  readonly maxPendingBytes: number;
  readonly maxPendingChunks: number;
  readonly clients: Map<Bun.Socket, SocketClientState>;
  readonly drained: PromiseWithResolvers<void>;
  isClosed: boolean;
  flushTimer: ReturnType<typeof setTimeout> | undefined;
}

function removeClient(server: SocketServerState, socket: Bun.Socket): void {
  const client = server.clients.get(socket);
  if (client !== undefined) {
    client.subscription?.unsubscribe();
    client.replay?.return?.();
    server.clients.delete(socket);
  }
  if (server.isClosed && server.clients.size === 0) {
    clearTimeout(server.flushTimer);
    server.drained.resolve();
  }
}

function disconnectClient(server: SocketServerState, socket: Bun.Socket): void {
  removeClient(server, socket);
  socket.terminate();
}

function enqueueLive(
  server: SocketServerState,
  socket: Bun.Socket,
  client: SocketClientState,
  bytes: Uint8Array,
): boolean {
  // One frame may be larger than the bound by itself. Only what has built up says the reader is slow.
  const exceedsBytes =
    client.pendingBytes > 0 && client.pendingBytes + bytes.byteLength > server.maxPendingBytes;
  const exceedsChunks = client.chunks.length >= server.maxPendingChunks;
  if (exceedsBytes || exceedsChunks) {
    disconnectClient(server, socket);
    return false;
  }
  client.pendingBytes += bytes.byteLength;
  client.chunks.push(bytes);
  if (client.chunks.length === 1) {
    drainClient(server, socket);
  }
  return server.clients.has(socket);
}

function attachLiveSubscription(
  server: SocketServerState,
  socket: Bun.Socket,
  client: SocketClientState,
): void {
  client.isReplaying = false;
  client.subscription = server.journal.subscribe(
    { kind: "after", cursorSeq: Math.max(0, client.nextReplaySeq - 1) },
    {
      onFrame: (frame: PipeStreamV2Frame): boolean => {
        const encoded = encodePipeStreamV2Frame(frame);
        if (!encoded.ok) {
          return false;
        }
        return enqueueLive(server, socket, client, encoded.value);
      },
      onEnd: (): void => {
        client.isClosing = true;
        drainClient(server, socket);
      },
    },
  );
}

function stepReplay(server: SocketServerState, socket: Bun.Socket, client: SocketClientState): boolean {
  client.replay ??= server.journal.from(client.nextReplaySeq)[Symbol.iterator]();
  const next = client.replay.next();
  if (next.done === true || (client.replayMode === "range" && next.value.seq > client.stopSeq)) {
    if (client.replayMode === "range") {
      client.isReplaying = false;
      client.isClosing = true;
    } else {
      attachLiveSubscription(server, socket, client);
    }
    return false;
  }
  const { value: frame } = next;
  client.nextReplaySeq = frame.seq + 1;
  const encoded = encodePipeStreamV2Frame(frame);
  if (!encoded.ok) {
    return true;
  }
  client.chunks.push(encoded.value);
  client.pendingBytes += encoded.value.byteLength;
  if (!writeQueuedSocketBytes(socket, client)) {
    disconnectClient(server, socket);
    return false;
  }
  return client.pendingBytes === 0;
}

function drainClient(server: SocketServerState, socket: Bun.Socket): void {
  const client = server.clients.get(socket);
  if (client === undefined) {
    return;
  }
  try {
    if (!writeQueuedSocketBytes(socket, client)) {
      disconnectClient(server, socket);
      return;
    }
    while (client.isReplaying && client.pendingBytes === 0 && server.clients.has(socket)) {
      if (!stepReplay(server, socket, client)) {
        break;
      }
    }
    const isFinished =
      (server.isClosed || client.isClosing) && !client.isReplaying && client.pendingBytes === 0;
    if (server.clients.has(socket) && isFinished) {
      removeClient(server, socket);
      socket.end();
    }
  } catch (error: unknown) {
    disconnectClient(server, socket);
    if (!(error instanceof Error)) {
      throw error;
    }
  }
}

function dispatchRequest(
  server: SocketServerState,
  socket: Bun.Socket,
  client: SocketClientState,
  request: SocketRequest,
): void {
  if (request.mode === "ack") {
    const watermark = server.journal.acknowledge(request.consumer, request.seq);
    client.isClosing = true;
    enqueueLive(
      server,
      socket,
      client,
      encoder.encode(`${JSON.stringify({ v: 2, kind: "ack", watermark })}\n`),
    );
    return;
  }
  if (request.mode === "range") {
    client.replayMode = "range";
    client.nextReplaySeq = Math.max(1, request.fromSeq);
    client.stopSeq = request.toSeq;
    client.isReplaying = true;
    drainClient(server, socket);
    return;
  }
  client.replayMode = "live";
  client.isReplaying = true;
  if (request.mode === "snapshot") {
    const snapshot = server.journal.snapshotAt(request.seq);
    const line = encoder.encode(`${JSON.stringify({ v: 2, kind: "snapshot", snapshot })}\n`);
    client.chunks.push(line);
    client.pendingBytes += line.byteLength;
    client.nextReplaySeq = snapshot.atSeq + 1;
  } else {
    client.nextReplaySeq = Math.max(1, request.cursorSeq + 1);
  }
  drainClient(server, socket);
}

function receiveRequestBytes(server: SocketServerState, socket: Bun.Socket, chunk: Uint8Array): void {
  const client = server.clients.get(socket);
  if (client === undefined || client.isSubscribed) {
    disconnectClient(server, socket);
    return;
  }
  const newline = chunk.indexOf(LINE_FEED);
  let takeLength = newline;
  if (takeLength === -1) {
    takeLength = chunk.byteLength;
  }
  if (client.requestLength + takeLength > MAX_REQUEST_BYTES) {
    disconnectClient(server, socket);
    return;
  }
  client.requestBuffer.set(chunk.subarray(0, takeLength), client.requestLength);
  client.requestLength += takeLength;
  if (newline === -1) {
    return;
  }
  if (newline + 1 < chunk.byteLength) {
    disconnectClient(server, socket);
    return;
  }
  const parsed = parseSocketRequest(client.requestBuffer.subarray(0, client.requestLength));
  if (parsed === undefined) {
    disconnectClient(server, socket);
    return;
  }
  client.isSubscribed = true;
  dispatchRequest(server, socket, client, parsed);
}

/** Opens the live `stream-v2.sock` server over an existing durable `PipeJournal`. */
function openPipeStreamV2Socket(options: PipeStreamV2SocketOptions): PipeStreamV2SocketServer {
  const server: SocketServerState = {
    journal: options.journal,
    maxPendingBytes: options.maxPendingBytes ?? DEFAULT_SOCKET_PENDING_BYTES,
    maxPendingChunks: options.maxPendingChunks ?? DEFAULT_SOCKET_PENDING_CHUNKS,
    clients: new Map(),
    drained: Promise.withResolvers<void>(),
    isClosed: false,
    flushTimer: undefined,
  };
  const bound = bindStreamV2Socket(options.directory, {
    open(socket: Bun.Socket): void {
      if (server.isClosed) {
        socket.terminate();
        return;
      }
      server.clients.set(socket, newSocketClientState());
    },
    data: (socket: Bun.Socket, chunk: Uint8Array): void => receiveRequestBytes(server, socket, chunk),
    drain: (socket: Bun.Socket): void => drainClient(server, socket),
    end(socket: Bun.Socket): void {
      const client = server.clients.get(socket);
      if (client === undefined || !client.isSubscribed) {
        disconnectClient(server, socket);
      }
    },
    error: (socket: Bun.Socket): void => disconnectClient(server, socket),
    close: (socket: Bun.Socket): void => removeClient(server, socket),
  });
  return {
    socketPath: bound.socketPath,
    drained: server.drained.promise,
    clientCount: (): number => server.clients.size,
    close(): void {
      if (server.isClosed) {
        return;
      }
      server.isClosed = true;
      bound.stop();
      for (const [socket, client] of server.clients) {
        client.isClosing = true;
        drainClient(server, socket);
      }
      if (server.clients.size === 0) {
        server.drained.resolve();
      } else {
        server.flushTimer = setTimeout(() => {
          for (const socket of server.clients.keys()) {
            disconnectClient(server, socket);
          }
        }, FINAL_FLUSH_MS);
      }
    },
  };
}

export type { PipeStreamV2SocketOptions, PipeStreamV2SocketServer };
export { openPipeStreamV2Socket };
