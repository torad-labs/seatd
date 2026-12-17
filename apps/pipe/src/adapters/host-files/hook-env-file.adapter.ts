import { closeSync, constants, fstatSync, mkdirSync, openSync, readSync, rmSync } from "node:fs";
import { createOwnedSync } from "./append-file.adapter.ts";

/*
 * Confined `node:fs` for a SessionStart hook's `CLAUDE_ENV_FILE` (`seatd-pipe --acp`). What a hook writes there becomes
 * `agy`'s environment, so the file is the owner's alone and is never taken from anywhere else. It lives in a new
 * folder of its own, made 0700 under a random name directly in the user's runtime folder (`XDG_RUNTIME_DIR`, else the
 * temporary folder), where no other user can enter it or, in a sticky shared folder, rename it. The file is created
 * 0600 whatever the umask, with `O_EXCL` and `O_NOFOLLOW` (`createOwnedSync`), and read back with `O_NOFOLLOW` as a regular file owned by this user, so a hook
 * that swapped in a symlink or a FIFO exported nothing. The folder goes with it. Bun's file API takes no creation mode
 * and no open flags; `11-bun-native-policy.md` lists the exception.
 */

const PRIVATE_FOLDER = 0o700;
/** Far more than any hook exports; a larger file is not read past it. */
const MAX_ENV_FILE_BYTES = 1_048_576;
const READ_CHUNK_BYTES = 16_384;
const decoder = new TextDecoder();

function folderOf(path: string): string {
  return path.slice(0, Math.max(0, path.lastIndexOf("/")));
}

/**
 * Makes `<root>/<name>/env`, an empty owner-only file in a new owner-only folder that must not exist yet; its path.
 * Throws when it cannot, `root` missing included.
 */
function createHookEnvFileSync(root: string, name: string): string {
  const folder = `${root}/${name}`;
  mkdirSync(folder, { mode: PRIVATE_FOLDER });
  const path = `${folder}/env`;
  closeSync(createOwnedSync(path, constants.O_WRONLY + constants.O_NOFOLLOW));
  return path;
}

const UNREADABLE_ENV_FILE_CODES: ReadonlySet<string> = new Set([
  "ENOENT",
  "ENOTDIR",
  "ELOOP",
  "EISDIR",
  "EACCES",
  "EPERM",
  "ENXIO",
]);

function isUnreadableEnvFileError(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    UNREADABLE_ENV_FILE_CODES.has(error.code)
  );
}

function readBoundedTextSync(
  readChunk: (buffer: Uint8Array, offset: number, length: number) => number,
  maxBytes: number,
): string {
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (total < maxBytes) {
    const remaining = maxBytes - total;
    const chunkSize = Math.min(READ_CHUNK_BYTES, remaining);
    const buffer = new Uint8Array(chunkSize);
    const bytesRead = readChunk(buffer, 0, chunkSize);
    if (bytesRead <= 0) {
      break;
    }
    chunks.push(buffer.subarray(0, bytesRead));
    total += bytesRead;
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return decoder.decode(combined);
}

/** The file's text when it is still this user's regular file; empty when a hook removed or replaced it. */
function readHookEnvFileSync(path: string): string {
  let fd: number;
  try {
    const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = constants;
    fd = openSync(path, O_RDONLY + O_NOFOLLOW + O_NONBLOCK);
  } catch (error: unknown) {
    if (isUnreadableEnvFileError(error)) {
      return "";
    }
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid?.()) {
      return "";
    }
    return readBoundedTextSync(
      (buffer, offset, length) => readSync(fd, buffer, offset, length, null),
      MAX_ENV_FILE_BYTES,
    );
  } finally {
    closeSync(fd);
  }
}

/** Removes the file and its folder, whatever a hook left in it. */
function removeHookEnvFileSync(path: string): void {
  rmSync(folderOf(path), { recursive: true, force: true });
}

export { createHookEnvFileSync, readBoundedTextSync, readHookEnvFileSync, removeHookEnvFileSync };
