import type { Result } from "./result.ts";

/*
 * One holder per socket path (.dev/plans/macos-support, milestone 05): the daemon and the holder each take the lease
 * for their socket before they touch it, and the host gives it back when the process ends, however it ends. Linux
 * holds it as abstract socket names, macOS as a lock on a file beside the socket (milestone 12). Its suite is
 * socket-lease.contract.ts.
 */

/**
 * Why the lease was not taken. `held`: another process holds it, a live daemon or a squatter. `tooLong`: the path is
 * longer than this host binds. `livePeer`, `foreignOwner` and `notASocket` say what sits at the path, which is never
 * removed (`server/SocketServer.kt:1782-1797`). `unreadable`: the path cannot be read, or a stale socket there that
 * this user owns cannot be removed. Nothing is removed in any of these cases.
 */
export interface LeaseRefused {
  readonly reason: "held" | "tooLong" | "livePeer" | "foreignOwner" | "notASocket" | "unreadable";
  readonly detail: string;
}

/** Holding it is holding the lease. Disposing it gives the lease back, once. */
export interface HeldLease extends AsyncDisposable {}

/**
 * Once the lease is held, a stale socket this user owns at the path is removed, so the listener can bind; nothing is
 * removed without the lease (`server/SocketServer.kt:595-906`).
 */
export interface SocketLease {
  acquire(socketPath: string): Promise<Result<HeldLease, LeaseRefused>>;
}
