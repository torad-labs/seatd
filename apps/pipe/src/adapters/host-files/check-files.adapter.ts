import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";

/*
 * The files `seatd-pipe --check` keeps: a private folder of its own for each run, removed whole when the run ends,
 * the small script that puts the recorder in the agent's place on the translator's PATH, and what a file is (its
 * size, change time and inode), which tells one build or one agent install from another without reading it.
 */

const OWNER_DIR = 0o700;
const OWNER_EXECUTABLE = 0o700;
const OWNER_FILE = 0o600;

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

/** Removes a folder the check made and everything in it. */
function removeFolderSync(path: string): void {
  rmSync(path, { recursive: true, force: true });
}

/** Writes a script only this user can read and run. */
function writeExecutableSync(path: string, text: string): void {
  writeFileSync(path, text, { mode: OWNER_EXECUTABLE });
  chmodSync(path, OWNER_EXECUTABLE);
}

/** Writes a small text file only this user can read. */
function writeOwnTextSync(path: string, text: string): void {
  writeFileSync(path, text, { mode: OWNER_FILE });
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
  fileIdentitySync,
  folderNamesSync,
  makeFolderSync,
  makePrivateFolderSync,
  readTextSync,
  removeFolderSync,
  writeExecutableSync,
  writeOwnTextSync,
};
