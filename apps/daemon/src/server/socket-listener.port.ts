import type { SocketPeer } from "@seatd/host/socket-peer.port";
import type { AbsolutePath } from "#kernel/absolute-path.ts";
import type { Result } from "#kernel/result.ts";

/**
 * Why `listen` refused. The listener adapter owns the lease probe and the socket file, so it
 * phrases the reason; the daemon maps it onto its own failure.
 */
export interface ListenRefusal {
  readonly reason: string;
}

/**
 * One accepted socket, as the server drives it. `write` returns how many of the bytes the
 * transport took; the rest stays queued in the connection. It throws when the socket is gone,
 * which destroys the connection (`server/SocketServer.kt:293-299`).
 */
export interface Transport {
  readonly connector?: SocketPeer;
  readonly challenge?: string;
  inspect?(): SocketPeer;
  write(bytes: Uint8Array): number;
  /** No more frames will be written. Pending bytes flush first. */
  end(): void;
  /** Tears the socket down now, dropping whatever is still pending. */
  destroy(): void;
}

/**
 * What the listener adapter calls on the server's connection. One connection object answers all
 * three, so bytes, backpressure relief and the close always land on the same state.
 */
export interface ConnectionHooks {
  /** A chunk of bytes arrived. Framing, the guard and the machines run from here. */
  received(chunk: Uint8Array): void;
  /** The socket takes bytes again. Queued frames flush from here. */
  drained(): void;
  /** The peer went away. Observers, timers and the session binding release from here. */
  closed(): void;
}

/** Builds the hooks for one accepted socket. Implemented in `server/`, called by the adapter. */
export interface ServerConnectionHandler {
  opened(transport: Transport): ConnectionHooks;
}

/** A bound socket. `stop` unbinds and stops accepting; open connections keep theirs. */
export interface RunningListener {
  readonly socketPath: AbsolutePath;
  stop(): Promise<void>;
}

/**
 * The socket boundary, in the server's own words (docs/architecture.md, unix-socket). Implemented once
 * by the unix-socket adapter, over the listener in @seatd/host that both apps share. Everything else,
 * tests included, uses the memory listener beside this port.
 */
export interface SocketListener {
  listen(request: {
    readonly socketPath: AbsolutePath;
    readonly handler: ServerConnectionHandler;
  }): Promise<Result<RunningListener, ListenRefusal>>;
}
