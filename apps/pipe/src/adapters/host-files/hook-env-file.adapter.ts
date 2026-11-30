import { closeSync, constants, fstatSync, mkdirSync, openSync, readSync, rmSync } from "node:fs";

/*
 * Confined `node:fs` for a SessionStart hook's `CLAUDE_ENV_FILE` (`seatd-pipe --acp`). What a hook writes there becomes
 * `agy`'s environment, so the file is the owner's alone and is never taken from anywhere else. It lives in a new
 * folder of its own, made 0700 under a random name directly in the user's runtime folder (`XDG_RUNTIME_DIR`, else the
 * temporary folder), where no other user can enter it or, in a sticky shared folder, rename it. The file is created
 * 0600 with `O_EXCL` and `O_NOFOLLOW` and read back with `O_NOFOLLOW` as a regular file owned by this user, so a hook
 * that swapped in a symlink or a FIFO exported nothing. The folder goes with it. Bun's file API takes no creation mode
 * and no open flags; `11-bun-native-policy.md` lists the exception.
 */

const PRIVATE_FOLDER = 0o700;
const PRIVATE_FILE = 0o600;
/** Far more than any hook exports; a larger file is not read past it. */
const MAX_ENV_FILE_BYTES = 1_048_576;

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
  const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW } = constants;
  closeSync(openSync(path, O_WRONLY + O_CREAT + O_EXCL + O_NOFOLLOW, PRIVATE_FILE));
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
    const bytes = new Uint8Array(Math.min(stat.size, MAX_ENV_FILE_BYTES));
    const length = readSync(fd, bytes, 0, bytes.length, 0);
    return new TextDecoder().decode(bytes.subarray(0, length));
  } finally {
    closeSync(fd);
  }
}

/** Removes the file and its folder, whatever a hook left in it. */
function removeHookEnvFileSync(path: string): void {
  rmSync(folderOf(path), { recursive: true, force: true });
}

export { createHookEnvFileSync, readHookEnvFileSync, removeHookEnvFileSync };
