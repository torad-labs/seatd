import { chmodSync, lstatSync, mkdirSync, rmdirSync } from "node:fs";
import { verifyTrustedAncestors } from "./pipe-journal-dir.adapter.ts";
import {
  bindPrivateSocket,
  checkSocketPath,
  ownedIdentity,
  type PrivateSocket,
} from "./private-socket.adapter.ts";

const SOCKET_NAME = "events.sock";
const PRIVATE_DIR = 0o700;
const GROUP_AND_OTHER = 0o100;
const MAX_OBSERVERS = 16;
const REPLAY_LINES = 1024;
const REPLAY_BYTES = 131_072;
const PENDING_BYTES: number = 2 * REPLAY_BYTES;
const FINAL_FLUSH_MS = 500;
const encoder = new TextEncoder();

interface PipeEventServer {
  readonly drained: Promise<void>;
  publish(line: string): void;
  close(): void;
}

/** Bytes a socket has yet to take, the oldest first. */
interface SocketQueue {
  readonly chunks: Uint8Array[];
  pendingBytes: number;
}

function bind(directory: string, socket: Bun.SocketHandler<undefined>): () => void {
  checkSocketPath(`${directory}/${SOCKET_NAME}`);
  // A sticky shared folder such as /tmp above it protects the new leaf.
  verifyTrustedAncestors(directory, "events");
  mkdirSync(directory, { mode: PRIVATE_DIR });
  const folder = ownedIdentity(directory, "directory");
  if (folder === undefined) {
    throw new Error("--events did not create an owned directory");
  }

  let bound: PrivateSocket | undefined;
  function stop(): void {
    try {
      bound?.stop();
      if (ownedIdentity(directory, "directory") !== folder) {
        return;
      }
      bound?.unlink();
      rmdirSync(directory);
    } catch (error: unknown) {
      if (
        !(
          error instanceof Error &&
          "code" in error &&
          (error.code === "ENOTEMPTY" || error.code === "ENOENT")
        )
      ) {
        process.stderr.write("seatd-pipe: could not clean up the events socket\n");
      }
    }
  }

  try {
    chmodSync(directory, PRIVATE_DIR);
    bound = bindPrivateSocket({ directory, name: SOCKET_NAME }, socket);
  } catch (error) {
    stop();
    throw error;
  }
  return stop;
}

/** What a subscriber may connect to: this user's own private directory and socket, reached through
 * no link another user could redirect. Anything else may be someone imitating a launcher. */
function trustedPipeEventSocket(directory: string): string {
  verifyTrustedAncestors(directory, "events");
  const folder = lstatSync(directory, { throwIfNoEntry: false });
  if (folder === undefined) {
    throw new Error("there is no events directory at that path");
  }
  const path = `${directory}/${SOCKET_NAME}`;
  const isPrivate =
    folder.isDirectory() && folder.uid === process.getuid?.() && folder.mode % GROUP_AND_OTHER === 0;
  if (!isPrivate || ownedIdentity(path, "socket") === undefined) {
    throw new Error("the events directory and its socket must belong to this user alone");
  }
  return path;
}

/** Keep exactly the unaccepted suffix at the head until Bun signals writable again. */
function writePending(socket: Bun.Socket, queue: SocketQueue): boolean {
  while (queue.pendingBytes > 0) {
    const [head] = queue.chunks;
    if (head === undefined) {
      return false;
    }
    const written = socket.write(head);
    if (written < 0) {
      return false;
    }
    queue.pendingBytes -= written;
    if (written < head.byteLength) {
      queue.chunks[0] = head.subarray(written);
      break;
    }
    queue.chunks.shift();
  }
  return true;
}

function handlersOf(
  observers: Map<Bun.Socket, SocketQueue>,
  hasClosed: () => boolean,
  remove: (socket: Bun.Socket) => void,
): { disconnect(socket: Bun.Socket): void; drain(socket: Bun.Socket): void } {
  function disconnect(socket: Bun.Socket): void {
    remove(socket);
    socket.terminate();
  }

  function drain(socket: Bun.Socket): void {
    const queue = observers.get(socket);
    if (queue === undefined) {
      return;
    }
    try {
      if (!writePending(socket, queue)) {
        disconnect(socket);
      } else if (hasClosed() && queue.pendingBytes === 0) {
        remove(socket);
        socket.end();
      }
    } catch (error: unknown) {
      disconnect(socket);
      if (!(error instanceof Error)) {
        throw error;
      }
    }
  }

  return { disconnect, drain };
}

function snapshot(replay: SocketQueue): SocketQueue {
  const chunks: Uint8Array[] = [];
  if (replay.pendingBytes > 0) {
    chunks.push(new Uint8Array(Bun.concatArrayBuffers(replay.chunks)));
  }
  return { chunks, pendingBytes: replay.pendingBytes };
}

function remember(replay: SocketQueue, bytes: Uint8Array): void {
  replay.chunks.push(bytes);
  replay.pendingBytes += bytes.byteLength;
  while (replay.pendingBytes > REPLAY_BYTES || replay.chunks.length > REPLAY_LINES) {
    replay.pendingBytes -= replay.chunks.shift()?.byteLength ?? 0;
  }
}

function enqueue(queue: SocketQueue, bytes: Uint8Array): boolean {
  if (queue.pendingBytes + bytes.byteLength > PENDING_BYTES || queue.chunks.length >= REPLAY_LINES) {
    return false;
  }
  queue.pendingBytes += bytes.byteLength;
  queue.chunks.push(bytes);
  return true;
}

function openPipeEventServer(directory: string): PipeEventServer {
  const observers = new Map<Bun.Socket, SocketQueue>();
  const replay: SocketQueue = { chunks: [], pendingBytes: 0 };
  let isClosed = false;

  const drained = Promise.withResolvers<void>();
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const remove = (socket: Bun.Socket): void => {
    observers.delete(socket);
    if (isClosed && observers.size === 0) {
      clearTimeout(deadline);
      drained.resolve();
    }
  };
  const { disconnect, drain } = handlersOf(observers, () => isClosed, remove);
  const stop = bind(directory, {
    open(socket: Bun.Socket): void {
      if (isClosed || observers.size >= MAX_OBSERVERS) {
        disconnect(socket);
        return;
      }
      observers.set(socket, snapshot(replay));
      drain(socket);
    },
    drain,
    data: disconnect,
    end: disconnect,
    error: disconnect,
    close: remove,
  });

  return {
    drained: drained.promise,
    publish(line: string): void {
      if (isClosed) {
        return;
      }
      const bytes = encoder.encode(line);
      remember(replay, bytes);
      for (const [socket, queue] of observers) {
        if (!enqueue(queue, bytes)) {
          disconnect(socket);
        } else if (queue.chunks.length === 1) {
          drain(socket);
        }
      }
    },
    close(): void {
      if (isClosed) {
        return;
      }
      isClosed = true;
      stop();
      replay.chunks.length = 0;
      replay.pendingBytes = 0;
      for (const socket of observers.keys()) {
        drain(socket);
      }
      if (observers.size === 0) {
        drained.resolve();
      } else {
        deadline = setTimeout(() => {
          for (const socket of observers.keys()) {
            disconnect(socket);
          }
        }, FINAL_FLUSH_MS);
      }
    },
  };
}

export { openPipeEventServer, trustedPipeEventSocket, writePending };
