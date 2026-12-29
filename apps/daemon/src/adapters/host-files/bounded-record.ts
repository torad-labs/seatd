import { closeSync, constants, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { isJsonRecord } from "#kernel/json-shape.ts";

/**
 * Distinct bits, so their sum is their union (the rules refuse bitwise operators). Without `O_NONBLOCK` a FIFO in
 * the record's place would hold the open until some writer came; with it the open returns, and the stat refuses it.
 */
const READ_ONLY_NO_FOLLOW_NO_WAIT: number = constants.O_RDONLY + constants.O_NOFOLLOW + constants.O_NONBLOCK;
/** Keeps a leading byte-order mark in the text, so a marked record does not parse and is no record. */
const DECODER: TextDecoder = new TextDecoder("utf-8", Object.fromEntries([["ignoreBOM", true]]));

/** Which file-system errors a caller takes as no record; any other error is thrown to it. */
interface BoundedRecordOptions {
  isExpectedFsError(error: unknown): boolean;
}

/** The whole of an open file, or nothing when it is longer than `maxBytes`. */
function readWithin(descriptor: number, maxBytes: number): Uint8Array | undefined {
  const bytes = new Uint8Array(maxBytes + 1);
  let length = 0;
  while (length < bytes.length) {
    const read = readSync(descriptor, bytes, length, bytes.length - length, length);
    if (read === 0) {
      return bytes.subarray(0, length);
    }
    length += read;
  }
  return undefined;
}

/**
 * One small JSON record file another program wrote, read through its descriptor: a link in the file's place is
 * refused at the open, so what the stat judged is what the read returns. The file must be a regular file of
 * this user, no larger than `maxBytes`; anything else, and anything that does not parse to an object, is no
 * record, and so is an error the caller expects. This is the one read of such a record for the host-files and
 * transcripts adapters alike, which .dependency-cruiser.mjs lets both groups import.
 */
function readBoundedJsonRecord(
  path: string,
  maxBytes: number,
  options: BoundedRecordOptions,
): Readonly<Record<string, unknown>> | undefined {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(path, READ_ONLY_NO_FOLLOW_NO_WAIT);
    const stat = fstatSync(descriptor);
    if (!stat.isFile() || stat.size > maxBytes || stat.uid !== process.getuid?.()) {
      return undefined;
    }
    const content = readWithin(descriptor, maxBytes);
    if (content === undefined) {
      return undefined;
    }
    const raw: unknown = JSON.parse(DECODER.decode(content));
    if (isJsonRecord(raw)) {
      return raw;
    }
  } catch (error) {
    if (!(error instanceof SyntaxError || options.isExpectedFsError(error))) {
      throw error;
    }
    /* Missing, linked, unreadable or malformed JSON is no record, never an empty one. */
  } finally {
    if (descriptor !== undefined) {
      closeSync(descriptor);
    }
  }
  return undefined;
}

/** Opens an owner-only regular file and reads it through the descriptor that passed the checks. */
function readPrivate<Value>(path: string, read: (fd: number, size: number) => Value): Value {
  const fd = openSync(path, READ_ONLY_NO_FOLLOW_NO_WAIT);
  try {
    const metadata = fstatSync(fd);
    const modeRange = 0o1000;
    const ownerOnly = 0o600;
    if (
      !metadata.isFile() ||
      metadata.mode % modeRange !== ownerOnly ||
      metadata.uid !== process.getuid?.()
    ) {
      throw new Error("unsafe managed record");
    }
    return read(fd, metadata.size);
  } finally {
    closeSync(fd);
  }
}

/** Reads an owner-only file that is no longer than `limit`. */
function readPrivateText(path: string, limit: number): string {
  return readPrivate(path, (fd, size) => {
    if (size > limit) {
      throw new Error("unsafe managed record");
    }
    return readFileSync(fd, "utf8");
  });
}

/** Reads the last `limit` bytes of an owner-only file, or all of a shorter one. */
function readPrivateTail(path: string, limit: number): string {
  return readPrivate(path, (fd, size) => {
    const bytes = new Uint8Array(Math.min(size, limit));
    const length = readSync(fd, bytes, 0, bytes.length, size - bytes.length);
    return DECODER.decode(bytes.subarray(0, length));
  });
}

export { readBoundedJsonRecord, readPrivateTail, readPrivateText, readWithin };
