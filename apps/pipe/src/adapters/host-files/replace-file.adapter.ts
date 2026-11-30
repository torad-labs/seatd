import { closeSync, mkdirSync, openSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs";

/*
 * Confined `node:fs` writes for `seatd-pipe --acp` and `--codex`: atomic owner-only replacement by rename (for
 * session records that peers and the daemon read concurrently, and for mending a damaged Claude transcript in place
 * while its size matches what was read). Bun's file API takes no creation mode and truncates in place, leaving a
 * zero-byte window to concurrent readers. `11-bun-native-policy.md` lists the exception.
 */

const OWNER_ONLY = 0o600;
const OWNER_DIR = 0o700;

function parentDirOf(filePath: string): string {
  return filePath.slice(0, Math.max(0, filePath.lastIndexOf("/")));
}

function writeAllSync(filePath: string, bytes: Uint8Array, flags: string): void {
  const descriptor = openSync(filePath, flags, OWNER_ONLY);
  try {
    let offset = 0;
    while (offset < bytes.byteLength) {
      offset += writeSync(descriptor, bytes, offset, bytes.byteLength - offset);
    }
  } finally {
    closeSync(descriptor);
  }
}

/** Writes `bytes` to a new file only its owner can read, making its folders; fails if the file is already there. */
function writePrivateFileSync(filePath: string, bytes: Uint8Array): void {
  mkdirSync(parentDirOf(filePath), { recursive: true, mode: OWNER_DIR });
  writeAllSync(filePath, bytes, "wx");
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

/** Replaces `filePath` with `text` by rename while its size is still `expectedSize`; false when it changed. */
function replaceFileIfSizeIsSync(filePath: string, text: string, expectedSize: number): boolean {
  const name = filePath.slice(filePath.lastIndexOf("/") + 1);
  const temporary = `${parentDirOf(filePath)}/.${name}.repair.tmp`;
  try {
    writeAllSync(temporary, new TextEncoder().encode(text), "w");
    if (statSync(filePath).size !== expectedSize) {
      unlinkSync(temporary);
      return false;
    }
    renameSync(temporary, filePath);
    return true;
  } catch (error) {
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
  const name = filePath.slice(filePath.lastIndexOf("/") + 1);
  let dirPrefix = "";
  if (parent.length > 0) {
    dirPrefix = `${parent}/`;
  }
  const temporary = `${dirPrefix}.${name}.${crypto.randomUUID()}.tmp`;
  try {
    writeAllSync(temporary, new TextEncoder().encode(text), "wx");
    renameSync(temporary, filePath);
  } catch (error) {
    cleanupTempFileSync(temporary);
    throw error;
  }
}

export { replaceFileIfSizeIsSync, replacePrivateFileSync, writePrivateFileSync };
