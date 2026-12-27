import type { InspectPeer, SocketPeer } from "@seatd/host/socket-peer.port";
import { err, ok, type Result } from "#kernel/result.ts";
import type {
  ConnectionHooks,
  ListenRefusal,
  RunningListener,
  SocketListener,
  Transport,
} from "#server/socket-listener.port.ts";

/**
 * The unix-socket listener over `Bun.listen({ unix })`.
 *
 * The port shapes come from `#server/socket-listener.port.ts` as type-only imports (allowed
 * since 9b24881), so the adapter is checked against the true port at compile time.
 *
 * The adapter holds no protocol logic: Bun's `open`, `data`, `drain`, `close` and `error`
 * callbacks become the port's `Transport` and `ConnectionHooks`, and nothing else.
 */
function readMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

type OpenPeer = Bun.Socket<undefined>;
type ListenRequest = Parameters<SocketListener["listen"]>[0];

function transportOf(peer: OpenPeer, socketPath: string, inspector?: InspectPeer): Transport {
  let connector: SocketPeer | undefined;
  const inspect = (): SocketPeer => {
    if (inspector === undefined || !("fd" in peer) || typeof peer.fd !== "number" || peer.fd < 0) {
      return { kind: "unknown" };
    }
    return inspector(peer.fd, connector);
  };
  connector = inspect();
  return {
    ...(inspector !== undefined && { connector, inspect, challenge: crypto.randomUUID() }),
    write: (bytes: Uint8Array): number => {
      const taken = peer.write(bytes);
      if (taken < 0) {
        throw Object.assign(new Error(`the socket at ${socketPath} is gone`), { code: "EPIPE" });
      }
      return taken;
    },
    end: (): void => {
      peer.end();
    },
    destroy: (): void => {
      peer.terminate();
    },
  };
}

/** Bun's callbacks for one listener, each peer's hooks held in a table private to the listener. */
function socketHandlers(request: ListenRequest, inspector?: InspectPeer): Bun.SocketHandler<undefined> {
  const hooksByPeer = new Map<OpenPeer, ConnectionHooks>();
  const closingDuringOpen = new Map<OpenPeer, () => void>();
  return {
    open: (peer: OpenPeer): void => {
      let isClosedInOpen = false;
      closingDuringOpen.set(peer, () => {
        isClosedInOpen = true;
      });
      const hooks = request.handler.opened(transportOf(peer, request.socketPath, inspector));
      closingDuringOpen.delete(peer);
      if (isClosedInOpen) {
        hooks.closed();
      } else {
        hooksByPeer.set(peer, hooks);
      }
    },
    data: (peer: OpenPeer, chunk: Uint8Array): void => {
      // Guarded like close: Bun may deliver a trailing data or drain after close has
      // deleted the entry (backpressure drain scheduled when taken<flood.length).
      // Throwing here would become an uncaughtException and crash the daemon.
      const hooks = hooksByPeer.get(peer);
      if (hooks === undefined) {
        return;
      }
      hooks.received(chunk);
    },
    drain: (peer: OpenPeer): void => {
      const hooks = hooksByPeer.get(peer);
      if (hooks === undefined) {
        return;
      }
      hooks.drained();
    },
    close: (peer: OpenPeer): void => {
      // Guarded, so `closed` runs at most once whatever order Bun reports: a synchronous
      // terminate inside `open`, the error callback's terminate, and Bun's own close converge here.
      const pending = closingDuringOpen.get(peer);
      if (pending !== undefined) {
        closingDuringOpen.delete(peer);
        pending();
        return;
      }
      const hooks = hooksByPeer.get(peer);
      if (hooks === undefined) {
        return;
      }
      hooksByPeer.delete(peer);
      hooks.closed();
    },
    error: (peer: OpenPeer): void => {
      // Force the teardown so `closed` always runs; a second terminate is harmless and
      // close still fires exactly once.
      peer.terminate();
    },
  };
}

/** Unbinds and stops accepting; open connections keep theirs. A throw rejects, as it did when `stop` was async. */
function stopBound(bound: { stop(): void }): Promise<void> {
  return new Promise<void>((resolve: () => void): void => {
    bound.stop();
    resolve();
  });
}

/**
 * What composition may hand the listener: a seal for the bound socket file, which `Bun.listen` leaves
 * with the process umask's permissions. node:fs stays in the host-files adapters, so the seal arrives
 * as a call this adapter makes once the socket is bound; a refused seal stops the listener and refuses
 * the listen, since an unsealed daemon socket is wider authority than the root folder promises.
 */
interface UnixSocketListenerOptions {
  readonly wrap?: ((wire: Bun.SocketHandler<undefined>) => Bun.SocketHandler<undefined>) | undefined;
  readonly inspect?: InspectPeer;
  seal?(socketPath: string): Result<void, ListenRefusal>;
}

function bind(
  request: ListenRequest,
  options: UnixSocketListenerOptions,
): Result<RunningListener, ListenRefusal> {
  let bound: { stop(): void };
  try {
    const wire = socketHandlers(request, options.inspect);
    bound = Bun.listen({ unix: request.socketPath, socket: options.wrap?.(wire) ?? wire });
  } catch (error) {
    return err({ reason: `cannot listen on ${request.socketPath}: ${readMessage(error)}` });
  }
  if (options.seal !== undefined) {
    const sealed = options.seal(request.socketPath);
    if (!sealed.ok) {
      try {
        bound.stop();
      } catch (stopError) {
        return err({
          reason: `${sealed.error.reason} (stopping unsealed socket failed: ${readMessage(stopError)})`,
        });
      }
      return sealed;
    }
  }
  return ok({ socketPath: request.socketPath, stop: (): Promise<void> => stopBound(bound) });
}

/** The real `SocketListener`, over the port's own shapes. */
export function createUnixSocketListener(options: UnixSocketListenerOptions = {}): SocketListener {
  return {
    listen: (request: ListenRequest): Promise<Result<RunningListener, ListenRefusal>> =>
      Promise.resolve(bind(request, options)),
  };
}
