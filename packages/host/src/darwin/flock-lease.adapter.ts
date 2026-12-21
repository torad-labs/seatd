import { socketPathBytesOf } from "../host-platform.ts";
import { foreignPathRefusal, settleSocketPath, socketPathRefusal } from "../posix/socket-settle.ts";
import { err, ok, type Result } from "../result.ts";
import type { HeldLease, LeaseRefused, SocketLease } from "../socket-lease.port.ts";
import { closeLocked, openLocked } from "./exlock-file.ts";

/*
 * The one-holder-per-socket lease on macOS (.dev/plans/macos-support, milestone 12), the daemon's and the holder's
 * alike. macOS has no abstract sockets, so the lease of `<socket path>` is an exclusive advisory lock on the file
 * `<socket path>.lock` beside it, taken by the open itself without waiting (`exlock-file.ts`): a lock another
 * process holds makes the open fail at once. The lock belongs to the open file, so the kernel drops it
 * when the process ends, however it ends, which is the property Linux's abstract name has. The descriptor is opened
 * close-on-exec, so a child the holder starts never keeps the lease. Two links to one folder name one file, so they
 * take one lease. The lock file is never removed: removing it while another process waits to open the old one would
 * let two holders each lock a different file of the same name.
 *
 * Once the lock is held the path is settled (posix/socket-settle.ts): a stale socket this user owns is removed,
 * anything else there refuses the lease. Nothing is removed without the lock. Where no lock file is there yet, the
 * path is looked at first, so a root another program answers in is refused before the lock file is made in it (#157).
 */

/**
 * The refusal of a root another program uses, found before the lock file is made there. It is asked only where no lock
 * file is there, since every seatd makes its lock before it binds, and the lock file is looked for again after, so a
 * seatd that made its lock meanwhile is met through the lock as before. Nothing is written or removed.
 */
async function unmarkedRefusal(socketPath: string): Promise<LeaseRefused | undefined> {
  const lockFile = Bun.file(`${socketPath}.lock`);
  if (await lockFile.exists()) {
    return undefined;
  }
  const refused = await foreignPathRefusal(socketPath);
  if (refused === undefined || (await lockFile.exists())) {
    return undefined;
  }
  return refused;
}

/** Opens the lock file with its lock, or says why not. */
function lock(socketPath: string): Result<number, LeaseRefused> {
  const lockPath = `${socketPath}.lock`;
  const locked = openLocked(lockPath, "made");
  if (locked.ok) {
    return locked;
  }
  const refused = locked.error;
  if (refused.kind === "held") {
    return err({
      reason: "held",
      detail: `another process holds the lease for ${socketPath} by locking ${lockPath}`,
    });
  }
  if (refused.kind === "noLocks") {
    return err({
      reason: "unreadable",
      detail: `${lockPath} cannot be locked (${refused.code}): seatd's state folder must be on a local disk, and one on a network file system is not supported`,
    });
  }
  return err({
    reason: "unreadable",
    detail: `${lockPath} cannot be opened: ${refused.message}; nothing was removed`,
  });
}

/** The held lease: disposing it closes the lock file's descriptor, which gives the lock back, once. */
function heldLease(descriptor: number): HeldLease {
  let isReleased = false;
  return {
    [Symbol.asyncDispose]: (): Promise<void> =>
      new Promise<void>((resolve: () => void): void => {
        if (!isReleased) {
          isReleased = true;
          closeLocked(descriptor);
        }
        resolve();
      }),
  };
}

/** The lease over a lock file beside each socket: the length, a look at an unmarked root, the lock, then the path. */
export function createFlockLease(): SocketLease {
  const limitBytes = socketPathBytesOf("darwin");
  return {
    acquire: async (socketPath: string): Promise<Result<HeldLease, LeaseRefused>> => {
      const tooLong = socketPathRefusal(socketPath, limitBytes);
      if (tooLong !== undefined) {
        return err(tooLong);
      }
      const foreign = await unmarkedRefusal(socketPath);
      if (foreign !== undefined) {
        return err(foreign);
      }
      const locked = lock(socketPath);
      if (!locked.ok) {
        return locked;
      }
      const refusal = await settleSocketPath(socketPath);
      if (refusal !== undefined) {
        closeLocked(locked.value);
        return err(refusal);
      }
      return ok(heldLease(locked.value));
    },
  };
}
