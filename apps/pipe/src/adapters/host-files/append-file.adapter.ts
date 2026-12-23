import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readlinkSync,
  unlinkSync,
  writeSync,
} from "node:fs";

/*
 * Confined `node:fs` O_APPEND file writer for multi-process JSONL transcripts (`seatd-pipe --agy`, `--codex`,
 * and `--sync-agy`), and the opener of a log a detached agent check appends its output to. Bun's file API has no
 * O_APPEND flag and no creation mode; read-and-rewrite would race across processes and
 * scale O(file size) per line. Allowed by `.dependency-cruiser.mjs` (`node-only-in-host-files`).
 *
 * The write is synchronous, so it must never wait on anything: one that waited would hold the whole process, its
 * signal handlers and its shutdown with it. So the file is opened non-blocking and written only when it is a regular
 * file; a FIFO, a device or a socket put in a transcript's place is refused at once, never waited on.
 *
 * Every file `seatd-pipe` creates by an open is created here (`createOwnedSync`), exclusively, and then given its
 * mode by fchmod, so it is the owner's to read and write whatever the umask: under a umask that took the owner's
 * write bit, a file created 0400 would make the next append, by this process or the next, fail.
 */

const OWNER_ONLY = 0o600;
const OWNER_DIR = 0o700;
const encoder = new TextEncoder();

function parentDirOf(filePath: string): string | undefined {
  const slash = filePath.lastIndexOf("/");
  if (slash <= 0) {
    return undefined;
  }
  return filePath.slice(0, slash);
}

function writeAllBytesSync(
  bytes: Uint8Array,
  options: {
    readonly filePath: string;
    writeChunk(slice: Uint8Array): number;
  },
): void {
  let offset = 0;
  while (offset < bytes.byteLength) {
    const written = options.writeChunk(bytes.subarray(offset));
    if (written <= 0) {
      throw new Error(`short zero-byte write while appending to ${options.filePath}`);
    }
    offset += written;
  }
}

function codeOf(error: unknown): unknown {
  if (error instanceof Error && "code" in error) {
    return error.code;
  }
  return undefined;
}

/** A mode's owner digit is its quotient by this, taken modulo `MODE_DIGIT`. */
const OWNER_PLACE = 0o100;
const MODE_DIGIT = 8;
/** An owner digit at least this, read (4) and write (2), lets the owner read and write. */
const READ_WRITE_DIGIT = 6;
/**
 * How many times a name is tried: links followed to a file that is not there, and a file removed between two opens.
 * A count, not a time, bounds it, because no try waits: each makes the file, opens it, or meets a name that changed
 * between its two opens, so only a chain of that many links or the same race lost that many times in a row reaches
 * it, and a slow disk never does. Reaching it is never a silent skip: `openOwnedSync` throws an error naming the path,
 * and the append that asked fails with it (a session's transcript line is logged as not appended, a check run fails).
 */
const MAX_TRIES = 16;
/** What an exclusive create met: a name already there. */
const TAKEN = "taken";
/** What a plain open met: no file behind the name. */
const GONE = "gone";

/** Whether a file of `mode` lets its owner read and write it. */
function ownerCanReadWrite(mode: number): boolean {
  return Math.trunc(mode / OWNER_PLACE) % MODE_DIGIT >= READ_WRITE_DIGIT;
}

/**
 * Removes the file at `filePath` that `descriptor` (still open) was created as, and only that one: a name another
 * process put in its place since is left.
 */
function removeCreatedSync(filePath: string, descriptor: number): void {
  const created = fstatSync(descriptor);
  const named = lstatSync(filePath, { throwIfNoEntry: false });
  if (named !== undefined && named.ino === created.ino && named.dev === created.dev) {
    unlinkSync(filePath);
  }
}

/**
 * Creates `filePath`, which must not exist, and opens it with `flags` (which never create): the owner's alone at
 * exactly `OWNER_ONLY`, whatever the umask. On a file system that refuses fchmod, the file is kept only when it
 * already gives its owner read and write, as a later open needs; else it is removed before the refusal is thrown, so
 * no file is left that a later open would take for one this creator made. Throws as `openSync` does, EEXIST included.
 */
