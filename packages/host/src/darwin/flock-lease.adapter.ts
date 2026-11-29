import { closeSync, openSync } from "node:fs";
import { socketPathBytesOf } from "../host-platform.ts";
import { settleSocketPath, socketPathRefusal } from "../posix/socket-settle.ts";
import { err, ok, type Result } from "../result.ts";
import type { HeldLease, LeaseRefused, SocketLease } from "../socket-lease.port.ts";

/*
 * The one-holder-per-socket lease on macOS (.dev/plans/macos-support, milestone 12), the daemon's and the holder's
 * alike. macOS has no abstract sockets, so the lease of `<socket path>` is an exclusive advisory lock on the file
 * `<socket path>.lock` beside it, taken by the open itself (`O_EXLOCK`) without waiting (`O_NONBLOCK`): a lock another
 * process holds makes the open fail at once with EAGAIN. The lock belongs to the open file, so the kernel drops it
 * when the process ends, however it ends, which is the property Linux's abstract name has. The descriptor is opened
 * close-on-exec, so a child the holder starts never keeps the lease. Two links to one folder name one file, so they
 * take one lease. The lock file is never removed: removing it while another process waits to open the old one would
 * let two holders each lock a different file of the same name.
 *
 * Once the lock is held the path is settled (posix/socket-settle.ts): a stale socket this user owns is removed,
 * anything else there refuses the lease. Nothing is removed without the lock.
 */

/** Darwin's `sys/fcntl.h`. Node's constants carry no O_EXLOCK, and a test on Linux would read Linux's others. */
const O_RDWR = 0x2;
const O_NONBLOCK = 0x4;
const O_EXLOCK = 0x20;
const O_NOFOLLOW = 0x1_00;
const O_CREAT = 0x2_00;
const O_CLOEXEC = 0x1_00_00_00;
/** Distinct bits, so their sum is their union (the rules refuse bitwise operators). */
const LOCK_FLAGS: number = O_RDWR + O_NONBLOCK + O_EXLOCK + O_NOFOLLOW + O_CREAT + O_CLOEXEC;
const LOCK_MODE = 0o600;
/** What `open` answers where the file system keeps no advisory locks, as a network one may not. */
const NO_LOCKS = new Set(["ENOTSUP", "EOPNOTSUPP", "ENOLCK"]);

function readErrorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code: unknown = error.code;
    if (typeof code === "string") {
      return code;
    }
  }
  return undefined;
}

function readMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

/** Opens the lock file with its lock, or says why not. */
function lock(socketPath: string): Result<number, LeaseRefused> {
  const lockPath = `${socketPath}.lock`;
  try {
    return ok(openSync(lockPath, LOCK_FLAGS, LOCK_MODE));
  } catch (error) {
    const code = readErrorCode(error);
    if (code === "EAGAIN" || code === "EWOULDBLOCK") {
      return err({
        reason: "held",
        detail: `another process holds the lease for ${socketPath} by locking ${lockPath}`,
      });
    }
    if (code !== undefined && NO_LOCKS.has(code)) {
      return err({
        reason: "unreadable",
        detail: `${lockPath} cannot be locked (${code}): seatd's state folder must be on a local disk, and one on a network file system is not supported`,
      });
    }
    return err({
      reason: "unreadable",
      detail: `${lockPath} cannot be opened: ${readMessage(error)}; nothing was removed`,
    });
  }
}

/** The held lease: disposing it closes the lock file's descriptor, which gives the lock back, once. */
function heldLease(descriptor: number): HeldLease {
  let isReleased = false;
  return {
    [Symbol.asyncDispose]: (): Promise<void> =>
      new Promise<void>((resolve: () => void): void => {
        if (!isReleased) {
          isReleased = true;
          closeSync(descriptor);
        }
        resolve();
      }),
  };
}

/** The lease over a lock file beside each socket: the length, then the lock, then the path. */
export function createFlockLease(): SocketLease {
  const limitBytes = socketPathBytesOf("darwin");
  return {
    acquire: async (socketPath: string): Promise<Result<HeldLease, LeaseRefused>> => {
      const tooLong = socketPathRefusal(socketPath, limitBytes);
      if (tooLong !== undefined) {
        return err(tooLong);
      }
      const locked = lock(socketPath);
      if (!locked.ok) {
        return locked;
      }
      const refusal = await settleSocketPath(socketPath);
      if (refusal !== undefined) {
        closeSync(locked.value);
        return err(refusal);
      }
      return ok(heldLease(locked.value));
    },
  };
}
