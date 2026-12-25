import { constants, readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import type { OpenFile } from "../process-facts.port.ts";
import { codeOf } from "./proc-root.ts";

/*
 * One thread's descriptor table under /proc/<pid>/task/<tid> (proc(5)), read for open-files.ts: listed, each
 * descriptor read, and listed again. What the kernel answers is told apart. A table gone (ENOENT) is a thread that
 * ended. A refusal (ESRCH, EACCES or EPERM) is answered for a thread that is ending, and just the same for a live
 * process whose tables this reader may not read at all (one not dumpable, or another user's): one read cannot tell
 * the two apart, so a refusal is kept and handed back, for the caller to read again or to give up naming it.
 */

const OCTAL_BASE = 8;
const ACCESS_MODE_VARIANTS = 4;
const FD_FLAGS = /^flags:\s*(?<flags>[0-7]+)$/mu;
const REFUSING_CODES: ReadonlySet<string> = new Set(["ESRCH", "EACCES", "EPERM"]);
/**
 * The states of a thread's stat line that has ended (proc(5)), read only when its table refuses its reader. This is a
 * guard for a case not seen: a first thread that exited while another runs stays listed as a zombie, and a review
 * held that its table refuses a reader that is not root, which would refuse the seat for as long as it runs. On
 * 7.2.12 (OrbStack, December 2026) such a thread's table was owned by its user, readable and empty, so the refusal
 * was not observed, and no other kernel was tested. The review's reading of mainline explains why: task_dump_owner()
 * in fs/proc/base.c decides who owns a task's /proc files by the process's dumpable state, no longer by whether the
 * thread still has its memory, so a zombie thread of a dumpable process stays its user's. An older kernel, or a
 * process not dumpable, may still refuse. The guard rests on a claim about the kernel that no test here proves: a
 * thread has released its descriptor table before its stat line shows `Z` or `X`. Believed because do_exit() in
 * kernel/exit.c calls exit_files() before exit_notify(), and exit_notify() is what sets exit_state to EXIT_ZOMBIE or
 * EXIT_DEAD, the field get_task_state() in fs/proc/array.c prints as `Z` or `X`; the review confirmed that order on
 * mainline. Check it before relying on it.
 */
const ENDED_STATES: ReadonlySet<string> = new Set(["Z", "X", "x"]);

/** A refusal the kernel gave a table, kept so that a read that gives up can name it. */
interface Refused {
  readonly refusal: unknown;
}

function isClosed(error: unknown): boolean {
  return codeOf(error) === "ENOENT";
}

function refusedBy(error: unknown): Refused | undefined {
  const code = codeOf(error);
  if (code === undefined || !REFUSING_CODES.has(code)) {
    return undefined;
  }
  return { refusal: error };
}

function isWritable(table: string, descriptor: string): boolean {
  const flags = FD_FLAGS.exec(readFileSync(`${table}/fdinfo/${descriptor}`, "utf8"))?.groups?.flags;
  if (flags === undefined) {
    throw new Error("descriptor access mode is unavailable");
  }
  const mode = Number.parseInt(flags, OCTAL_BASE) % ACCESS_MODE_VARIANTS;
  return mode === constants.O_WRONLY || mode === constants.O_RDWR;
}

/** The path a descriptor's link names, or undefined for one longer than PATH_MAX, which the kernel does not say. */
function pathOf(link: string): string | undefined {
  try {
    return readlinkSync(link);
  } catch (error) {
    if (codeOf(error) === "ENAMETOOLONG") {
      return undefined;
    }
    throw error;
  }
}

/**
 * The regular file one descriptor holds; undefined for anything else, or one closed while it was read; `moved` for
 * one that came to hold another file while it was read; the refusal for one the kernel refused meanwhile.
 */
function regularFile(table: string, descriptor: string): OpenFile | "moved" | Refused | undefined {
  try {
    const link = `${table}/fd/${descriptor}`;
    const before = statSync(link, { bigint: true });
    if (!before.isFile()) {
      return undefined;
    }
    const writable = isWritable(table, descriptor);
    const path = pathOf(link);
    const after = statSync(link, { bigint: true });
    if (before.dev !== after.dev || before.ino !== after.ino) {
      return "moved";
    }
    return {
      descriptor: Number(descriptor),
      isWritable: writable,
      device: before.dev,
      inode: before.ino,
      path,
    };
  } catch (error) {
    if (isClosed(error)) {
      return undefined;
    }
    const refused = refusedBy(error);
    if (refused === undefined) {
      throw error;
    }
    return refused;
  }
}

/** Whether a thread's own stat line says it has ended; a line that cannot be read proves nothing. */
function hasEnded(table: string): boolean {
  try {
    const line = readFileSync(`${table}/stat`, "utf8");
    return ENDED_STATES.has(line.slice(line.lastIndexOf(") ") + 2).charAt(0));
  } catch (error) {
    if (codeOf(error) !== undefined) {
      return false;
    }
    throw error;
  }
}

/**
 * One thread's descriptors, sorted; `ended` for a thread that ended, which is no proof its process did, so it never
 * reads as the process's absence; the refusal for a table the kernel refused, unless its thread's stat line shows it
 * ended.
 */
function listingOf(table: string): string[] | "ended" | Refused {
  try {
    return readdirSync(`${table}/fd`).sort();
  } catch (error) {
    if (isClosed(error)) {
      return "ended";
    }
    const refused = refusedBy(error);
    if (refused === undefined) {
      throw error;
    }
    if (hasEnded(table)) {
      return "ended";
    }
    return refused;
  }
}

/**
 * One thread's table, read whole and listed again; `moved` when it changed or its thread ended meanwhile; the refusal
 * when the kernel refused part of it.
 */
function filesOfTable(table: string, descriptors: readonly string[]): OpenFile[] | "moved" | Refused {
  const files: OpenFile[] = [];
  for (const descriptor of descriptors) {
    const file = regularFile(table, descriptor);
    if (file === "moved" || (file !== undefined && "refusal" in file)) {
      return file;
    }
    if (file !== undefined) {
      files.push(file);
    }
  }
  const after = listingOf(table);
  if (after === "ended") {
    return "moved";
  }
  if (!Array.isArray(after)) {
    return after;
  }
  if (descriptors.join(" ") !== after.join(" ")) {
    return "moved";
  }
  return files;
}

export type { Refused };
export { filesOfTable, isClosed, listingOf };
