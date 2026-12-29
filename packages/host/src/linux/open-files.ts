import { existsSync, readdirSync, readlinkSync, statSync } from "node:fs";
import type { OpenFile, OpenFiles } from "../process-facts.port.ts";
import { codeOf } from "../thrown-error.ts";
import { filesOfTable, isClosed, listingOf, type Refused } from "./descriptor-table.ts";
import { sharesTable } from "./shared-tables.ts";

/*
 * A Linux process's open regular files, from every thread's descriptor table under /proc/<pid>/task (proc(5)):
 * threads can hold tables of their own, so each is read whole (descriptor-table.ts) and the answer is their union.
 *
 * A listing of task/ is no snapshot. proc_task_readdir() in fs/proc/base.c breaks off when the thread it has just
 * named has ended, and when a thread it is about to name has (that one is never named); readdir then resumes by
 * position, counting threads from the first, so the thread after one that left can be skipped while the listing runs
 * on to its end. No listing, and no number of listings that agree, shows that every thread was named. What does: after
 * a listing, task/'s link count is read, which is its threads plus two (proc_task_getattr()), and then each thread
 * named is checked to be there still. A named thread still there was alive when the threads were counted, so when as
 * many distinct threads are named as were counted, the listing named every thread alive at that moment.
 *
 * So the threads are listed, every one not yet read whole is read, and they are listed again, until a listing names
 * every thread alive and all of them are read whole. A table that moved while it was read, or that the kernel
 * refused, is read again on the next pass. A thread that ended needs no read: the table it held is closed, or held by
 * a thread that remains and is read in its own right. Then every descriptor held throughout the read by a thread
 * alive throughout it is in the answer, as that thread was alive at the last count, was named, and was read whole.
 * The one exception: a thread id reused within the read, which would read as the thread that had it, already read.
 *
 * Threads nearly always hold one table together, and a program with a hundred threads is ordinary, so a thread that
 * shares a table already read whole (shared-tables.ts) is not read again. Tables part and never join: a thread that
 * shares one now has shared it since it started, so what it held throughout the read was in that table when it was read.
 *
 * A process reaped has no task/ (ENOENT, which the caller reads as absent); one exited and not yet reaped still lists
 * its first thread, which holds nothing. A process whose every table refuses at its listing, none read and none
 * ended, is one whose tables this reader may not read: it is answered at once with that refusal, as before threads
 * were read again. One whose threads or tables do not hold still within MAX_PASSES listings throws, naming the last
 * refusal if there was one: the caller answers `unreadable`, never a partial list. Each table is charged to the
 * budget once for the descriptors listed, and again only for what it grew by when read again. The paths alone
 * (`openPathsOf`) are read from one listing and the links only, as only the descriptors held throughout matter there.
 */

/**
 * The listings of a process's threads one read makes, each reading the tables not yet read whole. A program settles in
 * two or three (a Bun program starts its threads in a burst just after it starts); one that never settles is unknown.
 */
const MAX_PASSES = 8;
/** task/'s links besides one for each thread: proc_task_getattr() in fs/proc/base.c adds the threads to two. */
const TASK_FOLDER_LINKS = 2;

/** The one root whose thread ids are this kernel's own, so that it can be asked about them. */
const OWN_PROC = "/proc";

/** One read of a process's tables: the threads read whole, what they hold, and the descriptors charged for them. */
interface Scan {
  readonly tasks: string;
  readonly limit: number;
  readonly settled: Set<string>;
  /** One thread of each table read whole, to compare the others with; undefined where the kernel cannot be asked. */
  readonly holders: string[] | undefined;
  readonly charged: Map<string, number>;
  readonly files: Map<string, OpenFile>;
  descriptors: number;
  refused: Refused | undefined;
}

/** Charges a thread's table for the descriptors it lists beyond what it was charged before; false past the limit. */
function charge(scan: Scan, task: string, listed: number): boolean {
  const before = scan.charged.get(task) ?? 0;
  scan.charged.set(task, Math.max(before, listed));
  scan.descriptors += Math.max(0, listed - before);
  return scan.descriptors <= scan.limit;
}

