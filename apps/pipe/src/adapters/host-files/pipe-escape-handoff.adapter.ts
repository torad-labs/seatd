import { closeSync, constants, fstatSync, mkdtempSync, openSync, rmSync, unlinkSync } from "node:fs";
import {
  type PrivateFileFailure,
  replacePrivateFile,
  writePrivateFile,
} from "@seatd/host/files/private-file";
import { codeOf, hasErrorCode, messageOf } from "@seatd/protocol/thrown-error";
import type { HandoffClaim } from "../../pipe/pipe-escape-handoff.policy.ts";
import { readBounded } from "./private-record.adapter.ts";
import { noteWritten } from "./replace-file.adapter.ts";

/*
 * Confined `node:fs` for the no-new-privileges escape's hand-off folder: the folder holds the launch's whole
 * forwarded environment, the desktop key in it, in a place the launcher does not choose alone (the runtime folder, or
 * a temp folder the environment names, which another user could share). So the folder is made fresh and owner-only
 * under an unpredictable name, its files are created owner-only and only when absent, and a file is only ever read
 * when it is the file this launch could have written: no link is followed, and what is opened must be a regular file
 * of the reader's own uid at mode 0600. Bun's file API can say none of that. `.dependency-cruiser.mjs` holds the
 * exception.
 *
 * The environment file is also the launch's claim ticket: unlinking it is atomic, so exactly one side can win
 * it. The run inside unlinks it only after a checked read and a published ready file, and launches only if
 * that unlink succeeded, so a claim it wins always has its pid already standing for the launcher; the outer
 * launcher attempts its own unlink on a stop or when the runner ends. Only a won unlink allows a fallback;
 * an absent ticket plus a published pid identifies the child as the claimant.
 */

const OWNER_ONLY = 0o600;
const PERMISSION_BITS = 0o777;
const MAX_HANDOFF_BYTES = 1_048_576;
/** Read a file without following a link and without blocking on a FIFO put in its place. */
const READ_ONLY_NO_FOLLOW: number = constants.O_RDONLY + constants.O_NOFOLLOW + constants.O_NONBLOCK;

/**
 * A file system without hard links refuses the link that puts a new file at its name: Linux's vfat with EPERM, and
 * macOS's FAT and ExFAT with ENOTSUP.
 */
const HANDOFF_WRITE_FAILURE_CODES: ReadonlySet<string> = new Set([
  "EEXIST",
  "ENOENT",
  "ENOTDIR",
  "EACCES",
  "EPERM",
  "ENOTSUP",
  "EROFS",
  "ENOSPC",
  "EISDIR",
  "ELOOP",
  "ENAMETOOLONG",
  "EXDEV",
  "EBUSY",
]);
const HANDOFF_READ_REFUSED_CODES: ReadonlySet<string> = new Set([
  "EAGAIN",
  "EWOULDBLOCK",
  "EIO",
  "EISDIR",
  "EACCES",
  "EPERM",
  "EINVAL",
]);

/**
 * Makes a fresh folder on `prefix`, owner-only with an unpredictable name, answering its path, or nothing when
 * it cannot be made.
 */
function createHandoffDirSync(prefix: string): string | undefined {
  try {
    return mkdtempSync(prefix);
  } catch (error: unknown) {
    if (hasErrorCode(error, HANDOFF_WRITE_FAILURE_CODES)) {
      return undefined;
    }
    throw error;
  }
}

/**
 * Whether a whole-file write stands written: false for a failure the hand-off expects of a folder it does not choose
 * alone (the name taken, the folder gone or closed, the disk full); anything else is thrown.
 */
function stands(failure: PrivateFileFailure): boolean {
  if (failure.leftover !== undefined) {
    process.stderr.write(`seatd-pipe: failed to remove ${failure.leftover}\n`);
  }
  if (hasErrorCode(failure.cause, HANDOFF_WRITE_FAILURE_CODES)) {
    return false;
  }
  throw failure.cause;
}

