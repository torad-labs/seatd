import { socketPathBytesOf } from "../host-platform.ts";
import { settleSocketPath, socketPathRefusal } from "../posix/socket-settle.ts";
import { err, ok, type Result } from "../result.ts";
import type { HeldLease, LeaseRefused, SocketLease } from "../socket-lease.port.ts";
import {
  abstractNameOf,
  type BoundName,
  canonicalPathOf,
  holdNames,
  releaseNames,
  shownName,
} from "./abstract-names.ts";

/*
 * The one-holder-per-socket lease over Linux's abstract unix sockets (.dev/plans/macos-support, milestone 05), the
 * daemon's and the holder's alike. A lease name is a prefix plus the hex SHA-256 of the canonical parent folder
 * joined to the socket's base name (`abstract-names.ts`), so two links to one folder name one lease and any path fits
 * the abstract namespace's length limit (`server/SocketServer.kt:595-612,681-718`). A lease may hold several names
 * over that digest, bound in the order given: the daemon holds `\0torad-seatd-`, which every daemon before 10e takes,
 * then seatd's own `\0seatd-lease-` (docs/cli-reference.md section 4), so an older daemon and this one still exclude each
 * other. Holding every name is holding the lease. A bind the kernel refuses is `held`, and the names taken before it
 * are released. The kernel drops an abstract name when its last descriptor closes, so a process's death releases it.
 *
 * Once the names are held the path is settled (posix/socket-settle.ts): a stale socket this user owns is removed,
 * anything else there refuses the lease. The parent folder is canonicalized and never the socket path itself, so a
 * symlink parked at the socket path cannot launder an unlink onto another target (`server/SocketServer.kt:44-56`). A
 * parent that will not canonicalize refuses the lease as `unreadable`: a weaker name would be a lease that excludes
 * nobody (`server/SocketServer.kt:703-711`).
 */

/** Binds the names in order. A refused bind releases the names taken before it, and is `held`. */
function holdLeaseNames(socketPath: string, names: readonly string[]): Result<BoundName[], LeaseRefused> {
  const bound = holdNames(names);
  if (!bound.ok) {
    return err({
      reason: "held",
      detail: `another process holds the lease for ${socketPath} under ${shownName(bound.error.name)}: ${bound.error.detail}`,
    });
  }
  return bound;
}

/** The held lease: disposing it releases the names, once. A throw from a stop rejects. */
function heldLease(bound: BoundName[]): HeldLease {
  let isReleased = false;
  return {
    [Symbol.asyncDispose]: (): Promise<void> =>
      new Promise<void>((resolve: () => void): void => {
        if (!isReleased) {
          isReleased = true;
          releaseNames(bound);
        }
        resolve();
      }),
  };
}

/** Which names a lease holds: the prefixes before the digest, in the order they are bound. */
export interface AbstractLeaseNames {
  readonly prefixes: readonly string[];
}

/** The lease over abstract names for each of `names.prefixes`: the length, then the names, then the path. */
export function createAbstractSocketLease(names: AbstractLeaseNames): SocketLease {
  const limitBytes = socketPathBytesOf("linux");
  return {
    acquire: async (socketPath: string): Promise<Result<HeldLease, LeaseRefused>> => {
      const tooLong = socketPathRefusal(socketPath, limitBytes);
      if (tooLong !== undefined) {
        return err(tooLong);
      }
      const identity = canonicalPathOf(socketPath);
      if (!identity.ok) {
        return err({
          reason: "unreadable",
          detail: `the parent of ${socketPath} cannot be canonicalized: ${identity.error}; nothing was removed`,
        });
      }
      const bound = holdLeaseNames(
        socketPath,
        names.prefixes.map((prefix) => abstractNameOf(prefix, identity.value)),
      );
      if (!bound.ok) {
        return bound;
      }
      const refusal = await settleSocketPath(socketPath);
      if (refusal !== undefined) {
        releaseNames(bound.value);
        return err(refusal);
      }
      return ok(heldLease(bound.value));
    },
  };
}
