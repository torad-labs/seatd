import { closeSync, constants, fstatSync, openSync, writeSync } from "node:fs";
import type { SessionNameLines } from "#features/names/session-name-lines.port.ts";
import { NEWLINE_BYTE, NotRegularFileError, readRange, withDescriptor } from "./transcript-bytes.adapter.ts";
import { isExpectedFsError } from "./transcript-files.ts";

const KIBIBYTE = 1024;
const MAX_READ_MEBIBYTES = 4;
/** The most a later read of one file takes at once, so a burst of output is read in bounded steps. */
const MAX_READ_BYTES: number = MAX_READ_MEBIBYTES * KIBIBYTE * KIBIBYTE;
const APPEND_EXISTING_FLAGS: number =
  constants.O_WRONLY + constants.O_APPEND + constants.O_NOFOLLOW + constants.O_NONBLOCK;

const utf8 = new TextDecoder();

/** Where each file was read to: the byte after the last whole line taken. */
type Offsets = Map<string, number>;

/** The `code` of a system error such as `ENOENT`, when it has one. */
function codeOf(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return undefined;
}

function linesFrom(
  descriptor: number,
  range: { readonly from: number; readonly to: number },
): { readonly lines: readonly string[]; readonly end: number } {
  const bytes = readRange(descriptor, range);
  const lastNewline = bytes.lastIndexOf(NEWLINE_BYTE);
  if (lastNewline < 0) {
    return { lines: [], end: range.from };
  }
  const lines = utf8
    .decode(bytes.subarray(0, lastNewline))
    .split("\n")
    .filter((line) => line.trim().length > 0);
  return { lines, end: range.from + lastNewline + 1 };
}

/** The byte after the first newline at or past `from`, read in bounded steps; undefined when none is there yet. */
function pastNextNewline(
  descriptor: number,
  at: { readonly from: number; readonly size: number },
): number | undefined {
  const { size } = at;
  for (let { from } = at; from < size; from += MAX_READ_BYTES) {
    const newline = readRange(descriptor, { from, to: Math.min(size, from + MAX_READ_BYTES) }).indexOf(
      NEWLINE_BYTE,
    );
    if (newline >= 0) {
      return from + newline + 1;
    }
  }
  return undefined;
}

/**
 * The next step of whole lines from `from`, and where the read after it starts: `from` itself while no whole line is
 * there. A line longer than a step holds no name entry, which is short, so it is passed over once its newline is
 * written; until then it waits, as any line still being written does.
 */
function nextLinesFrom(
  descriptor: number,
  at: { readonly from: number; readonly size: number },
): { readonly lines: readonly string[]; readonly end: number } {
  const { from, size } = at;
  const read = linesFrom(descriptor, { from, to: Math.min(size, from + MAX_READ_BYTES) });
  if (read.end > from) {
    return read;
  }
  const next = pastNextNewline(descriptor, { from: from + MAX_READ_BYTES, size });
  if (next === undefined) {
    return read;
  }
  return linesFrom(descriptor, { from: next, to: Math.min(size, next + MAX_READ_BYTES) });
}

/** The first read starts at a line's start: the byte after the last newline before the window, or the file's start. */
function firstStartOf(
  descriptor: number,
  options: { readonly size: number; readonly window: number },
): number {
  const { size } = options;
  const start = Math.max(0, size - options.window);
  if (start === 0) {
    return 0;
  }
  return pastNextNewline(descriptor, { from: start - 1, size }) ?? size;
}

/** What the reads know of each file: where each was read to, and which first reads began past its start. */
interface ReadState {
  readonly offsets: Offsets;
  readonly cut: Set<string>;
}

function readNewLines(
  state: ReadState,
  file: { readonly path: string; readonly firstBytes: number },
): readonly string[] | undefined {
  const { path, firstBytes } = file;
  const { offsets, cut } = state;
  try {
    return withDescriptor(path, (descriptor) => {
      const stat = fstatSync(descriptor);
      if (!stat.isFile()) {
        return;
      }
      const { size } = stat;
      let from = offsets.get(path);
      if (from === undefined || from > size) {
        from = firstStartOf(descriptor, { size, window: firstBytes });
        if (from > 0) {
          cut.add(path);
        } else {
          cut.delete(path);
        }
      }
      const read = nextLinesFrom(descriptor, { from, size });
      offsets.set(path, read.end);
      return read.lines;
    });
  } catch (error) {
    if (error instanceof NotRegularFileError || isExpectedFsError(error)) {
      // A file not there yet, non-regular, or one this user may not read, has no names to give.
      return undefined;
    }
    throw error;
  }
}

/** The whole lines from the file's start to its end that hold `needle`, read in bounded steps. */
function linesHoldingIn(
  descriptor: number,
  scan: { readonly size: number; readonly needle: string },
): readonly string[] {
  const { size, needle } = scan;
  const holding: string[] = [];
  let from = 0;
  let read = nextLinesFrom(descriptor, { from, size });
  while (read.end > from) {
    holding.push(...read.lines.filter((line) => line.includes(needle)));
    ({ end: from } = read);
    read = nextLinesFrom(descriptor, { from, size });
  }
  return holding;
}

function readLinesHolding(path: string, needle: string): readonly string[] | undefined {
  try {
    return withDescriptor(path, (descriptor) => {
      // Only a file holds names. A folder is no session's file: read by its size, which some filesystems give as 0,
      // it would pass for one that names nothing.
      const stat = fstatSync(descriptor);
      if (!stat.isFile()) {
        return;
      }
      return linesHoldingIn(descriptor, { size: stat.size, needle });
    });
  } catch (error) {
    if (codeOf(error) === "ENOENT") {
      return [];
    }
    return undefined;
  }
}

function isExpectedAppendError(error: unknown): boolean {
  const code = codeOf(error);
  return isExpectedFsError(error) || code === "EROFS" || code === "ENOSPC";
}

function appendLineToFile(path: string, line: string): boolean {
  let descriptor: number | undefined;
  try {
    // Open without O_CREAT and with O_NOFOLLOW | O_NONBLOCK so symlinks and FIFOs are never written through.
    descriptor = openSync(path, APPEND_EXISTING_FLAGS);
    if (!fstatSync(descriptor).isFile()) {
      return false;
    }
    const encoded = new TextEncoder().encode(`${line}\n`);
    let written = 0;
    while (written < encoded.byteLength) {
      const took = writeSync(descriptor, encoded, written);
      if (took === 0) {
        return false;
      }
      written += took;
    }
    return true;
  } catch (error) {
    if (isExpectedAppendError(error)) {
      return false;
    }
    throw error;
  } finally {
    if (descriptor !== undefined) {
      closeSync(descriptor);
    }
  }
}

/** Session names read from the files their harness appends them to, each file followed from where it was last read. */
export function createSessionNameLines(): SessionNameLines {
  const state: ReadState = { offsets: new Map(), cut: new Set() };
  return {
    newLines: (
      path: string,
      { firstBytes }: { readonly firstBytes: number },
    ): readonly string[] | undefined => readNewLines(state, { path, firstBytes }),
    isReadFromStart: (path: string): boolean => !state.cut.has(path),
    linesHolding: (path: string, needle: string): readonly string[] | undefined =>
      readLinesHolding(path, needle),
    append: (path: string, line: string): boolean => appendLineToFile(path, line),
  };
}
