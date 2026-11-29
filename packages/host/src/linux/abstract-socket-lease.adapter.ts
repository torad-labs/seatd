import { realpathSync } from "node:fs";
import { socketPathBytesOf } from "../host-platform.ts";
import { settleSocketPath, socketPathRefusal } from "../posix/socket-settle.ts";
import { err, ok, type Result } from "../result.ts";
import type { HeldLease, LeaseRefused, SocketLease } from "../socket-lease.port.ts";

/*
 * The one-holder-per-socket lease over Linux's abstract unix sockets (.dev/plans/macos-support, milestone 05), the
 * daemon's and the holder's alike. A lease name is a prefix plus the hex SHA-256 of the canonical parent folder
 * joined to the socket's base name, so two links to one folder name one lease and any path fits the abstract
 * namespace's length limit (`server/SocketServer.kt:595-612,681-718`). A lease may hold several names over that
 * digest, bound in the order given: the daemon holds `\0torad-seatd-`, which every daemon before 10e takes, then
 * seatd's own `\0seatd-lease-` (18-names.md section 4), so an older daemon and this one still exclude each other.
 * Holding every name is holding the lease. A bind the kernel refuses is `held`, and the names taken before it are
 * released. The kernel drops an abstract name when its last descriptor closes, so a process's death releases it.
 *
 * Once the names are held the path is settled (posix/socket-settle.ts): a stale socket this user owns is removed,
 * anything else there refuses the lease. The parent folder is canonicalized with `realpathSync`, POSIX-split with no
 * `node:path`, and never the socket path itself, so a symlink parked at the socket path cannot launder an unlink onto
 * another target (`server/SocketServer.kt:44-56`). A parent that will not canonicalize refuses the lease as
 * `unreadable`: a weaker name would be a lease that excludes nobody (`server/SocketServer.kt:703-711`).
 */

function readMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

/** An abstract name as `ss -xl` shows it, with `@` for the leading NUL. */
function shownName(name: string): string {
  return `@${name.slice(1)}`;
}

/** The socket's parent folder, POSIX-split so the result cannot drift with a runtime's path semantics. */
function parentDirOf(socketPath: string): string {
  const separator = socketPath.lastIndexOf("/");
  if (separator < 0) {
    return ".";
  }
  if (separator === 0) {
    return "/";
  }
  return socketPath.slice(0, separator);
}

/** The canonical parent plus the socket's base name, which every lease name hashes. */
function canonicalIdentityOf(socketPath: string): Result<string, LeaseRefused> {
  let canonicalParent: string;
  try {
    canonicalParent = realpathSync(parentDirOf(socketPath));
  } catch (error) {
    return err({
      reason: "unreadable",
      detail: `the parent of ${socketPath} cannot be canonicalized: ${readMessage(error)}; nothing was removed`,
    });
  }
  const base = socketPath.slice(socketPath.lastIndexOf("/") + 1);
  if (canonicalParent === "/") {
    return ok(`/${base}`);
  }
  return ok(`${canonicalParent}/${base}`);
}

/**
 * Binds one abstract name. Any failure means another process holds it. The lease is an election, not a service: a
 * peer that connects to the name is dropped on arrival (`server/SocketServer.kt:880`).
 */
function bindName(name: string): Result<{ stop(): void }, string> {
  try {
    const bound = Bun.listen({
      unix: name,
      socket: {
        open: (peer: Bun.Socket<undefined>): void => peer.terminate(),
        data: (): undefined => undefined,
        drain: (): undefined => undefined,
        close: (): undefined => undefined,
        error: (peer: Bun.Socket<undefined>): void => peer.terminate(),
      },
    });
    bound.unref();
    return ok(bound);
  } catch (error) {
    return err(readMessage(error));
  }
}

interface Bound {
  stop(): void;
}

/** Stops every bound name once, in the order they were bound. */
function releaseAll(bound: Bound[]): void {
  for (const name of bound.splice(0)) {
    name.stop();
  }
}

/** Binds the names in order. A refused bind releases the names taken before it, and is `held`. */
function holdNames(socketPath: string, names: readonly string[]): Result<Bound[], LeaseRefused> {
  const bound: Bound[] = [];
  for (const name of names) {
    const taken = bindName(name);
    if (!taken.ok) {
      releaseAll(bound);
      return err({
        reason: "held",
        detail: `another process holds the lease for ${socketPath} under ${shownName(name)}: ${taken.error}`,
      });
    }
    bound.push(taken.value);
  }
  return ok(bound);
}

/** The held lease: disposing it releases the names, once. A throw from a stop rejects. */
function heldLease(bound: Bound[]): HeldLease {
  let isReleased = false;
  return {
    [Symbol.asyncDispose]: (): Promise<void> =>
      new Promise<void>((resolve: () => void): void => {
        if (!isReleased) {
          isReleased = true;
          releaseAll(bound);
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
      const identity = canonicalIdentityOf(socketPath);
      if (!identity.ok) {
        return identity;
      }
      const hasher = new Bun.CryptoHasher("sha256");
      hasher.update(identity.value);
      const digest = hasher.digest("hex");
      const bound = holdNames(
        socketPath,
        names.prefixes.map((prefix) => `\0${prefix}${digest}`),
      );
      if (!bound.ok) {
        return bound;
      }
      const refusal = await settleSocketPath(socketPath);
      if (refusal !== undefined) {
        releaseAll(bound.value);
        return err(refusal);
      }
      return ok(heldLease(bound.value));
    },
  };
}
