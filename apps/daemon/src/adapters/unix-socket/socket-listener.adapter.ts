import type { InspectPeer, SocketPeer } from "@seatd/host/socket-peer.port";
import { createSocketListener } from "@seatd/host/unix-socket-listener.adapter";
import type { AbsolutePath } from "#kernel/absolute-path.ts";
import type { Result } from "#kernel/result.ts";
import type { ListenRefusal, SocketListener, Transport } from "#server/socket-listener.port.ts";

type OpenPeer = Bun.Socket<undefined>;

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

interface UnixSocketListenerOptions {
  /** Puts the caller's own handler in front of Bun's callbacks. */
  readonly wrap?: ((wire: Bun.SocketHandler<undefined>) => Bun.SocketHandler<undefined>) | undefined;
  readonly inspect?: InspectPeer;
  /** Seals the bound socket file, or refuses the listen. */
  seal?(socketPath: string): Result<void, ListenRefusal>;
}

/** The real `SocketListener`, over the port's own shapes. */
export function createUnixSocketListener(options: UnixSocketListenerOptions = {}): SocketListener {
  return createSocketListener<Transport, AbsolutePath>({
    ...options,
    transportOf: (peer: OpenPeer, socketPath: string): Transport =>
      transportOf(peer, socketPath, options.inspect),
  });
}
