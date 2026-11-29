import { constants, readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import type { OpenFile, OpenFiles } from "../process-facts.port.ts";

/*
 * A Linux process's open regular files, from every thread's descriptor table under /proc/<pid>/task (proc(5)):
 * threads can hold tables of their own, so each is read and the answer is their union. A table is listed, each
 * descriptor read, and the table listed again, and a descriptor whose file changed while it was read, or a table that
 * moved, throws: the caller answers `unreadable`, never a partial list.
 */

const OCTAL_BASE = 8;
const ACCESS_MODE_VARIANTS = 4;
const FD_FLAGS = /^flags:\s*(?<flags>[0-7]+)$/mu;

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

/** The regular file one descriptor holds, or undefined for anything else or one closed while it was read. */
function regularFile(table: string, descriptor: string): OpenFile | undefined {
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
      throw new Error("descriptor identity changed during the scan");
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

/** One thread's descriptors, sorted. A thread that ended is no proof its process did, so it throws as unreadable. */
function listingOf(table: string): string[] {
  try {
    return readdirSync(`${table}/fd`).sort();
  } catch (error) {
    if (isClosed(error)) {
      throw new Error("a thread ended while its descriptors were read", { cause: error });
    }
    throw error;
  }
}

/** One thread's table, read whole and listed again. */
function filesOfTable(table: string, descriptors: readonly string[]): OpenFile[] {
  const files = descriptors.flatMap((descriptor) => regularFile(table, descriptor) ?? []);
  if (descriptors.join(" ") !== listingOf(table).join(" ")) {
    throw new Error("descriptor table changed during the scan");
  }
  return files;
}

/**
 * The open regular files of process `pid` under `root`, or undefined when its tables hold more than `limit`
 * descriptors. A process that ended throws ENOENT from its task folder, for the caller to read as absent.
 */
export function openFilesOf(
  root: string,
  request: { readonly pid: number; readonly limit: number },
): OpenFiles | undefined {
  const tasks = readdirSync(`${root}/${request.pid}/task`);
  const files = new Map<string, OpenFile>();
  let descriptors = 0;
  for (const task of tasks) {
    const table = `${root}/${request.pid}/task/${task}`;
    const listed = listingOf(table);
    descriptors += listed.length;
    if (descriptors > request.limit) {
      return undefined;
    }
    for (const file of filesOfTable(table, listed)) {
      files.set(`${file.descriptor}:${file.device}:${file.inode}:${file.isWritable}:${file.path}`, file);
    }
  }
  return { files: [...files.values()], descriptors };
}
