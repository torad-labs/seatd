import { err, ok, type Result } from "./result.ts";
import { messageOf } from "./thrown-error.ts";

/*
 * The unix-socket listener over `Bun.listen({ unix })`, for the daemon and the holder.
 *
 * It holds no protocol logic: Bun's `open`, `data`, `drain`, `close` and `error` callbacks become the app's
 * transport and connection hooks, and nothing else. Each app builds its own transport from the accepted socket.
 */

type OpenPeer = Bun.Socket<undefined>;

interface ConnectionHooks {
  received(chunk: Uint8Array): void;
  drained(): void;
  closed(): void;
}

interface ListenRefusal {
  readonly reason: string;
}

interface ListenRequest<Transport, Path extends string> {
  readonly socketPath: Path;
  readonly handler: { opened(transport: Transport): ConnectionHooks };
}

interface RunningListener<Path extends string> {
  readonly socketPath: Path;
  stop(): Promise<void>;
}

interface SocketListener<Transport, Path extends string> {
  listen(request: ListenRequest<Transport, Path>): Promise<Result<RunningListener<Path>, ListenRefusal>>;
}

/**
 * What an app hands the listener. `seal` is for the bound socket file, which `Bun.listen` leaves with the process
 * umask's permissions. node:fs stays in the host-files adapters, so the seal arrives as a call the listener makes
 * once the socket is bound; a refused seal stops the listener and refuses the listen, since an unsealed socket is
 * wider authority than the root folder promises.
 */
interface SocketListenerOptions<Transport> {
  readonly wrap?: ((wire: Bun.SocketHandler<undefined>) => Bun.SocketHandler<undefined>) | undefined;
  transportOf(peer: OpenPeer, socketPath: string): Transport;
  seal?(socketPath: string): Result<void, ListenRefusal>;
}

/** Bun's callbacks for one listener, each peer's hooks held in a table private to the listener. */
function socketHandlers<Transport>(
  request: ListenRequest<Transport, string>,
  options: SocketListenerOptions<Transport>,
): Bun.SocketHandler<undefined> {
  const hooksByPeer = new Map<OpenPeer, ConnectionHooks>();
  const closingDuringOpen = new Map<OpenPeer, () => void>();
  return {
    open: (peer: OpenPeer): void => {
      let isClosedInOpen = false;
      closingDuringOpen.set(peer, () => {
        isClosedInOpen = true;
      });
      const hooks = request.handler.opened(options.transportOf(peer, request.socketPath));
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
      // Throwing here would become an uncaughtException and crash the process.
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

/** Unbinds and stops accepting; open connections keep theirs. A throw rejects. */
function stopBound(bound: { stop(): void }): Promise<void> {
  return new Promise<void>((resolve: () => void): void => {
    bound.stop();
    resolve();
  });
}

function bind<Transport, Path extends string>(
  request: ListenRequest<Transport, Path>,
  options: SocketListenerOptions<Transport>,
): Result<RunningListener<Path>, ListenRefusal> {
  let bound: { stop(): void };
  try {
    const wire = socketHandlers(request, options);
    bound = Bun.listen({ unix: request.socketPath, socket: options.wrap?.(wire) ?? wire });
  } catch (error) {
    return err({ reason: `cannot listen on ${request.socketPath}: ${messageOf(error)}` });
  }
  if (options.seal !== undefined) {
    const sealed = options.seal(request.socketPath);
    if (!sealed.ok) {
      try {
        bound.stop();
      } catch (stopError) {
        return err({
          reason: `${sealed.error.reason} (stopping unsealed socket failed: ${messageOf(stopError)})`,
        });
      }
      return sealed;
    }
  }
  return ok({ socketPath: request.socketPath, stop: (): Promise<void> => stopBound(bound) });
}

/** The listener both apps' `SocketListener` ports are made of, over the app's own transport and path types. */
export function createSocketListener<Transport, Path extends string>(
  options: SocketListenerOptions<Transport>,
): SocketListener<Transport, Path> {
  return {
    listen: (
      request: ListenRequest<Transport, Path>,
    ): Promise<Result<RunningListener<Path>, ListenRefusal>> => Promise.resolve(bind(request, options)),
  };
}
