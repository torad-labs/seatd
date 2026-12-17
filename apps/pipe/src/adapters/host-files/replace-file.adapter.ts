import { mkdirSync, statSync } from "node:fs";
import {
  type PrivateFileFailure,
  type PrivateFileWritten,
  replacePrivateFile,
  writePrivateFile,
} from "@seatd/host/files/private-file";

/*
 * Owner-only whole-file writes for `seatd-pipe --acp` and `--codex`, as their records have always been written:
 * folders made as needed, and a failure thrown. The write itself is `@seatd/host/files/private-file`'s, the one every
 * app uses: an exclusive temporary beside the file, synced, renamed into place and the folder synced, so session
 * records that peers and the daemon read concurrently, and a damaged Claude transcript mended in place while its
 * identity matches what was read, are never seen half-written.
 */

const OWNER_ONLY = 0o600;
const OWNER_DIR = 0o700;

interface ReplaceFileIdentity {
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
}

function parentDirOf(filePath: string): string {
  return filePath.slice(0, Math.max(0, filePath.lastIndexOf("/")));
}

function makeParentOf(filePath: string): void {
  const parent = parentDirOf(filePath);
  if (parent.length > 0) {
    mkdirSync(parent, { recursive: true, mode: OWNER_DIR });
  }
}

function readFileIdentitySync(filePath: string): ReplaceFileIdentity {
  const stats = statSync(filePath);
  return { dev: stats.dev, ino: stats.ino, size: stats.size, mtimeMs: stats.mtimeMs };
}

function matchesFileIdentity(actual: ReplaceFileIdentity, expected: ReplaceFileIdentity): boolean {
  return (
    actual.dev === expected.dev &&
    actual.ino === expected.ino &&
    actual.size === expected.size &&
    actual.mtimeMs === expected.mtimeMs
  );
}

function describeCause(cause: unknown): string {
  if (cause instanceof Error) {
    return cause.message;
  }
  return String(cause);
}

/**
 * Says, once for the write, that `filePath` is in place but its folder could not be synced, so a power cut could
 * still lose the new name, and names a second name of the new file that could not be removed. The file is written;
 * the caller goes on.
 */
function noteWritten(filePath: string, written: PrivateFileWritten): void {
  if (written.folderSync === "unconfirmed") {
    process.stderr.write(
      `seatd-pipe: ${filePath} is written, but its folder could not be synced: ${describeCause(written.cause)}\n`,
    );
  }
  if (written.leftover !== undefined) {
    process.stderr.write(
      `seatd-pipe: ${filePath} is written, but its temporary is left: ${written.leftover}\n`,
    );
  }
}

/** Says what a failed write left behind, then throws what failed. */
function thrown(failure: PrivateFileFailure): never {
  if (failure.leftover !== undefined) {
    process.stderr.write(`seatd-pipe: failed to remove temporary file ${failure.leftover}\n`);
  }
  throw failure.cause;
}

/** Writes `bytes` to a new file only its owner can read, making its folders; fails if the file is already there. */
function writePrivateFileSync(filePath: string, bytes: Uint8Array): void {
  makeParentOf(filePath);
  const written = writePrivateFile(filePath, bytes, { mode: OWNER_ONLY, unique: crypto.randomUUID() });
  if (!written.ok) {
    thrown(written.error);
  }
  noteWritten(filePath, written.value);
}

/**
 * Replaces `filePath` with `text` by atomic rename while its file identity `(dev, ino, size, mtimeMs)` still
 * matches `expected`; false when the target changed before rename.
 */
function replaceFileIfSizeIsSync(
  filePath: string,
  text: string,
  expected: number | ReplaceFileIdentity,
): boolean {
  let expectedIdentity: ReplaceFileIdentity;
  if (typeof expected === "number") {
    expectedIdentity = readFileIdentitySync(filePath);
    if (expectedIdentity.size !== expected) {
      return false;
    }
  } else {
    expectedIdentity = expected;
  }
  const replaced = replacePrivateFile(filePath, new TextEncoder().encode(text), {
    mode: OWNER_ONLY,
    unique: crypto.randomUUID(),
    isUnchanged: (): boolean => matchesFileIdentity(readFileIdentitySync(filePath), expectedIdentity),
  });
  if (replaced.ok) {
    noteWritten(filePath, replaced.value);
    return true;
  }
  if (replaced.error.step === "check" && replaced.error.cause === undefined) {
    if (replaced.error.leftover !== undefined) {
      process.stderr.write(`seatd-pipe: failed to remove temporary file ${replaced.error.leftover}\n`);
    }
    return false;
  }
  return thrown(replaced.error);
}

/** Writes `text` to a private file beside `filePath` and renames it into place, so no reader sees a partial write. */
function replacePrivateFileSync(filePath: string, text: string): void {
  makeParentOf(filePath);
  const replaced = replacePrivateFile(filePath, new TextEncoder().encode(text), {
    mode: OWNER_ONLY,
    unique: crypto.randomUUID(),
  });
  if (!replaced.ok) {
    thrown(replaced.error);
  }
  noteWritten(filePath, replaced.value);
}

export type { ReplaceFileIdentity };
export { noteWritten, replaceFileIfSizeIsSync, replacePrivateFileSync, writePrivateFileSync };
