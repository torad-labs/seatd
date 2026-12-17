import {
  closeSync,
  constants,
  fstatSync,
  mkdtempSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import type { HandoffClaim, HandoffRead } from "../../pipe/pipe-escape-handoff.policy.ts";

/*
 * Confined `node:fs` for the no-new-privileges escape's hand-off folder (37-splice-bundled-seatd.md section
 * 6.2): the folder holds the launch's whole forwarded environment, the desktop key in it, in a place the
 * launcher does not choose alone (the runtime folder, or a temp folder the environment names, which another
 * user could share). So the folder is made fresh and owner-only under an unpredictable name, its files are
 * created owner-only and only when absent, and a file is only ever read when it is the file this launch could
 * have written: no link is followed, and what is opened must be a regular file of the reader's own uid at mode
 * 0600. Bun's file API can say none of that. `11-bun-native-policy.md` lists the exception.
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
const READ_CHUNK_BYTES = 16_384;
const decoder = new TextDecoder();
/** Read a file without following a link and without blocking on a FIFO put in its place. */
const READ_ONLY_NO_FOLLOW: number = constants.O_RDONLY + constants.O_NOFOLLOW + constants.O_NONBLOCK;

function writeAllBytes(descriptor: number, bytes: Uint8Array): void {
  let offset = 0;
  while (offset < bytes.byteLength) {
    offset += writeSync(descriptor, bytes, offset, bytes.byteLength - offset);
  }
}

const HANDOFF_WRITE_FAILURE_CODES: ReadonlySet<string> = new Set([
  "EEXIST",
  "ENOENT",
  "ENOTDIR",
  "EACCES",
  "EPERM",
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

function hasErrnoCode(error: unknown, codes: ReadonlySet<string>): boolean {
  return error instanceof Error && "code" in error && typeof error.code === "string" && codes.has(error.code);
}

function describeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

/**
 * Makes a fresh folder on `prefix`, owner-only with an unpredictable name, answering its path, or nothing when
 * it cannot be made.
 */
function createHandoffDirSync(prefix: string): string | undefined {
  try {
    return mkdtempSync(prefix);
  } catch (error: unknown) {
    if (hasErrnoCode(error, HANDOFF_WRITE_FAILURE_CODES)) {
      return undefined;
    }
    throw error;
  }
}

/**
 * Writes `contents` to a new file only its owner can read, answering whether it stands written. It never
 * replaces a file that is there, and a file it created but could not fill is removed again.
 */
function writeExclusiveSync(path: string, contents: string): boolean {
  let hasCreated = false;
  try {
    const descriptor = openSync(path, "wx", OWNER_ONLY);
    hasCreated = true;
    try {
      writeAllBytes(descriptor, new TextEncoder().encode(contents));
    } finally {
      closeSync(descriptor);
    }
    return true;
  } catch (error: unknown) {
    if (hasCreated) {
      removeFileSync(path);
    }
    if (hasErrnoCode(error, HANDOFF_WRITE_FAILURE_CODES)) {
      return false;
    }
    throw error;
  }
}

/** Writes the hand-off file that carries the forwarded environment. */
function writeHandoffSync(path: string, contents: string): boolean {
  return writeExclusiveSync(path, contents);
}

/**
 * Publishes `text` at `path` whole: written beside its place and renamed into it, so a reader never reads it
 * half-written, and a link planted at its place is replaced, never followed. Answers whether it stands written.
 */
function publishSync(path: string, written: { readonly pid: number; readonly text: string }): boolean {
  const temporaryPath = `${path}.${written.pid}.tmp`;
  if (!writeExclusiveSync(temporaryPath, written.text)) {
    return false;
  }
  try {
    renameSync(temporaryPath, path);
    return true;
  } catch (error: unknown) {
    removeFileSync(temporaryPath);
    if (hasErrnoCode(error, HANDOFF_WRITE_FAILURE_CODES)) {
      return false;
    }
    throw error;
  }
}

/**
 * Writes the ready file with the pid of the run inside, so the outer launcher knows where its stops belong
 * before that run's claim can make the launch its own, answering whether it stands written: a run that cannot
 * say where it is must not claim the launch, or the outer launcher cannot answer for it. Its text is the pid and
 * a newline, as every build has written it and every build's launcher reads it.
 */
function writeReadySync(path: string, pid: number): boolean {
  return publishSync(path, { pid, text: `${pid}\n` });
}

/**
 * Writes the start of the run's life in the file beside the ready file named for its pid (`readyStartFileOf`), before
 * the ready file, answering whether it stands written.
 */
function writeReadyStartSync(path: string, run: { readonly pid: number; readonly start: string }): boolean {
  return publishSync(path, { pid: run.pid, text: `${run.start}\n` });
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
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return "absent";
    }
    return "failed";
  }
}

/** What a checked read found at a hand-off path, before the caller decides what the answer means. */
type CheckedRead =
  | { readonly kind: "read"; readonly text: string }
  | { readonly kind: "refused" }
  | { readonly kind: "absent" };

function isAbsent(error: unknown): boolean {
  if (error instanceof Error && "code" in error) {
    return error.code === "ENOENT" || error.code === "ENOTDIR";
  }
  return false;
}

function readBoundedUtf8(descriptor: number, maxBytes: number): string | undefined {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const buffer = new Uint8Array(Math.min(READ_CHUNK_BYTES, maxBytes - total + 1));
    const read = readSync(descriptor, buffer, 0, buffer.byteLength, null);
    if (read === 0) {
      break;
    }
    total += read;
    if (total > maxBytes) {
      return undefined;
    }
    chunks.push(buffer.subarray(0, read));
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return decoder.decode(combined);
}

/**
 * Reads `path` only if it is a file this launch could have written: opened without following a link or blocking on a
 * FIFO, a regular file owned by `uid` at mode 0600 within the byte cap. Nothing there is `absent`; anything else found
 * there is `refused`, unread.
 */
function readCheckedSync(path: string, uid: number): CheckedRead {
  let descriptor: number;
  try {
    descriptor = openSync(path, READ_ONLY_NO_FOLLOW);
  } catch (error) {
    if (isAbsent(error)) {
      return { kind: "absent" };
    }
    return { kind: "refused" };
  }
  try {
    const stats = fstatSync(descriptor);
    const isTrusted =
      stats.isFile() &&
      stats.size <= MAX_HANDOFF_BYTES &&
      stats.uid === uid &&
      stats.mode % (PERMISSION_BITS + 1) === OWNER_ONLY;
    if (!isTrusted) {
      return { kind: "refused" };
    }
    const text = readBoundedUtf8(descriptor, MAX_HANDOFF_BYTES);
    if (text === undefined) {
      return { kind: "refused" };
    }
    return { kind: "read", text };
  } catch (error: unknown) {
    if (hasErrnoCode(error, HANDOFF_READ_REFUSED_CODES)) {
      return { kind: "refused" };
    }
    throw error;
  } finally {
    closeSync(descriptor);
  }
}

/**
 * Reads the hand-off file at `path` for a reader of uid `uid`, under the same checks, and leaves it standing:
 * reading claims nothing, so the run inside can publish its ready file before its unlink makes the launch its
 * own — a claim the launcher loses then always has that pid waiting. A file that is there but untrusted is
 * refused unread, again left where it stands, for the launcher's own claim and the folder's removal to settle:
 * unlinking it here would read to the launcher as a claim this run never made. No file at all is `absent`.
 */
function readHandoffSync(path: string, uid: number): HandoffRead {
  return readCheckedSync(path, uid);
}

/** A ready file's text under the same checks, left where it is: the folder's removal takes it. */
function readReadySync(path: string, uid: number): string | undefined {
  const read = readCheckedSync(path, uid);
  if (read.kind !== "read") {
    return undefined;
  }
  return read.text;
}

function removeFileSync(path: string): void {
  try {
    unlinkSync(path);
  } catch (error: unknown) {
    if (isAbsent(error)) {
      return;
    }
    process.stderr.write(`seatd-pipe: failed to remove hand-off file ${path}: ${describeError(error)}\n`);
  }
}

/** Removes the hand-off folder and everything in it, saying nothing when it is already gone. */
function removeHandoffDirSync(dir: string): void {
  try {
    rmSync(dir, { force: true, recursive: true });
  } catch (error: unknown) {
    if (isAbsent(error)) {
      return;
    }
    process.stderr.write(`seatd-pipe: failed to remove hand-off dir ${dir}: ${describeError(error)}\n`);
  }
}

export {
  claimHandoffSync,
  createHandoffDirSync,
  readHandoffSync,
  readReadySync,
  removeHandoffDirSync,
  writeHandoffSync,
  writeReadyStartSync,
  writeReadySync,
};
