import type { RawFrame } from "@seatd/holder-protocol/holder-frames";
import type { Result } from "#kernel/result.ts";

/** Why `listen` refused, as the listener adapter phrases it. */
export interface ListenRefusal {
  readonly reason: string;
}

/**
 * One accepted socket, as the server drives it. `write` returns how many of the bytes the socket took; the rest
 * stays queued in the connection until `drained`. It throws when the socket is gone.
 */
export interface Transport {
  control?: {
    challenge(hello: RawFrame): Uint8Array;
    check(frame: RawFrame): "accepted" | "pending" | "invalid" | "confirmed";
  };
  write(bytes: Uint8Array): number;
  /** No more bytes will be written: the socket closes once its own buffer is sent. */
  end(): void;
  /** Tears the socket down now, dropping whatever is still pending. */
  destroy(): void;
}

/** What the listener adapter calls on one connection: bytes in, room again, and the end. */
export interface ConnectionHooks {
  received(chunk: Uint8Array): void;
  drained(): void;
  closed(): void;
}

/** Builds the hooks for one accepted socket. Implemented in `server/`, called by the adapter. */
export interface ServerConnectionHandler {
  opened(transport: Transport): ConnectionHooks;
}

/** A bound socket. `stop` unbinds and stops accepting; open connections keep theirs. */
export interface RunningListener {
  readonly socketPath: string;
  stop(): Promise<void>;
}

/** The socket boundary, implemented once by the unix-socket adapter, the only file that calls `Bun.listen`. */
export interface SocketListener {
  listen(request: {
    readonly socketPath: string;
    readonly handler: ServerConnectionHandler;
  }): Promise<Result<RunningListener, ListenRefusal>>;
}
