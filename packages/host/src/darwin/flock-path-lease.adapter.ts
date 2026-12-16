import type { HeldPathLease, PathLease, PathLeaseRefused } from "../path-lease.port.ts";
import { err, ok, type Result } from "../result.ts";
import { closeLocked, isFileAt, type LockRefused, openLocked, removeLocked } from "./exlock-file.ts";

/*
 * The one-holder-per-path lease on macOS (`path-lease.port.ts`): an exclusive advisory lock on the file
 * `<path>.lock` beside the path, never inside it, so removing what is at the path never removes the lock
 * (`exlock-file.ts`). The kernel drops the lock when its holder ends, however it ends.
 *
 * Beginning a lease makes the lock file, which must not be there; taking one opens the file that is there and never
 * makes it, so a path nobody leased, or one whose lease was retired, is `absent`. Retiring a lease removes the lock
 * file with its lock held. A taker that opened the file a moment before it was removed holds a lock on nothing, which
 * it finds by comparing the file it has open with the one at the name, and is `absent` too.
 */

function refusalOf(path: string, lockPath: string, refused: LockRefused): PathLeaseRefused {
  if (refused.kind === "held") {
    return { reason: "held", detail: `another holder has the lease for ${path} by locking ${lockPath}` };
  }
  if (refused.kind === "absent") {
    return { reason: "absent", detail: `nothing holds a lease for ${path}: ${lockPath} is not there` };
  }
  if (refused.kind === "present") {
    return { reason: "held", detail: `${path} was leased before: ${lockPath} is already there` };
  }
  return { reason: "unreadable", detail: `${lockPath} cannot be locked: ${refused.message}` };
}

function heldLease(descriptor: number, lockPath: string): HeldPathLease {
  let isOver = false;
  const once = (end: () => void): void => {
    if (!isOver) {
      isOver = true;
      end();
    }
  };
  return {
    release: (): void => once((): void => closeLocked(descriptor)),
    retire: (): void => once((): void => removeLocked(descriptor, lockPath)),
  };
}

export function createFlockPathLease(): PathLease {
  return {
    begin: (path: string): Result<HeldPathLease, PathLeaseRefused> => {
      const lockPath = `${path}.lock`;
      const locked = openLocked(lockPath, "new");
      if (!locked.ok && locked.error.kind === "absent") {
        // Nothing is opened that is not made here, so what is not there is the folder the lock file goes in.
        return err({
          reason: "unreadable",
          detail: `the parent of ${path} is not there: ${locked.error.message}`,
        });
      }
      if (!locked.ok) {
        return err(refusalOf(path, lockPath, locked.error));
      }
      return ok(heldLease(locked.value, lockPath));
    },
    take: (path: string): Result<HeldPathLease, PathLeaseRefused> => {
      const lockPath = `${path}.lock`;
      const locked = openLocked(lockPath, "existing");
      if (!locked.ok) {
        return err(refusalOf(path, lockPath, locked.error));
      }
      if (!isFileAt(locked.value, lockPath)) {
        closeLocked(locked.value);
        return err({ reason: "absent", detail: `the lease for ${path} was retired: ${lockPath} is gone` });
      }
      return ok(heldLease(locked.value, lockPath));
    },
  };
}
