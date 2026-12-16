import type { Result } from "./result.ts";

/*
 * One holder per path, for a path that is not a socket: a folder one process works in and another may take over once
 * the first is gone. It is the election the socket lease makes (`socket-lease.port.ts`) with nothing else: no length
 * limit, since nothing is bound at the path, and nothing at the path is ever looked at or removed. The host gives the
 * lease back when its holder ends, however it ends, and never because time has passed: a holder that hangs holds it.
 * Linux holds it as an abstract socket name, macOS as a lock on a file beside the path. Its suite is
 * path-lease.contract.ts.
 *
 * The lease says who may act on the path, never what is there. Whoever takes a lease another process held reads the
 * path again under it: the earlier holder may have changed or removed what was there.
 */

/**
 * Why the lease was not taken. `held`: another holder has it, in this process or another. `absent`: nothing leased
 * the path before, or its last holder retired the lease with the path. `unreadable`: the path's parent cannot be
 * resolved, or the host would not make the lease.
 */
export interface PathLeaseRefused {
  readonly reason: "held" | "absent" | "unreadable";
  readonly detail: string;
}

/** Holding it is holding the lease. Giving it back either way is done once, and a second call does nothing. */
export interface HeldPathLease {
  /** Gives the lease back and leaves what the lease keeps beside the path for the next holder. */
  release(): void;
  /** Gives back the lease of a path its holder has removed: what the lease kept beside the path goes with it. */
  retire(): void;
}

/** Neither call waits: a lease another holder has is refused at once. */
export interface PathLease {
  /** Takes the lease of a path about to be made, which nothing has leased before. */
  begin(path: string): Result<HeldPathLease, PathLeaseRefused>;
  /** Takes the lease of a path a holder began before. */
  take(path: string): Result<HeldPathLease, PathLeaseRefused>;
}
