import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  writeSync,
} from "node:fs";
import { createOwnedSync, openOwnedSync } from "./append-file.adapter.ts";

/*
 * Reads and writes of the records `seatd-pipe` keeps for itself in a folder of its own (a launch witness's folder,
 * `launch-carry-files.adapter.ts`). A record is a regular file of this user that nobody else can read or write, and
 * the folder it is in is a real directory of this user that nobody else can enter. Nothing here follows a link,
 * waits on a file that is not a regular one, or reads more than a bound: a link, a pipe, another user's file, one
 * with looser permissions and one larger than a record can be are each refused, saying why, and never read.
 *
 * A record is written by the same rule. Its folders are checked first; it is opened with no link followed and no
 * wait; and what was opened is itself looked at before a byte goes to it: a regular file of this user, private, and
 * with no other name. What is refused is left as it was found, and nothing else is written in its place.
 *
 * What is not there is told apart from what could not be read: only the first is evidence of anything.
 */

/** No link is followed to the file, and opening a pipe nobody writes to does not wait. */
const READ_FLAGS: number = constants.O_RDONLY + constants.O_NOFOLLOW + constants.O_NONBLOCK;
/** Written at its end only, no link followed to it, and opening a pipe nobody reads does not wait. */
const APPEND_FLAGS: number =
  constants.O_WRONLY + constants.O_APPEND + constants.O_NOFOLLOW + constants.O_NONBLOCK;
/** The permission bits of anybody but the owner are the mode's remainder by this. */
const OTHERS = 0o100;
const ABSENT: ReadonlySet<string> = new Set(["ENOENT", "ENOTDIR"]);

/** What was read at a path: the record's text, nothing there, or something there that is not a record. */
type RecordRead =
  | { readonly kind: "record"; readonly text: string }
  | { readonly kind: "absent" }
  | { readonly kind: "refused"; readonly why: string };

/**
 * How a record that is written may come to be at its path: `new` is made there and must not be there yet, `kept` must
 * be there already, and `either` is made when it is not.
 */
type RecordMaking = "new" | "kept" | "either";

/** What became of a write: the text is at the record's end, the record or a folder of it is not there, or why not. */
type RecordWrite =
  | { readonly kind: "written" }
  | { readonly kind: "absent" }
  | { readonly kind: "refused"; readonly why: string };

/** The names in a folder, or why the folder is not one of this user's own. */
type FolderRead =
  | { readonly kind: "names"; readonly names: readonly string[] }
  | { readonly kind: "absent" }
  | { readonly kind: "refused"; readonly why: string };

function codeOf(error: unknown): string | undefined {
  if (error instanceof Error && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return undefined;
}

function messageOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

const ANOTHER_USERS = "it is another user's";
const NOT_PRIVATE = "others may read or write it";
/** What `privateFolderRefusalSync` says of what is there and is no directory: a file, a link, a socket. */
const NOT_A_DIRECTORY = "it is not a directory";

/** Why what `stats` describes is not this user's own and private; nothing when it is. */
function strangerOf(stats: {
  readonly uid: number;
  readonly mode: number;
}): typeof ANOTHER_USERS | typeof NOT_PRIVATE | undefined {
  const uid = process.getuid?.();
  if (uid !== undefined && stats.uid !== uid) {
    return ANOTHER_USERS;
  }
  if (stats.mode % OTHERS !== 0) {
    return NOT_PRIVATE;
  }
  return undefined;
}

/** Reads the whole of an open regular file of at most `maxBytes`; nothing when it holds more. */
function readBounded(descriptor: number, maxBytes: number): string | undefined {
  const bytes = new Uint8Array(maxBytes + 1);
  let length = 0;
  while (length < bytes.byteLength) {
    const read = readSync(descriptor, bytes, length, bytes.byteLength - length, null);
    if (read === 0) {
      break;
    }
    length += read;
  }
  if (length > maxBytes) {
    return undefined;
  }
  return new TextDecoder().decode(bytes.subarray(0, length));
}

/** Read a complete private journal by descriptor without following a link. */
function readPrivateBytesSync(path: string): Uint8Array {
  const fd = openSync(path, READ_FLAGS);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || strangerOf(stat) !== undefined || stat.nlink !== 1) {
      throw new Error("expected a private owned journal");
    }
    return new Uint8Array(readFileSync(fd));
  } finally {
    closeSync(fd);
  }
}

/** The record at `path`, of at most `maxBytes`. */
function readPrivateRecordSync(path: string, maxBytes: number): RecordRead {
  let descriptor: number;
  try {
    descriptor = openSync(path, READ_FLAGS);
  } catch (error: unknown) {
    if (ABSENT.has(codeOf(error) ?? "")) {
      return { kind: "absent" };
    }
    return { kind: "refused", why: messageOf(error) };
  }
  try {
    const stats = fstatSync(descriptor);
    if (!stats.isFile()) {
      return { kind: "refused", why: "it is not a regular file" };
    }
    const stranger = strangerOf(stats);
    if (stranger !== undefined) {
      return { kind: "refused", why: stranger };
    }
    const text = readBounded(descriptor, maxBytes);
    if (text === undefined) {
      return { kind: "refused", why: "it is larger than a record" };
    }
    return { kind: "record", text };
  } catch (error: unknown) {
    return { kind: "refused", why: messageOf(error) };
  } finally {
    closeSync(descriptor);
  }
}

