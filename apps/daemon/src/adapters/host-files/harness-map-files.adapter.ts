import { closeSync, constants, fstatSync, openSync, statSync } from "node:fs";
import { codeOf, messageOf } from "@seatd/protocol/thrown-error";
import type { HarnessMapFiles, MapFileLook } from "#features/harnesses/harness-map-files.port.ts";
import type { ProfilesFileRead } from "#features/harnesses/harness-profiles-file.port.ts";
import type { AbsolutePath } from "#kernel/absolute-path.ts";
import { readWithin } from "./bounded-record.ts";

/** No harness map this daemon reads whole is larger (4 MiB): past it the read is refused, never held in memory. */
const MAX_MAP_BYTES = 4_194_304;
const READ_FLAGS: number = constants.O_RDONLY + constants.O_NONBLOCK;
/** Keeps a leading byte-order mark, so the map's text is the file's. */
const DECODER: TextDecoder = new TextDecoder("utf-8", Object.fromEntries([["ignoreBOM", true]]));

/*
 * Splice's harness map on the host, looked at with one `stat` when the daemon composes a pipe seat's plan and read
 * whole only when the stat changed (CONTRIBUTING.md: Bun has no synchronous read, and a plan is composed in
 * one turn). No file there is absent; anything else that stops the look or the read is unreadable, with the reason.
 */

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
    return { kind: "unreadable", reason: messageOf(failure) };
  }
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
    const bytes = readWithin(descriptor, MAX_MAP_BYTES);
    if (bytes === undefined) {
      throw new Error(`is larger than ${MAX_MAP_BYTES} bytes`);
    }
    return DECODER.decode(bytes);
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
    return { kind: "unreadable", reason: messageOf(failure) };
  }
}

/** The host's files, as the model switch source looks at Splice's map. */
export function createHarnessMapFiles(): HarnessMapFiles {
  return { look, read };
}
