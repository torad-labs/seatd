import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import type { Read } from "../process-facts.port.ts";
import { MAX_STAT_BYTES } from "./stat-line.ts";

/*
 * Where Linux's process reads are made, /proc (proc(5)), and what a failed read of it means: no process only while
 * the table is the one the adapter started with.
 */

const UNREADABLE_FOLDER_CODES: ReadonlySet<string> = new Set([
  "ENOENT",
  "EACCES",
  "EPERM",
  "ENOTDIR",
  "ELOOP",
]);

export function codeOf(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string") {
    return error.code;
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

export function unreadable<Value>(reason: string): Read<Value> {
  return { kind: "unreadable", reason };
}

/** A folder's device and inode, or undefined when it cannot be read. */
export function identityOf(folder: string): string | undefined {
  try {
    const record = statSync(folder, { bigint: true });
    return `${record.dev}:${record.ino}`;
  } catch (error) {
    const code = codeOf(error);
    if (code !== undefined && UNREADABLE_FOLDER_CODES.has(code)) {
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
    if (!existsSync(`${proc.root}/self`)) {
      return unreadable(`${proc.root} holds no process table`);
    }
    if (proc.identity === undefined || identityOf(proc.root) !== proc.identity) {
      return unreadable(`${proc.root} is no longer the process table it was`);
    }
    return { kind: "absent" };
  }
  return unreadable(`${path} cannot be read: ${code ?? String(error)}`);
}
