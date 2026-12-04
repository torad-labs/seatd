import { closeSync, constants, fsyncSync, mkdirSync, openSync, unlinkSync, writeSync } from "node:fs";

/*
 * Confined `node:fs` for keeping the first original of something seatd-pipe is about to change in another program's
 * store (`agy-pinned-servers.sqlite.ts`), so it can be put back by hand. The file is created owner-only and
 * exclusively, so a later run never replaces the first original, and is on disk before the caller goes on. Bun's file
 * API takes no creation mode and cannot refuse an existing file. `11-bun-native-policy.md` lists the exception.
 */

const OWNER_ONLY = 0o600;
const OWNER_DIR = 0o700;
const EXCLUSIVE_FLAGS: number =
  constants.O_WRONLY + constants.O_CREAT + constants.O_EXCL + constants.O_NOFOLLOW;

type FirstOriginal = "saved" | "already-kept";

function isAlreadyThere(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "EEXIST";
}

function syncDirSync(dir: string): void {
  const descriptor = openSync(dir, constants.O_RDONLY);
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

/**
 * Writes `bytes` to `dir/name`, owner-only, and syncs the file and its folder, unless a first original is already
 * kept there, which is left as it is. Throws when it cannot, so the caller changes nothing.
 */
function keepFirstOriginalSync(dir: string, name: string, bytes: Uint8Array): FirstOriginal {
  mkdirSync(dir, { recursive: true, mode: OWNER_DIR });
  let descriptor: number;
  try {
    descriptor = openSync(`${dir}/${name}`, EXCLUSIVE_FLAGS, OWNER_ONLY);
  } catch (error: unknown) {
    if (isAlreadyThere(error)) {
      return "already-kept";
    }
    throw error;
  }
  try {
    let written = 0;
    while (written < bytes.length) {
      written += writeSync(descriptor, bytes, written);
    }
    fsyncSync(descriptor);
  } catch (error: unknown) {
    // A part of the original is no original: it goes, so a later run saves the whole one instead of keeping it.
    closeSync(descriptor);
    unlinkSync(`${dir}/${name}`);
    throw error;
  }
  closeSync(descriptor);
  syncDirSync(dir);
  return "saved";
}

export type { FirstOriginal };
export { keepFirstOriginalSync };
