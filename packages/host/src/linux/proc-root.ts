import { closeSync, openSync, readFileSync, readlinkSync, readSync, statSync } from "node:fs";
import { type Read, unreadable } from "../process-facts.port.ts";
import { codeOf, hasErrorCode } from "../thrown-error.ts";
import { MAX_STAT_BYTES } from "./stat-line.ts";

/*
 * Where Linux's process reads are made, /proc (proc(5)), and what a failed read of it means: no process only while
 * the table is the one the adapter started with. A table is this process's own only when its `self` names this
 * process's own pid: a /proc mounted for another pid namespace (one this process's namespace is a child of, never
 * remounted) numbers every process otherwise, so a pid kill(2) takes names another process there, or none.
 */

/**
 * Expected /proc read errors: a process that exits mid-scan, one this user may not read, and a link to a path longer
 * than PATH_MAX (ENAMETOOLONG), which any process can make by working in a folder that deep.
 */
const IGNORABLE_PROC_CODES: ReadonlySet<string> = new Set([
  "ENOENT",
  "ESRCH",
  "EACCES",
  "EPERM",
  "ENOTDIR",
  "ELOOP",
  "ENAMETOOLONG",
]);

const UNREADABLE_FOLDER_CODES: ReadonlySet<string> = new Set([
  "ENOENT",
  "EACCES",
  "EPERM",
  "ENOTDIR",
  "ELOOP",
]);

const UNREADABLE_FILE_CODES: ReadonlySet<string> = new Set([
  "ENOENT",
  "EACCES",
  "EPERM",
  "ENOTDIR",
  "EISDIR",
]);

/** What names a process in /proc, and in a `children` file. */
export const POSITIVE_ID: RegExp = /^[1-9]\d*$/u;

export function isIgnorableProcError(error: unknown): boolean {
  return hasErrorCode(error, IGNORABLE_PROC_CODES);
}

/** A file's text, trimmed; undefined for one that is empty or cannot be read. */
export function textOf(path: string): string | undefined {
  try {
    const text = readFileSync(path, "utf8").trim();
    if (text.length > 0) {
      return text;
    }
  } catch (error) {
    if (hasErrorCode(error, UNREADABLE_FILE_CODES)) {
      return undefined;
    }
    throw error;
  }
  return undefined;
}

/** The first `MAX_STAT_BYTES` of a file, read in one bounded read. */
export function boundedRead(path: string): string {
  const descriptor = openSync(path, "r");
  try {
    const bytes = new Uint8Array(MAX_STAT_BYTES);
    const length = readSync(descriptor, bytes, 0, MAX_STAT_BYTES, 0);
    return new TextDecoder().decode(bytes.subarray(0, length));
  } finally {
    closeSync(descriptor);
  }
}

/** Whether the table at `root` numbers processes as this process does: its `self` names this process's own pid. */
export function isOwnTable(root: string): boolean {
  try {
    return readlinkSync(`${root}/self`) === String(process.pid);
  } catch (error) {
    if (codeOf(error) === "EINVAL" || hasErrorCode(error, UNREADABLE_FOLDER_CODES)) {
      return false;
    }
    throw error;
  }
}

/** A folder's device and inode, or undefined when it cannot be read. */
export function identityOf(folder: string): string | undefined {
  try {
    const record = statSync(folder, { bigint: true });
    return `${record.dev}:${record.ino}`;
  } catch (error) {
    if (hasErrorCode(error, UNREADABLE_FOLDER_CODES)) {
      return undefined;
    }
    throw error;
  }
}

/** Where the reads are made: the proc root, and the device and inode it had when the adapter was made. */
export interface ProcRoot {
  readonly root: string;
  readonly identity: string | undefined;
}

/**
 * What a failed read of `path` says. No entry is no process only where the process table can be read, and only while
 * the proc root is the one the adapter started with: a /proc unmounted or replaced since reads every pid as missing.
 */
export function failedRead<Value>(
  error: unknown,
  paths: { readonly proc: ProcRoot; readonly path: string },
): Read<Value> {
  const { proc, path } = paths;
  const code = codeOf(error);
  if (code === "ENOENT" || code === "ESRCH") {
    if (!isOwnTable(proc.root)) {
      return unreadable(`${proc.root} holds no process table of this process's own`);
    }
    if (proc.identity === undefined || identityOf(proc.root) !== proc.identity) {
      return unreadable(`${proc.root} is no longer the process table it was`);
    }
    return { kind: "absent" };
  }
  return unreadable(`${path} cannot be read: ${code ?? String(error)}`);
}