/** Why the folder at `path` is not a real directory of this user that nobody else can enter; `absent`; or nothing. */
function privateFolderRefusalSync(path: string): string | "absent" | undefined {
  try {
    const stats = lstatSync(path);
    if (!stats.isDirectory()) {
      return NOT_A_DIRECTORY;
    }
    return strangerOf(stats);
  } catch (error: unknown) {
    if (ABSENT.has(codeOf(error) ?? "")) {
      return "absent";
    }
    return messageOf(error);
  }
}

/** What the system says is at a name, no link followed, and the user that asks, where the platform has one. */
interface PlaceStat {
  readonly isDirectory: boolean;
  readonly uid: number;
  readonly self: number | undefined;
}

/** What is at `path`, no link followed; `absent` when nothing is there, `unread` when it could not be looked at. */
function placeStatSync(path: string): PlaceStat | "absent" | "unread" {
  try {
    const stats = lstatSync(path);
    return { isDirectory: stats.isDirectory(), uid: stats.uid, self: process.getuid?.() };
  } catch (error: unknown) {
    if (ABSENT.has(codeOf(error) ?? "")) {
      return "absent";
    }
    return "unread";
  }
}

/** How a record is opened for each making; one that is made is the owner's alone whatever the umask. */
const OPENERS: Readonly<Record<RecordMaking, (path: string) => number>> = {
  new: (path: string): number => createOwnedSync(path, APPEND_FLAGS),
  kept: (path: string): number => openSync(path, APPEND_FLAGS),
  either: (path: string): number => openOwnedSync(path, APPEND_FLAGS),
};

/** Why an open file is not a record that may be written to; nothing when it is one. */
function unwritableOf(descriptor: number): string | undefined {
  const stats = fstatSync(descriptor);
  if (!stats.isFile()) {
    return "it is not a regular file";
  }
  const stranger = strangerOf(stats);
  if (stranger !== undefined) {
    return stranger;
  }
  if (stats.nlink !== 1) {
    return "it has another name";
  }
  return undefined;
}

function writeWhole(descriptor: number, text: string): void {
  const bytes = new TextEncoder().encode(text);
  let written = 0;
  while (written < bytes.byteLength) {
    written += writeSync(descriptor, bytes, written, bytes.byteLength - written);
  }
}

/**
 * Appends `text` to the record at `path`, which is in the last of `folders`, each inside the one before it. Every
 * folder must be a private one of this user, and the file that was opened a private record of this user's: anything
 * else is refused before a byte is written, and is left as it was.
 */
function appendPrivateRecordSync(
  place: { readonly folders: readonly string[]; readonly path: string },
  write: { readonly text: string; readonly making: RecordMaking },
): RecordWrite {
  for (const folder of place.folders) {
    const refusal = privateFolderRefusalSync(folder);
    if (refusal === "absent") {
      return { kind: "absent" };
    }
    if (refusal !== undefined) {
      return { kind: "refused", why: `its folder is not private: ${refusal}` };
    }
  }
  let descriptor: number;
  try {
    descriptor = OPENERS[write.making](place.path);
  } catch (error: unknown) {
    if (ABSENT.has(codeOf(error) ?? "")) {
      return { kind: "absent" };
    }
    return { kind: "refused", why: messageOf(error) };
  }
  try {
    const unwritable = unwritableOf(descriptor);
    if (unwritable !== undefined) {
      return { kind: "refused", why: unwritable };
    }
    writeWhole(descriptor, write.text);
    return { kind: "written" };
  } catch (error: unknown) {
    return { kind: "refused", why: messageOf(error) };
  } finally {
    closeSync(descriptor);
  }
}

/** The names in the folder at `path`, when it is a private folder of this user. */
function listPrivateFolderSync(path: string): FolderRead {
  const refusal = privateFolderRefusalSync(path);
  if (refusal === "absent") {
    return { kind: "absent" };
  }
  if (refusal !== undefined) {
    return { kind: "refused", why: refusal };
  }
  try {
    return { kind: "names", names: readdirSync(path) };
  } catch (error: unknown) {
    if (ABSENT.has(codeOf(error) ?? "")) {
      return { kind: "absent" };
    }
    return { kind: "refused", why: messageOf(error) };
  }
}

export type { FolderRead, RecordMaking, RecordRead, RecordWrite };
export {
  appendPrivateRecordSync,
  listPrivateFolderSync,
  NOT_A_DIRECTORY,
  placeStatSync,
  privateFolderRefusalSync,
  readPrivateBytesSync,
  readPrivateRecordSync,
};
