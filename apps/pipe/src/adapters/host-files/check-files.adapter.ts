import {
  chmodSync,
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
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

/** Makes a folder only if none is there: true for the one caller that made it, false when it was already there. */
function makeFolderOnceSync(path: string): boolean {
  try {
    mkdirSync(path, { mode: OWNER_DIR });
    return true;
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") {
      return false;
    }
    throw error;
  }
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

/**
 * A file opened to add to its end, only this user able to read it, for a detached process's output: every writer
 * adds after the others and none cuts what another wrote. The caller closes it once the process has it.
 */
function openToAppendSync(path: string): number {
  return openSync(path, "a", OWNER_FILE);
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
  makeFolderOnceSync,
  makeFolderSync,
  makePrivateFolderSync,
  openToAppendSync,
  readTextSync,
  realPathSync,
  removeFolderSync,
  writeExecutableSync,
  writeOwnTextSync,
};
