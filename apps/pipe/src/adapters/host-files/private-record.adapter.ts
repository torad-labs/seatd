import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync } from "node:fs";

/*
 * Reads of the records `seatd-pipe` keeps for itself in a folder of its own (a launch witness's folder,
 * `launch-carry-files.adapter.ts`). A record is a regular file of this user that nobody else can read or write, and
 * the folder it is in is a real directory of this user that nobody else can enter. Nothing here follows a link,
 * waits on a file that is not a regular one, or reads more than a bound: a link, a pipe, another user's file, one
 * with looser permissions and one larger than a record can be are each refused, saying why, and never read.
 *
 * What is not there is told apart from what could not be read: only the first is evidence of anything.
 */

/** No link is followed to the file, and opening a pipe nobody writes to does not wait. */
const READ_FLAGS: number = constants.O_RDONLY + constants.O_NOFOLLOW + constants.O_NONBLOCK;
/** The permission bits of anybody but the owner are the mode's remainder by this. */
const OTHERS = 0o100;
const ABSENT: ReadonlySet<string> = new Set(["ENOENT", "ENOTDIR"]);

/** What was read at a path: the record's text, nothing there, or something there that is not a record. */
type RecordRead =
  | { readonly kind: "record"; readonly text: string }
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
      return "it is not a directory";
    }
    return strangerOf(stats);
  } catch (error: unknown) {
    if (ABSENT.has(codeOf(error) ?? "")) {
      return "absent";
    }
    return messageOf(error);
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

export type { FolderRead, RecordRead };
export { listPrivateFolderSync, privateFolderRefusalSync, readPrivateRecordSync };
