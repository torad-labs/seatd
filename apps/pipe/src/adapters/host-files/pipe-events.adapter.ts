import { chmodSync, linkSync, lstatSync, mkdirSync, rmdirSync, unlinkSync } from "node:fs";
import { SEATED_PLATFORMS, socketPathBytesOf } from "@seatd/host/host-platform";

const SOCKET_NAME = "events.sock";
// The launcher exposes a path usable on every supported host, including macOS's shorter sun_path.
const SOCKET_PATH_BYTES = Math.min(...SEATED_PLATFORMS.map(socketPathBytesOf));
const PRIVATE_DIR = 0o700;
const PRIVATE_SOCKET = 0o600;
const STICKY_BIT = 0o1000;
const GROUP_AND_OTHER = 0o100;
const OCTAL = 8;
const WRITE_DIGIT = /[2367]/u;
const UNSAFE_PATH = /[\p{Cc}\p{Cs}]/u;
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

interface Queue {
  readonly chunks: Uint8Array[];
  bytes: number;
}

/** No ancestor may redirect the bind. A sticky shared folder such as /tmp protects our new leaf. */
function checkDirectory(directory: string): void {
  const parts = directory.slice(1).split("/");
  if (
    !directory.startsWith("/") ||
    UNSAFE_PATH.test(directory) ||
    parts.some((part) => part === "" || part === "." || part === "..")
  ) {
    throw new Error("the events directory must be an absolute path without empty, . or .. components");
  }
  let parent = "";
  for (const part of parts.slice(0, -1)) {
    parent += `/${part}`;
    const stat = lstatSync(parent);
    const isSticky = Math.floor(stat.mode / STICKY_BIT) % 2 === 1;
    const canOthersWrite = WRITE_DIGIT.test((stat.mode % GROUP_AND_OTHER).toString(OCTAL));
    if (
      !stat.isDirectory() ||
      (stat.uid !== 0 && stat.uid !== process.getuid?.()) ||
      (canOthersWrite && !isSticky)
    ) {
      throw new Error("the events directory must sit under real directories no other user can replace");
    }
  }
}

function ownedIdentity(path: string, kind: "directory" | "socket"): string | undefined {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (stat === undefined || Number(stat.uid) !== process.getuid?.()) {
    return undefined;
  }
  if ((kind === "directory" && stat.isDirectory()) || (kind === "socket" && stat.isSocket())) {
    return `${stat.dev}:${stat.ino}`;
  }
  return undefined;
}

function bind(directory: string, socket: Bun.SocketHandler<undefined>): () => void {
  const path = `${directory}/${SOCKET_NAME}`;
  if (encoder.encode(path).byteLength > SOCKET_PATH_BYTES) {
    throw new Error(`--events socket path exceeds ${SOCKET_PATH_BYTES} bytes`);
  }
  checkDirectory(directory);
  mkdirSync(directory, { mode: PRIVATE_DIR });
  const folder = ownedIdentity(directory, "directory");
  if (folder === undefined) {
    throw new Error("--events did not create an owned directory");
  }

  // Bun removes its bind name on stop. Give it a private throwaway name, never a public name
  // someone could have replaced by then. link(2) publishes only a sealed socket and never clobbers.
  const staging = `${directory}/.${crypto.randomUUID().slice(0, SOCKET_NAME.length - 1)}`;
  let listener: Bun.UnixSocketListener<undefined> | undefined;
  let bound: string | undefined;
  function stop(): void {
    try {
      listener?.stop();
      if (ownedIdentity(directory, "directory") !== folder) {
        return;
      }
      if (bound !== undefined && ownedIdentity(path, "socket") === bound) {
        unlinkSync(path);
      }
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
    listener = Bun.listen({ unix: staging, socket });
    bound = ownedIdentity(staging, "socket");
    if (bound === undefined) {
      throw new Error("--events did not bind an owned socket");
    }
    chmodSync(staging, PRIVATE_SOCKET);
    linkSync(staging, path);
    unlinkSync(staging);
  } catch (error) {
    stop();
    throw error;
  }
  return stop;
}

/** What a subscriber may connect to: this user's own private directory and socket, reached through
 * no link another user could redirect. Anything else may be someone imitating a launcher. */
function trustedPipeEventSocket(directory: string): string {
  checkDirectory(directory);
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
function writePending(socket: Bun.Socket, queue: Queue): boolean {
  while (queue.bytes > 0) {
    const [head] = queue.chunks;
    if (head === undefined) {
      return false;
    }
    const written = socket.write(head);
    if (written < 0) {
      return false;
    }
    queue.bytes -= written;
    if (written < head.byteLength) {
      queue.chunks[0] = head.subarray(written);
      break;
    }
    queue.chunks.shift();
  }
  return true;
}

function handlersOf(
  observers: Map<Bun.Socket, Queue>,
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
      } else if (hasClosed() && queue.bytes === 0) {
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

function snapshot(replay: Queue): Queue {
  const chunks: Uint8Array[] = [];
  if (replay.bytes > 0) {
    chunks.push(new Uint8Array(Bun.concatArrayBuffers(replay.chunks)));
  }
  return { chunks, bytes: replay.bytes };
}

function remember(replay: Queue, bytes: Uint8Array): void {
  replay.chunks.push(bytes);
  replay.bytes += bytes.byteLength;
  while (replay.bytes > REPLAY_BYTES || replay.chunks.length > REPLAY_LINES) {
    replay.bytes -= replay.chunks.shift()?.byteLength ?? 0;
  }
}

function enqueue(queue: Queue, bytes: Uint8Array): boolean {
  if (queue.bytes + bytes.byteLength > PENDING_BYTES || queue.chunks.length >= REPLAY_LINES) {
    return false;
  }
  queue.bytes += bytes.byteLength;
  queue.chunks.push(bytes);
  return true;
}

function openPipeEventServer(directory: string): PipeEventServer {
  const observers = new Map<Bun.Socket, Queue>();
  const replay: Queue = { chunks: [], bytes: 0 };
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
      replay.bytes = 0;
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

export { openPipeEventServer, trustedPipeEventSocket };
