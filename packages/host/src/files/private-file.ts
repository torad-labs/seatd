import {
  closeSync,
  constants,
  fchmodSync,
  fsyncSync,
  linkSync,
  openSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { err, ok, type Result } from "../result.ts";

/*
 * The one way seatd writes a file whole, for every app's host-files adapters (a token, a peer key, a hand-off
 * record, a witness file, a config another program reads at every turn): a reader sees the old content or the new,
 * or for a new file nothing or the whole of it, never an empty or half-written file, and nothing is written through a
 * link someone placed at the temporary name, after a crash too, and after a power cut for a file that is synced.
 *
 * The content goes to a temporary file beside the target, created exclusively and without following a link, set to
 * the mode asked for whatever the umask, written to its last byte and synced. Only then does it take the target's
 * name: renamed over it to replace it, or linked to it to make it new, since link(2) refuses a name that is taken (a
 * link there included) and replaces nothing. That is the one moment a reader sees a change; the folder is then synced
 * so the new name survives a power cut. The target's own name is never opened, so a process stopped part way leaves
 * at most its temporary, under a name no later write uses. A temporary that cannot be completed is removed. Once the
 * new name has landed the file is written, so a folder that cannot be synced (one its owner may not read, a file
 * system that cannot) is said in what was written, never as a failure: the caller has the new file and goes on,
 * saying once that a power cut could still lose it. On macOS fsync reaches the drive, not its media; the upgrade
 * swap, which needs more, asks its composition for F_FULLFSYNC.
 *
 * A sync waits for the disk, for seconds while others keep it busy. A caller that has something more urgent to do than
 * to have its file outlast a power cut asks for none (`isSynced`).
 *
 * Bun's file API takes no creation mode, truncates in place and cannot refuse an existing file, so this is the
 * `node:fs` exception of 11-bun-native-policy.md, in one file rather than a copy in each app.
 */

const CREATE_NEW: number = constants.O_WRONLY + constants.O_CREAT + constants.O_EXCL + constants.O_NOFOLLOW;
const OPEN_FOLDER: number = constants.O_RDONLY + constants.O_DIRECTORY;
const TEMPORARY_SUFFIX = ".tmp";

/**
 * The step that failed, each with the target left as it was: `write` the temporary (its own sync included) or the
 * link that makes a new file at its name (`EEXIST` when the name is taken), `check` the caller's `isUnchanged` or
 * `isExpected` said no or threw, or `rename` (for a swap, of the file at the name aside: `ENOENT` when there is none).
 */
type PrivateFileStep = "write" | "check" | "rename";

/**
 * The new content is in place. `confirmed` when its folder was synced too, so the new name survives a power cut;
 * `unconfirmed` with why the folder could not be synced, when only the file itself is known to be on the disk;
 * `unasked` when the caller wanted neither synced.
 */
type FolderSync =
  | { readonly folderSync: "confirmed" | "unasked" }
  | { readonly folderSync: "unconfirmed"; readonly cause: unknown };

/**
 * What was written: the folder's sync, and for a new file whose temporary name could not be removed once it was
 * linked, that second name of the same whole file, with why.
 */
type PrivateFileWritten = FolderSync & { readonly leftover?: string };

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
  /** The unpredictable part of the temporary file's name, `<path>.<unique>.tmp`; no `/`. */
  readonly unique: string;
  /** The temporary file's name starts with a dot, for a folder another program lists by name. */
  readonly isHidden?: boolean;
  /**
   * False leaves it to the system when the file and its name reach the disk, which takes it about half a minute. A
   * power cut before that can leave the old file, none, or an empty one.
   */
  readonly isSynced?: boolean;
}