/** Writes the hand-off file that carries the forwarded environment: new, owner-only, never replacing one there. */
function writeHandoffSync(path: string, contents: string): boolean {
  const written = writePrivateFile(path, new TextEncoder().encode(contents), {
    mode: OWNER_ONLY,
    unique: crypto.randomUUID(),
  });
  if (written.ok) {
    noteWritten(path, written.value);
    return true;
  }
  return stands(written.error);
}

/**
 * Publishes `text` at `path` whole, through the host's one whole-file replace: written beside its place and renamed
 * into it, so a reader never reads it half-written, and a link planted at its place is replaced, never followed.
 * Answers whether it stands written.
 */
function publishSync(path: string, text: string): boolean {
  const replaced = replacePrivateFile(path, new TextEncoder().encode(text), {
    mode: OWNER_ONLY,
    unique: crypto.randomUUID(),
  });
  if (replaced.ok) {
    noteWritten(path, replaced.value);
    return true;
  }
  return stands(replaced.error);
}

/**
 * Writes the ready file with the pid of the run inside, so the outer launcher knows where its stops belong
 * before that run's claim can make the launch its own, answering whether it stands written: a run that cannot
 * say where it is must not claim the launch, or the outer launcher cannot answer for it. Its text is the pid and
 * a newline, as every build has written it and every build's launcher reads it.
 */
function writeReadySync(path: string, pid: number): boolean {
  return publishSync(path, `${pid}\n`);
}

/**
 * Writes the start of the run's life in the file beside the ready file named for its pid (`readyStartFileOf`), before
 * the ready file, answering whether it stands written.
 */
function writeReadyStartSync(path: string, start: string): boolean {
  return publishSync(path, `${start}\n`);
}

/**
 * Claims the hand-off file at `path` by unlinking it, answering whether this caller's unlink is the one that
 * landed. Only one caller can ever be told so for a file, which is the whole of the claim.
 */
function claimHandoffSync(path: string): HandoffClaim {
  try {
    unlinkSync(path);
    return "claimed";
  } catch (error) {
    if (codeOf(error) === "ENOENT") {
      return "absent";
    }
    return "failed";
  }
}

/**
 * The text of the hand-off or ready file at `path`, for a reader of uid `uid`, read only if it is a file this launch
 * could have written: opened without following a link or blocking on a FIFO, a regular file owned by `uid` at mode
 * 0600 within the byte cap. Nothing, unread, for anything else there or when no file is.
 *
 * Whatever is there is left standing: reading claims nothing, so the run inside can publish its ready file before its
 * unlink makes the launch its own, and a claim the launcher loses then always has that pid waiting. An untrusted file
 * is left for the launcher's own claim and the folder's removal to settle: unlinking it here would read to the
 * launcher as a claim this run never made.
 */
function readHandoffSync(path: string, uid: number): string | undefined {
  let descriptor: number;
  try {
    descriptor = openSync(path, READ_ONLY_NO_FOLLOW);
  } catch (error: unknown) {
    // Whatever the file system's reason, there is no file here that can be trusted.
    if (codeOf(error) === undefined) {
      throw error;
    }
    return undefined;
  }
  try {
    const stats = fstatSync(descriptor);
    const isTrusted =
      stats.isFile() &&
      stats.size <= MAX_HANDOFF_BYTES &&
      stats.uid === uid &&
      stats.mode % (PERMISSION_BITS + 1) === OWNER_ONLY;
    if (!isTrusted) {
      return undefined;
    }
    return readBounded(descriptor, MAX_HANDOFF_BYTES);
  } catch (error: unknown) {
    if (hasErrorCode(error, HANDOFF_READ_REFUSED_CODES)) {
      return undefined;
    }
    throw error;
  } finally {
    closeSync(descriptor);
  }
}

/** Removes the hand-off folder and everything in it, saying nothing when it is already gone. */
function removeHandoffDirSync(dir: string): void {
  try {
    rmSync(dir, { force: true, recursive: true });
  } catch (error: unknown) {
    process.stderr.write(`seatd-pipe: failed to remove hand-off dir ${dir}: ${messageOf(error)}\n`);
  }
}

export {
  claimHandoffSync,
  createHandoffDirSync,
  readHandoffSync,
  removeHandoffDirSync,
  writeHandoffSync,
  writeReadyStartSync,
  writeReadySync,
};
