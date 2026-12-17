import { closeSync, constants, fstatSync, mkdirSync, openSync, writeSync } from "node:fs";

/*
 * Confined `node:fs` O_APPEND file writer for multi-process JSONL transcripts (`seatd-pipe --acp`, `--codex`,
 * and `--sync-agy`), and the opener of a log a detached agent check appends its output to. Bun's file API has no O_APPEND flag; read-and-rewrite would race across processes and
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

function writeAllBytesSync(
  bytes: Uint8Array,
  options: {
    readonly filePath: string;
    writeChunk(slice: Uint8Array): number;
  },
): void {
  let offset = 0;
  while (offset < bytes.byteLength) {
    const written = options.writeChunk(bytes.subarray(offset));
    if (written <= 0) {
      throw new Error(`short zero-byte write while appending to ${options.filePath}`);
    }
    offset += written;
  }
}

/**
 * A file opened to add to its end, only this user able to read it, for a detached process's output: every writer
 * adds after the others and none cuts what another wrote. The caller closes it once the process has it.
 */
function openToAppendSync(filePath: string): number {
  return openSync(filePath, "a", OWNER_ONLY);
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
    writeAllBytesSync(bytes, {
      filePath,
      writeChunk: (slice: Uint8Array): number => writeSync(descriptor, slice),
    });
  } finally {
    closeSync(descriptor);
  }
}

export { appendFileTextSync, openToAppendSync, writeAllBytesSync };
