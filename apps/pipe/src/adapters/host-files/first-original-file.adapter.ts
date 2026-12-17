import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { writePrivateFile } from "@seatd/host/files/private-file";

/*
 * Confined `node:fs` for keeping the first original of something seatd-pipe is about to change in another program's
 * store (`agy-pinned-servers.sqlite.ts`), so it can be put back by hand. The original is written whole, owner-only,
 * under a name of its own in the same folder and synced (`@seatd/host/files/private-file`'s `writePrivateFile`, the
 * one whole-file write), and only then linked to its place; link(2) refuses when
 * anything is already there, a dangling link included, and replaces nothing. So the place holds either nothing or a
 * whole, synced original, wherever the process stops. What is already at the place is handed back, its bytes when
 * it is a regular file, for the caller to judge whether it is an original; nothing is judged here. A save stopped
 * part way leaves its own name behind, holding part of an original; each save of the same original removes those
 * first, and only those: the dotted name, then a random UUID. Bun's file API
 * takes no creation mode and cannot refuse an existing file. `11-bun-native-policy.md` lists the exception.
 */

const OWNER_ONLY = 0o600;
const OWNER_DIR = 0o700;
/** The random part of a save's own name, as `crypto.randomUUID` writes it. */
const SAVE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const READ_WITHOUT_FOLLOWING: number = constants.O_RDONLY + constants.O_NOFOLLOW + constants.O_NONBLOCK;

type FirstOriginal =
  /** The original is now whole and synced at its place. */
  | { readonly kind: "saved" }
  /** Something was already at its place and was left there: its bytes when it is a regular file, else none. */
  | { readonly kind: "found"; readonly existing: Uint8Array | undefined };

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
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
 * Writes the save's own file whole and synced, or throws. Whether its folder's sync was confirmed is not asked here:
 * the folder is synced again once the original is linked to its place, and a save is kept only when that lands.
 */
function writeWholeSync(path: string, bytes: Uint8Array): void {
  const written = writePrivateFile(path, bytes, { mode: OWNER_ONLY });
  if (!written.ok) {
    throw written.error.cause;
  }
}

/** The bytes at `path` when it is a regular file; none for a link, a folder or anything else. */
function regularFileBytesSync(path: string): Uint8Array | undefined {
  let descriptor: number;
  try {
    descriptor = openSync(path, READ_WITHOUT_FOLLOWING);
  } catch (error: unknown) {
    if (hasCode(error, "ELOOP")) {
      return undefined;
    }
    throw error;
  }
  try {
    if (!fstatSync(descriptor).isFile()) {
      return undefined;
    }
    return new Uint8Array(readFileSync(descriptor));
  } finally {
    closeSync(descriptor);
  }
}

/** Removes what earlier saves of `name` left in `dir` when they stopped part way. */
function removeStoppedSavesSync(dir: string, name: string): void {
  const prefix = `.${name}.`;
  for (const entry of readdirSync(dir)) {
    if (entry.startsWith(prefix) && SAVE_ID.test(entry.slice(prefix.length))) {
      rmSync(`${dir}/${entry}`, { force: true });
    }
  }
}

/**
 * Keeps `bytes` at `dir/name`, owner-only and synced with its folder, unless something is already there, which is
 * left as it is and handed back. Throws when it can do neither, so the caller changes nothing.
 */
function keepFirstOriginalSync(dir: string, name: string, bytes: Uint8Array): FirstOriginal {
  mkdirSync(dir, { recursive: true, mode: OWNER_DIR });
  removeStoppedSavesSync(dir, name);
  const place = `${dir}/${name}`;
  const pending = `${dir}/.${name}.${crypto.randomUUID()}`;
  try {
    writeWholeSync(pending, bytes);
    linkSync(pending, place);
  } catch (error: unknown) {
    if (!hasCode(error, "EEXIST")) {
      throw error;
    }
    return { kind: "found", existing: regularFileBytesSync(place) };
  } finally {
    rmSync(pending, { force: true });
  }
  syncDirSync(dir);
  return { kind: "saved" };
}

export type { FirstOriginal };
export { keepFirstOriginalSync };