/**
 * Reads one thread's table and keeps what it held: `settled` once it is read whole or its thread ended; `moved` when
 * it changed or was refused while it was read; `refused` when it refused at its listing; `over` past the limit.
 */
function readTable(scan: Scan, task: string): "settled" | "moved" | "refused" | "over" {
  if (scan.holders?.some((holder) => sharesTable(Number(holder), Number(task))) === true) {
    return "settled";
  }
  const table = `${scan.tasks}/${task}`;
  const listed = listingOf(table);
  if (listed === "ended") {
    return "settled";
  }
  if (!Array.isArray(listed)) {
    scan.refused = listed;
    return "refused";
  }
  if (!charge(scan, task, listed.length)) {
    return "over";
  }
  const files = filesOfTable(table, listed);
  if (files === "moved") {
    return "moved";
  }
  if (!Array.isArray(files)) {
    scan.refused = files;
    return "moved";
  }
  for (const file of files) {
    scan.files.set(`${file.descriptor}:${file.device}:${file.inode}:${file.isWritable}:${file.path}`, file);
  }
  scan.holders?.push(task);
  return "settled";
}

/**
 * Reads the table of every thread in `tasks` not yet read whole: `over` past the limit; `refused` when every one
 * refused at its listing and no thread has been read or has ended, so this reader may not read the process's tables.
 */
function readPass(scan: Scan, tasks: readonly string[]): "read" | "refused" | "over" {
  const unread = tasks.filter((task) => !scan.settled.has(task));
  let refusals = 0;
  for (const task of unread) {
    const read = readTable(scan, task);
    if (read === "over") {
      return "over";
    }
    if (read === "settled") {
      scan.settled.add(task);
    }
    if (read === "refused") {
      refusals += 1;
    }
  }
  if (unread.length > 0 && refusals === unread.length && scan.settled.size === 0) {
    return "refused";
  }
  return "read";
}

/**
 * Whether `listed`, just read, names every thread alive: as many distinct threads as task/'s link count now counts,
 * each still there after the count, so each was alive when counted.
 */
function namesEveryThread(scan: Scan, listed: readonly string[]): boolean {
  const named = new Set(listed);
  const counted = statSync(scan.tasks).nlink - TASK_FOLDER_LINKS;
  return named.size === counted && [...named].every((task) => existsSync(`${scan.tasks}/${task}`));
}

/** Why a read gave up, naming the kernel's last refusal of a table if there was one. */
function unsettledReason(scan: Scan): string {
  const reason = `its threads or their descriptor tables did not hold still for ${MAX_PASSES} listings`;
  if (scan.refused === undefined) {
    return reason;
  }
  return `${reason}; the last table refused with ${codeOf(scan.refused.refusal) ?? String(scan.refused.refusal)}`;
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
 * The open regular files of process `pid` under `root`, or undefined when its tables hold more than `limit`
 * descriptors, each table counted once. A process that ended throws ENOENT from its task folder, for the
 * caller to read as absent.
 */
export function openFilesOf(
  root: string,
  request: { readonly pid: number; readonly limit: number },
): OpenFiles | undefined {
  let holders: string[] | undefined;
  if (root === OWN_PROC) {
    holders = [];
  }
  const scan: Scan = {
    tasks: `${root}/${request.pid}/task`,
    limit: request.limit,
    settled: new Set(),
    holders,
    charged: new Map(),
    files: new Map(),
    descriptors: 0,
    refused: undefined,
  };
  for (let pass = 0; pass < MAX_PASSES; pass += 1) {
    const listed = readdirSync(scan.tasks);
    if (listed.every((task) => scan.settled.has(task)) && namesEveryThread(scan, listed)) {
      return { files: [...scan.files.values()], descriptors: scan.descriptors };
    }
    const read = readPass(scan, listed);
    if (read === "over") {
      return undefined;
    }
    if (read === "refused" && scan.refused !== undefined) {
      throw scan.refused.refusal;
    }
  }
  throw new Error(unsettledReason(scan));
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

export { TASK_FOLDER_LINKS };
