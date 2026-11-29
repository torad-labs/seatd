import type { AbsolutePath } from "#kernel/absolute-path.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type {
  ConnectionHooks,
  ListenRefusal,
  RunningListener,
  ServerConnectionHandler,
  SocketListener,
  Transport,
} from "./socket-listener.port.ts";

/** How many bytes a write takes: what the script says, never more than the write offered, else all of it. */
function takenOf(scripted: number | undefined, offered: number): number {
  if (scripted === undefined) {
    return offered;
  }
  return Math.min(scripted, offered);
}

/** What `listen` is asked: the path to bind and the handler for every connection accepted on it. */
type ListenRequest = Parameters<SocketListener["listen"]>[0];

/**
 * The test double for one accepted socket. `write` takes what the script says (all of it by
 * default) and records what it took, so a test can stage backpressure by taking a prefix. It
 * throws once the peer is gone, which is what destroys the connection
 * (`server/SocketServer.kt:293-299`).
 */
interface MemoryTransport extends Transport {
  /** Every chunk the connection wrote, in order, as the transport took them. */
  readonly written: readonly Uint8Array[];
  readonly isEnded: boolean;
  readonly isDestroyed: boolean;
  /** Bytes the next writes take; one entry per write, then everything. A test stages a short take. */
  readonly takeScript: number[];
  /** The peer went away. Writes throw from now on. */
  peerGone(): void;
  /** All written chunks joined, so a test reads whole frames off one buffer. */
  writtenBytes(): Uint8Array;
}

function createMemoryTransport(): MemoryTransport {
  const written: Uint8Array[] = [];
  const takeScript: number[] = [];
  let isEnded = false;
  let isDestroyed = false;
  let isPeerGone = false;

  return {
    write: (bytes: Uint8Array): number => {
      if (isDestroyed || isEnded || isPeerGone) {
        throw new Error("socket is gone");
      }
      const take = takenOf(takeScript.shift(), bytes.length);
      written.push(bytes.slice(0, take));
      return take;
    },
    end: (): void => {
      isEnded = true;
    },
    destroy: (): void => {
      isDestroyed = true;
    },
    peerGone: (): void => {
      isPeerGone = true;
    },
    writtenBytes: (): Uint8Array => {
      let total = 0;
      for (const chunk of written) {
        total += chunk.length;
      }
      const joined = new Uint8Array(total);
      let at = 0;
      for (const chunk of written) {
        joined.set(chunk, at);
        at += chunk.length;
      }
      return joined;
    },
    get written(): Uint8Array[] {
      return written;
    },
    get takeScript(): number[] {
      return takeScript;
    },
    get isEnded(): boolean {
      return isEnded;
    },
    get isDestroyed(): boolean {
      return isDestroyed;
    },
  };
}

/** One peer the memory listener accepted: the socket the server drives, and the hooks it calls. */
interface OpenedConnection {
  readonly transport: MemoryTransport;
  readonly hooks: ConnectionHooks;
}

/**
 * The test double for the socket boundary: `listen` binds without a kernel socket, and
 * `openConnection` is a peer connecting. Open connections keep theirs after `stop`, as the port
 * promises. Everything else, tests included, uses this instead of the unix-socket adapter.
 */
interface MemoryListener extends SocketListener, RunningListener {
  readonly isStopped: boolean;
  readonly opened: readonly OpenedConnection[];
  /** A peer connects. Throws once the listener stopped, which is a bug in the test. */
  openConnection(): OpenedConnection;
  /** The next `listen` is refused with this reason, once. */
  refuseNextListen(reason: string): void;
}

function createMemoryListener(): MemoryListener {
  let boundPath: AbsolutePath | undefined;
  let handler: ServerConnectionHandler | undefined;
  let isStopped = false;
  const opened: OpenedConnection[] = [];
  const refusals: string[] = [];

  const listener: MemoryListener = {
    listen: (request: ListenRequest): Promise<Result<RunningListener, ListenRefusal>> => {
      const refusal = refusals.shift();
      if (refusal !== undefined) {
        return Promise.resolve(err({ reason: refusal }));
      }
      if (boundPath !== undefined && !isStopped) {
        return Promise.resolve(err({ reason: "already listening" }));
      }
      boundPath = request.socketPath;
      ({ handler } = request);
      isStopped = false;
      return Promise.resolve(ok(listener));
    },
    stop: (): Promise<void> => {
      isStopped = true;
      handler = undefined;
      return Promise.resolve();
    },
    openConnection: (): OpenedConnection => {
      const current = handler;
      if (current === undefined || isStopped) {
        throw new Error("no listener is bound");
      }
      const transport = createMemoryTransport();
      const hooks = current.opened(transport);
      const connection: OpenedConnection = { transport, hooks };
      opened.push(connection);
      return connection;
    },
    refuseNextListen: (reason: string): void => {
      refusals.push(reason);
    },
    get socketPath(): AbsolutePath {
      if (boundPath === undefined) {
        throw new Error("no listener is bound");
      }
      return boundPath;
    },
    get isStopped(): boolean {
      return isStopped;
    },
    get opened(): OpenedConnection[] {
      return opened;
    },
  };
  return listener;
}

export type { MemoryListener, MemoryTransport, OpenedConnection };
export { createMemoryListener };
