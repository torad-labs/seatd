import { closeSync, constants, fstatSync, openSync, readSync, statSync } from "node:fs";
import type { HarnessMapFiles, MapFileLook } from "#features/harnesses/harness-map-files.port.ts";
import type { ProfilesFileRead } from "#features/harnesses/harness-profiles-file.port.ts";
import type { AbsolutePath } from "#kernel/absolute-path.ts";

/** No harness map this daemon reads whole is larger (4 MiB): past it the read is refused, never held in memory. */
const MAX_MAP_BYTES = 4_194_304;
const READ_FLAGS: number = constants.O_RDONLY + constants.O_NONBLOCK;
const DECODER: TextDecoder = new TextDecoder();
/** UTF-8's byte-order mark, which the decoder drops and `readFileSync`'s text kept. */
const BYTE_ORDER_MARK: Uint8Array = new TextEncoder().encode("\uFEFF");

/*
 * Splice's harness map on the host, looked at with one `stat` when the daemon composes a pipe seat's plan and read
 * whole only when the stat changed (11-bun-native-policy.md: Bun has no synchronous read, and a plan is composed in
 * one turn). No file there is absent; anything else that stops the look or the read is unreadable, with the reason.
 */

function codeOf(failure: unknown): string | undefined {
  if (typeof failure !== "object" || failure === null || !("code" in failure)) {
    return undefined;
  }
  if (typeof failure.code === "string") {
    return failure.code;
  }
  return undefined;
}

function reasonOf(failure: unknown): string {
  if (failure instanceof Error) {
    return failure.message;
  }
  return String(failure);
}

function look(path: AbsolutePath): MapFileLook {
  try {
    const stats = statSync(path);
    if (!stats.isFile()) {
      return { kind: "unreadable", reason: "is not a file" };
    }
    return { kind: "present", stamp: `${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}:${stats.ino}` };
  } catch (failure) {
    if (codeOf(failure) === "ENOENT") {
      return { kind: "absent" };
    }
    return { kind: "unreadable", reason: reasonOf(failure) };
  }
}

/** The bytes' text with a leading byte-order mark kept, so the map's text is the file's, as `readFileSync` gave it. */
function textOf(bytes: Uint8Array): string {
  const text = DECODER.decode(bytes);
  const isMarked =
    bytes.length >= BYTE_ORDER_MARK.length && BYTE_ORDER_MARK.every((byte, index) => bytes[index] === byte);
  if (isMarked) {
    return `\uFEFF${text}`;
  }
  return text;
}

/** The map's whole text through its descriptor, and never more than `MAX_MAP_BYTES` of it. */
function readText(path: AbsolutePath): string {
  const descriptor = openSync(path, READ_FLAGS);
  try {
    const stats = fstatSync(descriptor);
    if (!stats.isFile()) {
      throw new Error("is not a file");
    }
    if (stats.size > MAX_MAP_BYTES) {
      throw new Error(`is larger than ${MAX_MAP_BYTES} bytes`);
    }
    const bytes = new Uint8Array(MAX_MAP_BYTES + 1);
    let length = 0;
    while (length < bytes.length) {
      const taken = readSync(descriptor, bytes, length, bytes.length - length, length);
      if (taken === 0) {
        break;
      }
      length += taken;
    }
    if (length > MAX_MAP_BYTES) {
      throw new Error(`is larger than ${MAX_MAP_BYTES} bytes`);
    }
    return textOf(bytes.subarray(0, length));
  } finally {
    closeSync(descriptor);
  }
}

function read(path: AbsolutePath): ProfilesFileRead {
  try {
    return { kind: "read", text: readText(path) };
  } catch (failure) {
    if (codeOf(failure) === "ENOENT") {
      return { kind: "absent" };
    }
    return { kind: "unreadable", reason: reasonOf(failure) };
  }
}

/** The host's files, as the model switch source looks at Splice's map. */
export function createHarnessMapFiles(): HarnessMapFiles {
  return { look, read };
}
