import type { Result } from "@seatd/host/result";
import { createSocketListener } from "@seatd/host/unix-socket-listener.adapter";
import type { ListenRefusal, SocketListener, Transport } from "#server/socket-listener.port.ts";
import { type ControllerOptions, controlChannel } from "./control-channel.adapter.ts";

type OpenPeer = Bun.Socket<undefined>;

function transportOf(peer: OpenPeer, socketPath: string, controller?: ControllerOptions): Transport {
  let fd = -1;
  if ("fd" in peer && typeof peer.fd === "number") {
    ({ fd } = peer);
  }
  return {
    ...(controller !== undefined && { control: controlChannel(fd, controller) }),
    write: (bytes: Uint8Array): number => {
      const taken = peer.write(bytes);
      if (taken < 0) {
        throw new Error(`the socket at ${socketPath} is gone`);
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
  readonly controller?: ControllerOptions;
  /** Seals the bound socket file, or refuses the listen. */
  seal?(socketPath: string): Result<void, ListenRefusal>;
}

/** The real `SocketListener`, over the port's own shapes. */
export function createUnixSocketListener(options: UnixSocketListenerOptions = {}): SocketListener {
  return createSocketListener<Transport, string>({
    ...options,
    transportOf: (peer: OpenPeer, socketPath: string): Transport =>
      transportOf(peer, socketPath, options.controller),
  });
}
