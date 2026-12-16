import { closeSync, fstatSync, lstatSync, openSync, unlinkSync } from "node:fs";
import { err, ok, type Result } from "../result.ts";

/*
 * A file opened with its exclusive advisory lock, on macOS: what the socket lease (`flock-lease.adapter.ts`) and the
 * path lease (`flock-path-lease.adapter.ts`) are both made of. The lock is taken by the open itself (`O_EXLOCK`)
 * without waiting (`O_NONBLOCK`): a lock another holder has makes the open fail at once with EAGAIN. The lock belongs
 * to the open file, so the kernel drops it when the process ends, however it ends. The descriptor is opened
 * close-on-exec, so a child the holder starts never keeps the lock, and no link is followed to the file.
 */

/** Darwin's `sys/fcntl.h`. Node's constants carry no O_EXLOCK, and a test on Linux would read Linux's others. */
const O_RDWR = 0x2;
const O_NONBLOCK = 0x4;
const O_EXLOCK = 0x20;
const O_NOFOLLOW = 0x1_00;
const O_CREAT = 0x2_00;
const O_EXCL = 0x8_00;
const O_CLOEXEC = 0x1_00_00_00;
/** Distinct bits, so their sum is their union (the rules refuse bitwise operators). */
const EXISTING: number = O_RDWR + O_NONBLOCK + O_EXLOCK + O_NOFOLLOW + O_CLOEXEC;
const LOCK_MODE = 0o600;
/** What `open` answers where the file system keeps no advisory locks, as a network one may not. */
const NO_LOCKS = new Set(["ENOTSUP", "EOPNOTSUPP", "ENOLCK"]);

/**
 * Which file the lock is taken on: `made` is one this open makes if none is there; `new` is one this open must make;
 * `existing` is one already there.
 */
type LockedFile = "made" | "new" | "existing";

const FLAGS: Readonly<Record<LockedFile, number>> = {
  made: EXISTING + O_CREAT,
  new: EXISTING + O_CREAT + O_EXCL,
  existing: EXISTING,
};

/**
 * Why the file was not locked. `held`: another holder has its lock. `absent`: no file is there for `existing`.
 * `present`: one is there for `new`. `noLocks`: the file system keeps none. `failed`: anything else `open` said.
 */
interface LockRefused {
  readonly kind: "held" | "absent" | "present" | "noLocks" | "failed";
  readonly code: string | undefined;
  readonly message: string;
}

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

function kindOf(code: string | undefined): LockRefused["kind"] {
  if (code === "EAGAIN" || code === "EWOULDBLOCK") {
    return "held";
  }
  if (code === "ENOENT") {
    return "absent";
  }
  if (code === "EEXIST") {
    return "present";
  }
  if (code !== undefined && NO_LOCKS.has(code)) {
    return "noLocks";
  }
  return "failed";
}

/** Opens `lockPath` with its lock and answers the descriptor that holds it, or says why not. */
function openLocked(lockPath: string, file: LockedFile): Result<number, LockRefused> {
  try {
    return ok(openSync(lockPath, FLAGS[file], LOCK_MODE));
  } catch (error) {
    const code = readErrorCode(error);
    return err({ kind: kindOf(code), code, message: readMessage(error) });
  }
}

/**
 * Whether the file `descriptor` has open is the one at `lockPath` now. A file opened a moment before its holder
 * removed it is locked by the open all the same, and locks nothing anybody else will open.
 */
function isFileAt(descriptor: number, lockPath: string): boolean {
  try {
    const held = fstatSync(descriptor);
    const named = lstatSync(lockPath);
    return held.dev === named.dev && held.ino === named.ino;
  } catch (error) {
    if (readErrorCode(error) === "ENOENT") {
      return false;
    }
    throw error;
  }
}

/** Gives the lock back by closing the descriptor that holds it. */
function closeLocked(descriptor: number): void {
  closeSync(descriptor);
}

/** Removes the lock file while its lock is held, then gives the lock back: nobody opens that file again. */
function removeLocked(descriptor: number, lockPath: string): void {
  try {
    if (isFileAt(descriptor, lockPath)) {
      unlinkSync(lockPath);
    }
  } finally {
    closeSync(descriptor);
  }
}

export type { LockedFile, LockRefused };
export { closeLocked, isFileAt, openLocked, removeLocked };
