import { closeSync, constants, fstatSync, mkdirSync, openSync, writeSync } from "node:fs";

/*
 * Confined `node:fs` O_APPEND file writer for multi-process JSONL transcripts (`seatd-pipe --acp`, `--codex`,
 * and `--sync-agy`). Bun's file API has no O_APPEND flag; read-and-rewrite would race across processes and
 * scale O(file size) per line. Allowed by `.dependency-cruiser.mjs` (`node-only-in-host-files`).
 *
 * The write is synchronous, so it must never wait on anything: one that waited would hold the whole process, its
 * signal handlers and its shutdown with it. So the file is opened non-blocking and written only when it is a regular
 * file; a FIFO, a device or a socket put in a transcript's place is refused at once, never waited on.
 */

const OWNER_ONLY = 0o600;
const OWNER_DIR = 0o700;
const encoder = new TextEncoder();

function parentDirOf(filePath: string): string | undefined {
  const slash = filePath.lastIndexOf("/");
  if (slash <= 0) {
    return undefined;
  }
  return filePath.slice(0, slash);
}

/** Atomically appends UTF-8 `text` to `filePath` using OS-level `O_APPEND`, creating parent dirs if needed. */
function appendFileTextSync(filePath: string, text: string): void {
  if (text.length === 0) {
    return;
  }
  const dir = parentDirOf(filePath);
  if (dir !== undefined) {
    mkdirSync(dir, { recursive: true, mode: OWNER_DIR });
  }
  const bytes = encoder.encode(text);
  const { O_WRONLY, O_CREAT, O_APPEND, O_NONBLOCK } = constants;
  const descriptor = openSync(filePath, O_WRONLY + O_CREAT + O_APPEND + O_NONBLOCK, OWNER_ONLY);
  try {
    if (!fstatSync(descriptor).isFile()) {
      throw new Error(`${filePath} is not a regular file, so nothing is appended to it`);
    }
    let offset = 0;
    while (offset < bytes.byteLength) {
      offset += writeSync(descriptor, bytes, offset, bytes.byteLength - offset);
    }
  } finally {
    closeSync(descriptor);
  }
}

export { appendFileTextSync };
