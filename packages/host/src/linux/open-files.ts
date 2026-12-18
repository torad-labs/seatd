import { constants, existsSync, readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import type { OpenFile, OpenFiles } from "../process-facts.port.ts";
import { codeOf } from "./proc-root.ts";

/*
 * A Linux process's open regular files, from every thread's descriptor table under /proc/<pid>/task (proc(5)):
 * threads can hold tables of their own, so each is read and the answer is their union. A table is listed, each
 * descriptor read, and the table listed again; a table that moved while it was read, a descriptor whose file changed,
 * or a thread whose table the kernel refused mid-exit (ESRCH, EACCES or EPERM), is read again on the next pass. The
 * threads are listed again after every pass, and a thread that started since is read too. The read ends when two
 * listings in a row name the same threads, every one of them read whole, and the last thread named is still there: a
 * listing of task/ is no snapshot, and stops early when the thread it has just named ends, so a listing whose last
 * thread ended may have left later threads out. A thread that ended (its table gone, or its stat line `Z` or `X`)
 * needs no read: the table it held is closed, or held by a thread that remains and is read in its own right. Then
 * every descriptor held throughout the read by a thread that each listing named is in the answer. What this cannot
 * rule out: a thread with a table of its own that both of the last two listings left out, which needs the thread
 * named just before it to end as each listing named it, and a thread id reused within the read. A process that ended
 * leaves no threads to list. A process whose threads or tables do not hold still within MAX_PASSES listings throws:
 * the caller answers `unreadable`, never a partial list. The paths alone (`openPathsOf`) are read from one listing and
 * the links only, as only the descriptors held throughout matter to them.
 */

const OCTAL_BASE = 8;
const ACCESS_MODE_VARIANTS = 4;
const FD_FLAGS = /^flags:\s*(?<flags>[0-7]+)$/mu;
/**
 * The listings of a process's threads one read makes, each reading the tables not yet read whole. A program settles in
 * two or three (a Bun program starts its threads in a burst just after it starts); one that never settles is unknown.
 */
const MAX_PASSES = 8;
/** What the kernel answers for a thread's table while that thread is ending: its table is read again next pass. */
const ENDING_CODES: ReadonlySet<string> = new Set(["ESRCH", "EACCES", "EPERM"]);
/**
 * The states of a thread's stat line that has ended (proc(5)), read only when its table refuses its reader. This is a
 * guard for a case not seen: a first thread that exited while another runs stays listed as a zombie, and a review
 * held that its table refuses a reader that is not root, which would refuse the seat for as long as it runs. On
 * 7.2.12 (OrbStack, December 2026) such a thread's table was owned by its user, readable and empty, so the refusal
 * was not observed; no other kernel was tested. It rests on a claim about the kernel that no test here proves: a
 * thread has released its descriptor table before its stat line shows `Z` or `X`. Believed because do_exit() in
 * kernel/exit.c calls exit_files() before exit_notify(), and exit_notify() is what sets exit_state to EXIT_ZOMBIE or
 * EXIT_DEAD, the field get_task_state() in fs/proc/array.c prints as `Z` or `X`. Check that order before relying on it.
 */
const ENDED_STATES: ReadonlySet<string> = new Set(["Z", "X", "x"]);

/** One read of a process's tables: the threads read whole, what they hold, and every descriptor listed to read it. */
interface Scan {
  readonly tasks: string;
  readonly limit: number;
  readonly settled: Set<string>;
  readonly files: Map<string, OpenFile>;
  descriptors: number;
}

function isClosed(error: unknown): boolean {
  return codeOf(error) === "ENOENT";
}

function isEnding(error: unknown): boolean {
  const code = codeOf(error);
  return code !== undefined && ENDING_CODES.has(code);
}

function isWritable(table: string, descriptor: string): boolean {
  const flags = FD_FLAGS.exec(readFileSync(`${table}/fdinfo/${descriptor}`, "utf8"))?.groups?.flags;
  if (flags === undefined) {
    throw new Error("descriptor access mode is unavailable");
  }
  const mode = Number.parseInt(flags, OCTAL_BASE) % ACCESS_MODE_VARIANTS;
  return mode === constants.O_WRONLY || mode === constants.O_RDWR;
}

/**
 * The regular file one descriptor holds, undefined for anything else or one closed while it was read, or `moved` for
 * one that came to hold another file, or whose thread the kernel refused as it ended, while it was read.
 */
function regularFile(table: string, descriptor: string): OpenFile | "moved" | undefined {
  try {
    const link = `${table}/fd/${descriptor}`;
    const before = statSync(link, { bigint: true });
    if (!before.isFile()) {
      return undefined;
    }
    const writable = isWritable(table, descriptor);
    const path = readlinkSync(link);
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
    if (isEnding(error)) {
      return "moved";
    }
    throw error;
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
 * reads as the process's absence; `moved` for a table the kernel refused while its thread was ending.
 */
function listingOf(table: string): string[] | "ended" | "moved" {
  try {
    return readdirSync(`${table}/fd`).sort();
  } catch (error) {
    if (isClosed(error)) {
      return "ended";
    }
    if (!isEnding(error)) {
      throw error;
    }
    if (hasEnded(table)) {
      return "ended";
    }
    return "moved";
  }
}

/** One thread's table, read whole and listed again, or undefined when it moved or its thread ended meanwhile. */
function filesOfTable(table: string, descriptors: readonly string[]): OpenFile[] | undefined {
  const files: OpenFile[] = [];
  for (const descriptor of descriptors) {
    const file = regularFile(table, descriptor);
    if (file === "moved") {
      return undefined;
    }
    if (file !== undefined) {
      files.push(file);
    }
  }
  const after = listingOf(table);
  if (typeof after === "string" || descriptors.join(" ") !== after.join(" ")) {
    return undefined;
  }
  return files;
}

/**
 * Reads one thread's table and keeps what it held: `settled` once it is read whole or its thread ended, as a thread
 * that ended holds nothing more to read; `moved` when it changed or was refused while it was read, for the next pass
 * to read again; `over` once the descriptors listed pass the scan's limit.
 */
function readTable(scan: Scan, task: string): "settled" | "moved" | "over" {
  const table = `${scan.tasks}/${task}`;
  const listed = listingOf(table);
  if (typeof listed === "string") {
    if (listed === "ended") {
      return "settled";
    }
    return "moved";
  }
  scan.descriptors += listed.length;
  if (scan.descriptors > scan.limit) {
    return "over";
  }
  const files = filesOfTable(table, listed);
  if (files === undefined) {
    return "moved";
  }
  for (const file of files) {
    scan.files.set(`${file.descriptor}:${file.device}:${file.inode}:${file.isWritable}:${file.path}`, file);
  }
  return "settled";
}

/** Reads the table of every thread in `tasks` not yet read whole. False once the descriptors listed pass the limit. */
function readPass(scan: Scan, tasks: readonly string[]): boolean {
  for (const task of tasks.filter((each) => !scan.settled.has(each))) {
    const read = readTable(scan, task);
    if (read === "over") {
      return false;
    }
    if (read === "settled") {
      scan.settled.add(task);
    }
  }
  return true;
}

/**
 * Whether a listing of the threads ends the read: it names the threads the one before it named, every one read whole,
 * and its last thread is still there, so the listing did not stop early when that thread ended.
 */
function holdsStill(
  scan: Scan,
  listings: { readonly before: readonly string[]; readonly now: readonly string[] },
): boolean {
  const { before, now } = listings;
  const named = new Set(before);
  const last = now.at(-1);
  return (
    now.length === named.size &&
    now.every((task) => named.has(task) && scan.settled.has(task)) &&
    (last === undefined || existsSync(`${scan.tasks}/${last}`))
  );
}

/** What one descriptor's link names, or undefined for one closed while the table was read. Never touches that file. */
function linkTargetOf(table: string, descriptor: string): string | undefined {
  try {
    return readlinkSync(`${table}/fd/${descriptor}`);
  } catch (error) {
    if (isClosed(error)) {
      return undefined;
    }
    throw error;
  }
}

/**
 * The open regular files of process `pid` under `root`, or undefined when reading its tables lists more than `limit`
 * descriptors, every pass's together. A process that ended throws ENOENT from its task folder, for the caller to read
 * as absent.
 */
export function openFilesOf(
  root: string,
  request: { readonly pid: number; readonly limit: number },
): OpenFiles | undefined {
  const scan: Scan = {
    tasks: `${root}/${request.pid}/task`,
    limit: request.limit,
    settled: new Set(),
    files: new Map(),
    descriptors: 0,
  };
  let before: readonly string[] | undefined;
  for (let pass = 0; pass < MAX_PASSES; pass += 1) {
    // The kernel's order, never sorted: the last thread a listing names is the one it may have stopped early at.
    const now = readdirSync(scan.tasks);
    if (before !== undefined && holdsStill(scan, { before, now })) {
      return { files: [...scan.files.values()], descriptors: scan.descriptors };
    }
    if (!readPass(scan, now)) {
      return undefined;
    }
    before = now;
  }
  throw new Error(`its threads or their descriptor tables did not hold still for ${MAX_PASSES} listings`);
}

/**
 * The paths process `pid`'s descriptors name under `root`, read from their links alone: unlike `openFilesOf`, nothing
 * here stats the file a descriptor holds, so a file on a mount that no longer answers (a hung NFS or FUSE server)
 * cannot hang the read. Sockets, pipes and the like name no path and are left out. Only the process's own table is
 * read, once: a descriptor closed while it is read is left out and one opened after the listing is not seen, and
 * every descriptor held throughout is named. More than `limit` descriptors is undefined. A process that ended throws
 * ENOENT from its table, for the caller to read as absent.
 */
export function openPathsOf(
  root: string,
  request: { readonly pid: number; readonly limit: number },
): readonly string[] | undefined {
  const table = `${root}/${request.pid}`;
  const listed = readdirSync(`${table}/fd`);
  if (listed.length > request.limit) {
    return undefined;
  }
  const paths = listed.flatMap((descriptor) => linkTargetOf(table, descriptor) ?? []);
  return paths.filter((path) => path.startsWith("/"));
}
