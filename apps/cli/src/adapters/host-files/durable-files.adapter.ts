import { closeSync, fsyncSync, openSync, readdirSync } from "node:fs";
import { entryAt } from "./folder-entry.adapter.ts";

/*
 * Making what a swap wrote survive a power cut before the swap relies on it. fsync is asked of every file and of every
 * folder whose entries changed. On Linux that reaches the disk. On macOS it reaches only the drive, which may hold it in
 * its cache and write it out of order, so a host that offers more (macOS's F_FULLFSYNC, from the composition) is asked
 * for that too, after the fsync.
 */

/**
 * Asks the drive to write out its cache, as macOS's F_FULLFSYNC does: true when the host did, false where it could not
 * (a filesystem that does not support it), where the fsync already asked was all there was.
 */
type DiskFlush = (descriptor: number) => boolean;

/** Flushes the file or folder at `path` to the disk: its data and, for a folder, its entries. */
function flushPath(path: string, disk: DiskFlush | undefined): void {
  const descriptor = openSync(path, "r");
  try {
    fsyncSync(descriptor);
    disk?.(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

/** Flushes each file directly in `folder`, then the folder's own entries. A link is an entry, flushed with the folder. */
function flushFolder(folder: string, disk: DiskFlush | undefined): void {
  for (const name of readdirSync(folder)) {
    if (entryAt(`${folder}/${name}`).kind === "file") {
      flushPath(`${folder}/${name}`, disk);
    }
  }
  flushPath(folder, disk);
}

export type { DiskFlush };
export { flushFolder, flushPath };
