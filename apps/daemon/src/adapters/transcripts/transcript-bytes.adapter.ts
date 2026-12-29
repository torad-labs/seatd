import { closeSync, constants, fstatSync, openSync, readSync, statSync } from "node:fs";

/** The errors that mean no file is at the path, as opposed to a file that is there and cannot be reached. */
function isAbsent(error: unknown): boolean {
  if (!(error instanceof Error && "code" in error)) {
    return false;
  }
  return error.code === "ENOENT" || error.code === "ENOTDIR";
}

/** Open regular files without blocking on a FIFO placed at the path. */
export const READ_FLAGS: number = constants.O_RDONLY + constants.O_NONBLOCK;

/** A span of a file's bytes: `from` is the first byte, `to` the one after the last. */
export interface ByteRange {
  readonly from: number;
  readonly to: number;
}

/** The file's byte size; undefined when no regular file is at the path. One that cannot be stat'ed throws. */
export function byteSize(path: string): number | undefined {
  try {
    const stat = statSync(path);
    if (stat.isFile()) {
      return stat.size;
    }
    return undefined;
  } catch (error) {
    if (isAbsent(error)) {
      return undefined;
    }
    throw error;
  }
}

/**
 * Which file stands at the path, as its device and inode, so a file replaced in place reads as another; undefined when
 * no regular file is there. One that cannot be stat'ed throws.
 */
export function fileIdentity(path: string): string | undefined {
  try {
    const stat = statSync(path, { bigint: true });
    if (stat.isFile()) {
      return `${stat.dev}:${stat.ino}`;
    }
    return undefined;
  } catch (error) {
    if (isAbsent(error)) {
      return undefined;
    }
    throw error;
  }
}

/** Raised when a transcript path opens something other than a regular file (e.g. a FIFO or directory). */
export class NotRegularFileError extends Error {
  constructor() {
    super("transcript path is not a regular file");
    this.name = "NotRegularFileError";
  }
}

/** False only when no file is at the path. A file that cannot be stat'ed is still there. */
export function isPresent(path: string): boolean {
  try {
    return byteSize(path) !== undefined;
  } catch (error) {
    if (error instanceof Error && "code" in error && typeof error.code === "string") {
      return true;
    }
    throw error;
  }
}

/** Runs one read against an open regular file. A non-regular file or one that cannot be opened throws. */
export function withDescriptor<Result>(path: string, read: (descriptor: number) => Result): Result {
  const descriptor = openSync(path, READ_FLAGS);
  try {
    if (!fstatSync(descriptor).isFile()) {
      throw new NotRegularFileError();
    }
    return read(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

/** The bytes of [from, to), fewer when the file ends first. */
export function readRange(descriptor: number, range: ByteRange): Uint8Array {
  const wanted = Math.max(0, range.to - range.from);
  const bytes = new Uint8Array(wanted);
  let filled = 0;
  while (filled < wanted) {
    const read = readSync(descriptor, bytes, filled, wanted - filled, range.from + filled);
    if (read === 0) {
      break;
    }
    filled += read;
  }
  if (filled === wanted) {
    return bytes;
  }
  return bytes.subarray(0, filled);
}

export function joinBytes(pieces: readonly Uint8Array[]): Uint8Array {
  if (pieces.length === 1 && pieces[0] !== undefined) {
    return pieces[0];
  }
  let total = 0;
  for (const piece of pieces) {
    total += piece.length;
  }
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const piece of pieces) {
    joined.set(piece, offset);
    offset += piece.length;
  }
  return joined;
}

export function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) {
    return false;
  }
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) {
      return false;
    }
  }
  return true;
}

/** The byte a text line ends with. */
export const NEWLINE_BYTE = 10;
