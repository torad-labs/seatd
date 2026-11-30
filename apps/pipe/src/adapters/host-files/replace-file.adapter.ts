import {
  closeSync,
  constants,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";

/*
 * Confined `node:fs` writes for `seatd-pipe --acp` and `--codex`: atomic owner-only replacement by rename (for
 * session records that peers and the daemon read concurrently, and for mending a damaged Claude transcript in place
 * while its identity matches what was read). Bun's file API takes no creation mode and truncates in place, leaving a
 * zero-byte window to concurrent readers. `11-bun-native-policy.md` lists the exception.
 */

const OWNER_ONLY = 0o600;
const OWNER_DIR = 0o700;
const PRIVATE_EXCLUSIVE_FLAGS: number =
  constants.O_WRONLY + constants.O_CREAT + constants.O_EXCL + constants.O_NOFOLLOW;

interface ReplaceFileIdentity {
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
}

function parentDirOf(filePath: string): string {
  return filePath.slice(0, Math.max(0, filePath.lastIndexOf("/")));
}

function describeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function cleanupTempFileSync(path: string): void {
  try {
    unlinkSync(path);
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return;
    }
    process.stderr.write(`seatd-pipe: failed to remove temporary file ${path}: ${describeError(error)}\n`);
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

function writeExclusiveSync(filePath: string, bytes: Uint8Array): void {
  const descriptor = openSync(filePath, PRIVATE_EXCLUSIVE_FLAGS, OWNER_ONLY);
  let hasSucceeded = false;
  try {
    let offset = 0;
    while (offset < bytes.byteLength) {
      const written = writeSync(descriptor, bytes, offset, bytes.byteLength - offset);
      if (written <= 0) {
        throw new Error(`short zero-byte write to ${filePath}`);
      }
      offset += written;
    }
    fsyncSync(descriptor);
    hasSucceeded = true;
  } finally {
    closeSync(descriptor);
    if (!hasSucceeded) {
      cleanupTempFileSync(filePath);
    }
  }
}

/** Writes `bytes` to a new file only its owner can read, making its folders; fails if the file is already there. */
function writePrivateFileSync(filePath: string, bytes: Uint8Array): void {
  const parent = parentDirOf(filePath);
  if (parent.length > 0) {
    mkdirSync(parent, { recursive: true, mode: OWNER_DIR });
  }
  writeExclusiveSync(filePath, bytes);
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
  const temporary = `${filePath}.${crypto.randomUUID()}.tmp`;
  writeExclusiveSync(temporary, new TextEncoder().encode(text));
  try {
    if (!matchesFileIdentity(readFileIdentitySync(filePath), expectedIdentity)) {
      cleanupTempFileSync(temporary);
      return false;
    }
    renameSync(temporary, filePath);
    return true;
  } catch (error: unknown) {
    cleanupTempFileSync(temporary);
    throw error;
  }
}

/** Writes `text` to a private file beside `filePath` and renames it into place, so no reader sees a partial write. */
function replacePrivateFileSync(filePath: string, text: string): void {
  const parent = parentDirOf(filePath);
  if (parent.length > 0) {
    mkdirSync(parent, { recursive: true, mode: OWNER_DIR });
  }
  const temporary = `${filePath}.${crypto.randomUUID()}.tmp`;
  writeExclusiveSync(temporary, new TextEncoder().encode(text));
  try {
    renameSync(temporary, filePath);
  } catch (error: unknown) {
    cleanupTempFileSync(temporary);
    throw error;
  }
}

export type { ReplaceFileIdentity };
export { replaceFileIfSizeIsSync, replacePrivateFileSync, writePrivateFileSync };
