import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { isJsonRecord } from "#kernel/json-shape.ts";

/**
 * Distinct bits, so their sum is their union (the rules refuse bitwise operators). Without `O_NONBLOCK` a FIFO in
 * the record's place would hold the open until some writer came; with it the open returns, and the stat refuses it.
 */
const READ_ONLY_NO_FOLLOW_NO_WAIT: number = constants.O_RDONLY + constants.O_NOFOLLOW + constants.O_NONBLOCK;
const DECODER: TextDecoder = new TextDecoder();
/** UTF-8's byte-order mark, which the decoder drops and `readFileSync`'s text kept. */
const BYTE_ORDER_MARK: Uint8Array = new TextEncoder().encode("\uFEFF");

const EXPECTED_RECORD_CODES: ReadonlySet<string> = new Set([
  "ENOENT",
  "ELOOP",
  "ENOTDIR",
  "EISDIR",
  "EACCES",
  "EPERM",
  "ENXIO",
  "ENAMETOOLONG",
]);

function isExpectedRecordError(error: unknown): boolean {
  if (error instanceof SyntaxError) {
    return true;
  }
  if (error instanceof Error && "code" in error && typeof error.code === "string") {
    return EXPECTED_RECORD_CODES.has(error.code);
  }
  return false;
}

function opensWithByteOrderMark(bytes: Uint8Array): boolean {
  return (
    bytes.length >= BYTE_ORDER_MARK.length && BYTE_ORDER_MARK.every((byte, index) => bytes[index] === byte)
  );
}

/**
 * One small JSON record file another program wrote, read through its descriptor: a link in the file's place is
 * refused at the open, so what the stat judged is what the read returns. The file must be a regular file of
 * this user, no larger than `maxBytes`; anything else, and anything that does not parse to an object, is no
 * record. The transcripts adapters keep their own copy of this read, since one adapter group never reaches
 * another (.dependency-cruiser.mjs).
 */
function readBoundedJsonRecord(
  path: string,
  maxBytes: number,
): Readonly<Record<string, unknown>> | undefined {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(path, READ_ONLY_NO_FOLLOW_NO_WAIT);
    const stat = fstatSync(descriptor);
    if (!stat.isFile() || stat.size > maxBytes || stat.uid !== process.getuid?.()) {
      return undefined;
    }
    const bytes = new Uint8Array(maxBytes + 1);
    let length = 0;
    while (length < bytes.length) {
      const read = readSync(descriptor, bytes, length, bytes.length - length, length);
      if (read === 0) {
        break;
      }
      length += read;
    }
    const content = bytes.subarray(0, length);
    // A marked file's text never parsed when it was read whole, so a mark leaves it no record still.
    if (length > maxBytes || opensWithByteOrderMark(content)) {
      return undefined;
    }
    const raw: unknown = JSON.parse(DECODER.decode(content));
    if (isJsonRecord(raw)) {
      return raw;
    }
  } catch (error) {
    if (!isExpectedRecordError(error)) {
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

export { readBoundedJsonRecord };