function createOwnedSync(filePath: string, flags: number): number {
  const { O_CREAT, O_EXCL } = constants;
  const created = openSync(filePath, flags + O_CREAT + O_EXCL, OWNER_ONLY);
  try {
    fchmodSync(created, OWNER_ONLY);
    return created;
  } catch (error: unknown) {
    if (ownerCanReadWrite(fstatSync(created).mode)) {
      return created;
    }
    try {
      removeCreatedSync(filePath, created);
    } finally {
      closeSync(created);
    }
    throw error;
  }
}

/** `createOwnedSync`, or `TAKEN` when the name is already there. */
function createdOrTaken(filePath: string, flags: number): number | typeof TAKEN {
  try {
    return createOwnedSync(filePath, flags);
  } catch (error: unknown) {
    if (codeOf(error) === "EEXIST") {
      return TAKEN;
    }
    throw error;
  }
}

/** `filePath` opened with `flags`, or `GONE` when no file is behind the name. */
function openedOrGone(filePath: string, flags: number): number | typeof GONE {
  try {
    return openSync(filePath, flags);
  } catch (error: unknown) {
    if (codeOf(error) === "ENOENT") {
      return GONE;
    }
    throw error;
  }
}

/** Where the link at `filePath` points, when it is a link; undefined when it is not one, or is gone. */
function linkTargetOf(filePath: string): string | undefined {
  const named = lstatSync(filePath, { throwIfNoEntry: false });
  if (named === undefined || !named.isSymbolicLink()) {
    return undefined;
  }
  const target = readlinkSync(filePath);
  if (target.startsWith("/")) {
    return target;
  }
  return `${parentDirOf(filePath) ?? "."}/${target}`;
}

/**
 * Opens `filePath` with `flags` (which never create), creating it first as `createOwnedSync` does when no file is
 * there; a file already there keeps the mode it has. Nothing is ever created but by the exclusive create, so whichever
 * order this open and another process's resolve in, one of them made the file and set its mode, and every other
 * opened what was there. A name that is there with no file behind it is a link to a file not made yet, whose target is
 * created, or a file removed between the two opens, which is tried again: as an open that creates would do.
 */
function openOwnedSync(filePath: string, flags: number): number {
  let target = filePath;
  for (let tries = 0; tries < MAX_TRIES; tries += 1) {
    const created = createdOrTaken(target, flags);
    if (created !== TAKEN) {
      return created;
    }
    const opened = openedOrGone(target, flags);
    if (opened !== GONE) {
      return opened;
    }
    target = linkTargetOf(target) ?? target;
  }
  throw new Error(
    `${filePath} was neither created nor opened in ${String(MAX_TRIES)} tries: links or removals kept meeting each`,
  );
}

/**
 * A file opened to add to its end, only this user able to read it, for a detached process's output: every writer
 * adds after the others and none cuts what another wrote. The caller closes it once the process has it.
 */
function openToAppendSync(filePath: string): number {
  const { O_WRONLY, O_APPEND } = constants;
  return openOwnedSync(filePath, O_WRONLY + O_APPEND);
}

/** Atomically appends UTF-8 `text` to `filePath` using OS-level `O_APPEND`, creating parent dirs if needed. */
function appendFileTextSync(filePath: string, text: string): void {
  if (text.length === 0) {
    return;
  }
  const dir = parentDirOf(filePath);
  if (dir !== undefined) {
    mkdirSync(dir, { recursive: true, mode: OWNER_DIR });
  }
  const bytes = encoder.encode(text);
  const { O_WRONLY, O_APPEND, O_NONBLOCK } = constants;
  const descriptor = openOwnedSync(filePath, O_WRONLY + O_APPEND + O_NONBLOCK);
  try {
    if (!fstatSync(descriptor).isFile()) {
      throw new Error(`${filePath} is not a regular file, so nothing is appended to it`);
    }
    writeAllBytesSync(bytes, {
      filePath,
      writeChunk: (slice: Uint8Array): number => writeSync(descriptor, slice),
    });
  } finally {
    closeSync(descriptor);
  }
}

export { appendFileTextSync, createOwnedSync, openOwnedSync, openToAppendSync, writeAllBytesSync };
