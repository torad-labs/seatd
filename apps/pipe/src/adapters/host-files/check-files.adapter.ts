import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { type PrivateFileFailure, writePrivateFile } from "@seatd/host/files/private-file";
import { noteWritten } from "./replace-file.adapter.ts";

/*
 * The files `seatd-pipe --check` keeps: a private folder of its own for each run, removed whole when the run ends,
 * the small script that puts the recorder in the agent's place on the translator's PATH, and what a file is (its
 * size, change time and inode), which tells one build or one agent install from another without reading it. Each file
 * it writes is new, and is written whole and synced by the one whole-file write (`@seatd/host/files/private-file`).
 */

const OWNER_DIR = 0o700;
const OWNER_EXECUTABLE = 0o700;
const OWNER_FILE = 0o600;
const encoder = new TextEncoder();

/** What a file on disk is, links followed: the same file keeps all of it, a replaced one changes some. */
interface FileIdentity {
  readonly path: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly inode: number;
  readonly device: number;
}

/** A new folder only this user can read, under `parent`, named from `prefix`. */
function makePrivateFolderSync(parent: string, prefix: string): string {
  mkdirSync(parent, { recursive: true, mode: OWNER_DIR });
  return mkdtempSync(`${parent}/${prefix}`);
}

/** A folder made, with its parents, only this user can read. */
function makeFolderSync(path: string): void {
  mkdirSync(path, { recursive: true, mode: OWNER_DIR });
}

/** What a failed whole-file write of `path` failed with, its step named, and what it left. */
function writeFailureOf(path: string, failure: PrivateFileFailure): Error {
  const { step, cause, leftover } = failure;
  let left = "";
  if (leftover !== undefined) {
    left = `; it left ${leftover}`;
  }
  return new Error(`could not write ${path}: its ${step} step failed: ${String(cause)}${left}`, { cause });
}

/**
 * Writes `text` to `path`, which must not be there yet, owner's own at `mode`, whole and synced. A failure names its
 * step; a folder that could not be synced after the file was written is no failure, as the file is there.
 */
function writeNewSync(path: string, input: { readonly text: string; readonly mode: number }): void {
  const written = writePrivateFile(path, encoder.encode(input.text), {
    mode: input.mode,
    unique: crypto.randomUUID(),
  });
  if (!written.ok) {
    throw writeFailureOf(path, written.error);
  }
  noteWritten(path, written.value);
}

/**
 * Puts a file holding `text` at `path`, its folder made if need be, only if none is there: true for the one caller
 * that put it, false when one was already there. The one whole-file write makes it whole at a temporary beside it,
 * `<path>.<writer>.<uuid>.tmp`, and only then links it to its name, so the file is never seen without its text; a
 * writer that dies part way leaves that temporary, named for it, for a later run to judge.
 */
function putFileOnceSync(path: string, input: { readonly text: string; readonly writer: string }): boolean {
  mkdirSync(path.slice(0, path.lastIndexOf("/")), { recursive: true, mode: OWNER_DIR });
  const written = writePrivateFile(path, encoder.encode(input.text), {
    mode: OWNER_FILE,
    unique: `${input.writer}.${crypto.randomUUID()}`,
  });
  if (written.ok) {
    noteWritten(path, written.value);
    return true;
  }
  const { step, cause } = written.error;
  if (step === "write" && cause instanceof Error && "code" in cause && cause.code === "EEXIST") {
    return false;
  }
  throw writeFailureOf(path, written.error);
}

/** Removes a folder the check made and everything in it. */
function removeFolderSync(path: string): void {
  rmSync(path, { recursive: true, force: true });
}

/** Writes a new script only this user can read and run. */
function writeExecutableSync(path: string, text: string): void {
  writeNewSync(path, { text, mode: OWNER_EXECUTABLE });
}

/** Writes a new small text file only this user can read. */
function writeOwnTextSync(path: string, text: string): void {
  writeNewSync(path, { text, mode: OWNER_FILE });
}

/** What is at `path`, links followed, or undefined when nothing can be read there. */
function fileIdentitySync(path: string): FileIdentity | undefined {
  try {
    const stats = statSync(path);
    return {
      path,
      size: stats.size,
      mtimeMs: Math.trunc(stats.mtimeMs),
      inode: stats.ino,
      device: stats.dev,
    };
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && typeof error.code === "string") {
      return undefined;
    }
    throw error;
  }
}

/** A file's whole text, or undefined when it cannot be read; reads files the system makes up as it is read. */
function readTextSync(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && typeof error.code === "string") {
      return undefined;
    }
    throw error;
  }
}

/** Closes a file this process opened. */
function closeFileSync(descriptor: number): void {
  closeSync(descriptor);
}

/** Where a link points, as the system says it, or undefined when it cannot be read (another user's process). */
function linkTargetSync(path: string): string | undefined {
  try {
    return readlinkSync(path);
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && typeof error.code === "string") {
      return undefined;
    }
    throw error;
  }
}

/** A path with every link resolved, or undefined when it cannot be. */
function realPathSync(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && typeof error.code === "string") {
      return undefined;
    }
    throw error;
  }
}

/** The names in a folder, or undefined when it cannot be listed. */
function folderNamesSync(path: string): readonly string[] | undefined {
  try {
    return readdirSync(path);
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && typeof error.code === "string") {
      return undefined;
    }
    throw error;
  }
}

export type { FileIdentity };
export {
  closeFileSync,
  fileIdentitySync,
  folderNamesSync,
  linkTargetSync,
  makeFolderSync,
  makePrivateFolderSync,
  putFileOnceSync,
  readTextSync,
  realPathSync,
  removeFolderSync,
  writeExecutableSync,
  writeOwnTextSync,
};