interface PrivateReplace extends PrivateWrite {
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

function temporaryOf(path: string, write: PrivateWrite): string {
  if (write.isHidden !== true) {
    return `${path}.${write.unique}${TEMPORARY_SUFFIX}`;
  }
  const slash = path.lastIndexOf("/");
  return `${path.slice(0, slash + 1)}.${path.slice(slash + 1)}.${write.unique}${TEMPORARY_SUFFIX}`;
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
function fillAndClose(descriptor: number, bytes: Uint8Array, { mode, isSynced }: PrivateWrite): void {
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
    if (isSynced !== false) {
      fsyncSync(descriptor);
    }
  } finally {
    closeSync(descriptor);
  }
}

/**
 * Opens a new temporary beside `path` for writing. The only open here that can create or write, and it can name
 * nothing but a temporary: the target's own name is never opened (ast-grep's private-file-opens-only-temporaries).
 */
function openTemporary(path: string, write: PrivateWrite): number {
  return openSync(temporaryOf(path, write), CREATE_NEW, write.mode);
}

/**
 * Makes the temporary beside `path` whole and synced, answering its name; removes it again when it cannot. A name
 * that would leave the folder is refused.
 */
function createTemporary(
  path: string,
  bytes: Uint8Array,
  write: PrivateWrite,
): Result<string, PrivateFileFailure> {
  if (write.unique.length === 0 || write.unique.includes("/")) {
    return err({
      step: "write",
      cause: new Error("a temporary name must stay in the file's folder"),
      leftover: undefined,
    });
  }
  const temporary = temporaryOf(path, write);
  let descriptor: number;
  try {
    descriptor = openTemporary(path, write);
  } catch (cause: unknown) {
    return err({ step: "write", cause, leftover: undefined });
  }
  try {
    fillAndClose(descriptor, bytes, write);
    return ok(temporary);
  } catch (cause: unknown) {
    return err({ step: "write", cause, leftover: removeOwn(temporary) });
  }
}

/** Syncs the folder of the file just put in place, saying whether that is confirmed. */
function syncFolder(path: string, { isSynced }: PrivateWrite): FolderSync {
  if (isSynced === false) {
    return { folderSync: "unasked" };
  }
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

interface PrivateSwap extends PrivateWrite {
  /** Where the file now at the name is moved while it is compared: a name no other write uses. */
  readonly taken: string;
  /** Asked of the file taken, at `taken`: false leaves the target as it was. */
  isExpected(taken: string): boolean;
}

/**
 * The file taken aside goes back to its name, unless a file was made there since, which then stands; either way
 * nothing is left aside. One that cannot be put back for another reason stays aside, and the caller puts it back.
 */
function putBack(path: string, taken: string): void {
  try {
    linkSync(taken, path);
  } catch (cause: unknown) {
    if (codeOf(cause) !== "EEXIST") {
      return;
    }
  }
  removeOwn(taken);
}

/**
 * Replaces `path` with `bytes` only if the file there is as `isExpected` finds it, with no other writer able to come
 * between the comparison and the replace: the file at the name is renamed aside to `taken`, which moves that very
 * file and no later one, and compared there; the new file is then made at the name as `writePrivateFile` makes one,
 * which refuses a name that is taken. A file made at the name in the meantime is never written over: it stands, and
 * the failure is `write` with `EEXIST`. A file not as expected, or one that could not be replaced, goes back.
 */
function swapPrivateFile(
  path: string,
  bytes: Uint8Array,
  swap: PrivateSwap,
): Result<PrivateFileWritten, PrivateFileFailure> {
  try {
    renameSync(path, swap.taken);
  } catch (cause: unknown) {
    return err({ step: "rename", cause, leftover: undefined });
  }
  let made: Result<PrivateFileWritten, PrivateFileFailure> = err({
    step: "check",
    cause: undefined,
    leftover: undefined,
  });
  try {
    if (swap.isExpected(swap.taken)) {
      made = writePrivateFile(path, bytes, swap);
    }
  } catch (cause: unknown) {
    made = err({ step: "check", cause, leftover: undefined });
  }
  if (made.ok) {
    removeOwn(swap.taken);
  } else {
    putBack(path, swap.taken);
  }
  return made;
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

/** The folder's sync, with the temporary's second name when it could not be removed. */
function writtenWith(folder: FolderSync, leftover: string | undefined): PrivateFileWritten {
  if (leftover === undefined) {
    return folder;
  }
  return { ...folder, leftover };
}

/**
 * Writes `bytes` to `path`, which must not be there yet, owner's own at `write.mode`, whole and synced with its
 * folder: a reader finds nothing at `path` or the whole file. Nothing that is there is opened or replaced, a link
 * included, and the failure is then `write` with `EEXIST`.
 */
function writePrivateFile(
  path: string,
  bytes: Uint8Array,
  write: PrivateWrite,
): Result<PrivateFileWritten, PrivateFileFailure> {
  const staged = createTemporary(path, bytes, write);
  if (!staged.ok) {
    return staged;
  }
  try {
    linkSync(staged.value, path);
  } catch (cause: unknown) {
    return err({ step: "write", cause, leftover: removeOwn(staged.value) });
  }
  const leftover = removeOwn(staged.value);
  return ok(writtenWith(syncFolder(path, write), leftover));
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
  const staged = createTemporary(path, bytes, replace);
  if (!staged.ok) {
    return staged;
  }
  const wanted = checked(staged.value, replace);
  if (!wanted.ok) {
    return wanted;
  }
  try {
    renameSync(staged.value, path);
  } catch (cause: unknown) {
    return err({ step: "rename", cause, leftover: removeOwn(staged.value) });
  }
  return ok(syncFolder(path, replace));
}

export type {
  PrivateFileFailure,
  PrivateFileStep,
  PrivateFileWritten,
  PrivateReplace,
  PrivateSwap,
  PrivateWrite,
};
export { replacePrivateFile, swapPrivateFile, writePrivateFile };
