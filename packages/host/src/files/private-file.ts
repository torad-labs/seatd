import {
  closeSync,
  constants,
  fchmodSync,
  fsyncSync,
  openSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { err, ok, type Result } from "../result.ts";

/*
 * The one way seatd writes a file whole, for every app's host-files adapters (a token, a peer key, a hand-off
 * record, a witness file, a config another program reads at every turn): a reader sees the old content or the new,
 * never an empty or half-written file, and nothing is written through a link someone placed at the temporary name,
 * after a crash or a power cut too.
 *
 * The new content goes to a temporary file beside the target, created exclusively and without following a link, set
 * to the mode asked for whatever the umask, written to its last byte and synced; only then is it renamed over the
 * target, which is the one moment a reader sees a change, and the folder is synced so the rename itself survives a
 * power cut. A temporary that cannot be completed is removed. Once the rename has landed the file is written, so a
 * folder that cannot be synced (one its owner may not read, a file system that cannot) is said in what was written,
 * never as a failure: the caller has the new file and goes on, saying once that a power cut could still lose it. On macOS fsync reaches the drive, not its media; the
 * upgrade swap, which needs more, asks its composition for F_FULLFSYNC.
 *
 * Bun's file API takes no creation mode, truncates in place and cannot refuse an existing file, so this is the
 * `node:fs` exception of 11-bun-native-policy.md, in one file rather than a copy in each app.
 */

const CREATE_NEW: number = constants.O_WRONLY + constants.O_CREAT + constants.O_EXCL + constants.O_NOFOLLOW;
const OPEN_FOLDER: number = constants.O_RDONLY + constants.O_DIRECTORY;
const TEMPORARY_SUFFIX = ".tmp";

/**
 * The step that failed, each with the target left as it was: `write` the new file or its temporary (its own sync
 * included), `check` the caller's `isUnchanged` said no or threw, or `rename`.
 */
type PrivateFileStep = "write" | "check" | "rename";

/**
 * The new content is in place. `confirmed` when its folder was synced too, so the new name survives a power cut;
 * `unconfirmed` with why the folder could not be synced, when only the file itself is known to be on the disk.
 */
type PrivateFileWritten =
  | { readonly folderSync: "confirmed" }
  | { readonly folderSync: "unconfirmed"; readonly cause: unknown };

interface PrivateFileFailure {
  readonly step: PrivateFileStep;
  /** What the file system threw, errno code and all; none when `isUnchanged` answered no. */
  readonly cause: unknown;
  /** A temporary file this call made and could not remove, with why; none when nothing was left behind. */
  readonly leftover: string | undefined;
}

interface PrivateWrite {
  /** The file's permission bits, set exactly, whatever the umask. */
  readonly mode: number;
}

interface PrivateReplace extends PrivateWrite {
  /** The unpredictable part of the temporary file's name, `<path>.<unique>.tmp`; no `/`. */
  readonly unique: string;
  /** The temporary file's name starts with a dot, for a folder another program lists by name. */
  readonly isHidden?: boolean;
  /** Asked after the new content is synced and before the rename: false leaves the target as it is. */
  isUnchanged?(): boolean;
}

function codeOf(error: unknown): string | undefined {
  if (error instanceof Error && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return undefined;
}

function describeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function folderOf(path: string): string {
  const slash = path.lastIndexOf("/");
  if (slash < 0) {
    return ".";
  }
  if (slash === 0) {
    return "/";
  }
  return path.slice(0, slash);
}

function temporaryOf(path: string, replace: PrivateReplace): string {
  if (replace.isHidden !== true) {
    return `${path}.${replace.unique}${TEMPORARY_SUFFIX}`;
  }
  const slash = path.lastIndexOf("/");
  return `${path.slice(0, slash + 1)}.${path.slice(slash + 1)}.${replace.unique}${TEMPORARY_SUFFIX}`;
}

/** Removes a file this call made; the path and why when it could not. */
function removeOwn(path: string): string | undefined {
  try {
    unlinkSync(path);
    return undefined;
  } catch (error: unknown) {
    if (codeOf(error) === "ENOENT") {
      return undefined;
    }
    return `${path}: ${describeError(error)}`;
  }
}

/** Sets the mode, writes every byte and syncs the file just made at `descriptor`, closing it either way. */
function fillAndClose(descriptor: number, bytes: Uint8Array, mode: number): void {
  try {
    fchmodSync(descriptor, mode);
    let offset = 0;
    while (offset < bytes.byteLength) {
      const written = writeSync(descriptor, bytes, offset, bytes.byteLength - offset);
      if (written <= 0) {
        throw new Error("the file system took no bytes of a write");
      }
      offset += written;
    }
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

/** Makes `path`, which must not be there, whole and synced; removes it again when it cannot. */
function createWhole(path: string, bytes: Uint8Array, mode: number): Result<void, PrivateFileFailure> {
  let descriptor: number;
  try {
    descriptor = openSync(path, CREATE_NEW, mode);
  } catch (cause: unknown) {
    return err({ step: "write", cause, leftover: undefined });
  }
  try {
    fillAndClose(descriptor, bytes, mode);
    return ok();
  } catch (cause: unknown) {
    return err({ step: "write", cause, leftover: removeOwn(path) });
  }
}

/** Syncs the folder of the file just put in place, saying whether that is confirmed. */
function syncFolder(path: string): PrivateFileWritten {
  try {
    const descriptor = openSync(folderOf(path), OPEN_FOLDER);
    try {
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    return { folderSync: "confirmed" };
  } catch (cause: unknown) {
    return { folderSync: "unconfirmed", cause };
  }
}

/** Whether the caller still wants the rename; a failure when it said no or threw, the temporary removed. */
function checked(temporary: string, replace: PrivateReplace): Result<void, PrivateFileFailure> {
  if (replace.isUnchanged === undefined) {
    return ok();
  }
  try {
    if (replace.isUnchanged() === true) {
      return ok();
    }
    return err({ step: "check", cause: undefined, leftover: removeOwn(temporary) });
  } catch (cause: unknown) {
    return err({ step: "check", cause, leftover: removeOwn(temporary) });
  }
}

/**
 * Writes `bytes` to `path`, which must not be there yet, owner's own at `write.mode`, whole and synced with its
 * folder. Nothing that is there is opened, a link included; a file it made but could not fill is removed.
 */
function writePrivateFile(
  path: string,
  bytes: Uint8Array,
  write: PrivateWrite,
): Result<PrivateFileWritten, PrivateFileFailure> {
  const created = createWhole(path, bytes, write.mode);
  if (!created.ok) {
    return created;
  }
  return ok(syncFolder(path));
}

/**
 * Replaces `path` with `bytes` by an exclusive temporary beside it and one rename, so a reader sees the old content
 * or the new and nothing between; a link at `path` is replaced, never followed. On any failure before the rename the
 * target is left as it was and the temporary removed.
 */
function replacePrivateFile(
  path: string,
  bytes: Uint8Array,
  replace: PrivateReplace,
): Result<PrivateFileWritten, PrivateFileFailure> {
  if (replace.unique.length === 0 || replace.unique.includes("/")) {
    return err({
      step: "write",
      cause: new Error("a temporary name must stay in the file's folder"),
      leftover: undefined,
    });
  }
  const temporary = temporaryOf(path, replace);
  const staged = createWhole(temporary, bytes, replace.mode);
  if (!staged.ok) {
    return staged;
  }
  const wanted = checked(temporary, replace);
  if (!wanted.ok) {
    return wanted;
  }
  try {
    renameSync(temporary, path);
  } catch (cause: unknown) {
    return err({ step: "rename", cause, leftover: removeOwn(temporary) });
  }
  return ok(syncFolder(path));
}

export type { PrivateFileFailure, PrivateFileStep, PrivateFileWritten, PrivateReplace, PrivateWrite };
export { replacePrivateFile, writePrivateFile };
