import { constants, readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import type { OpenFile, OpenFiles } from "../process-facts.port.ts";

/*
 * A Linux process's open regular files, from every thread's descriptor table under /proc/<pid>/task (proc(5)):
 * threads can hold tables of their own, so each is read and the answer is their union. A table is listed, each
 * descriptor read, and the table listed again; a table that moved while it was read, or a descriptor whose file
 * changed, is read again. The threads are listed again after every pass, and a thread that started since is read too,
 * until a listing names no thread left unread: then every descriptor held throughout the read is named. A thread that
 * ended needs no read, as what its table held is held no longer, or by a thread that remains; a process that ended
 * leaves no threads to list. A process whose threads or tables do not hold still within MAX_PASSES listings throws:
 * the caller answers `unreadable`, never a partial list. The paths alone (`openPathsOf`) are read from one listing
 * and the links only, as only the descriptors held throughout matter to them.
 */

const OCTAL_BASE = 8;
const ACCESS_MODE_VARIANTS = 4;
const FD_FLAGS = /^flags:\s*(?<flags>[0-7]+)$/mu;
/**
 * The listings of a process's threads one read makes, each reading the tables not yet read whole. A program settles in
 * two or three (a Bun program starts its threads in a burst just after it starts); one that never settles is unknown.
 */
const MAX_PASSES = 8;

/** One read of a process's tables: the threads read whole, what they hold, and every descriptor listed to read it. */
interface Scan {
  readonly tasks: string;
  readonly limit: number;
  readonly settled: Set<string>;
  readonly files: Map<string, OpenFile>;
  descriptors: number;
}

function isClosed(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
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
 * one that came to hold another file while it was read.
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
    throw error;
  }
}

/**
 * One thread's descriptors, sorted, or undefined for a thread that ended. A thread that ended is no proof its process
 * did, so it never reads as the process's absence.
 */
function listingOf(table: string): string[] | undefined {
  try {
    return readdirSync(`${table}/fd`).sort();
  } catch (error) {
    if (isClosed(error)) {
      return undefined;
    }
    throw error;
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
  if (descriptors.join(" ") !== listingOf(table)?.join(" ")) {
    return undefined;
  }
  return files;
}

/**
 * Reads one thread's table and keeps what it held: `settled` once it is read whole or its thread ended, as a thread
 * that ended holds nothing more to read; `moved` when it changed while it was read, for the next pass to read again;
 * `over` once the descriptors listed pass the scan's limit.
 */
function readTable(scan: Scan, task: string): "settled" | "moved" | "over" {
  const table = `${scan.tasks}/${task}`;
  const listed = listingOf(table);
  if (listed === undefined) {
    return "settled";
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
  for (let pass = 0; pass < MAX_PASSES; pass += 1) {
    const tasks = readdirSync(scan.tasks);
    if (tasks.every((task) => scan.settled.has(task))) {
      return { files: [...scan.files.values()], descriptors: scan.descriptors };
    }
    if (!readPass(scan, tasks)) {
      return undefined;
    }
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
