import { type DesktopHarnessMapRead, readDesktopHarnessMap } from "@seatd/pipe-plan";
import type { HarnessMapFiles, MapFileLook } from "#features/harnesses/harness-map-files.port.ts";
import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";

/*
 * One Splice harness map as the model switch source holds it (model-switch-source.ts): what it gave at the last read,
 * and the look that read was made at, so a look that finds the same file reads nothing.
 */

const ABSENT: DesktopHarnessMapRead = { kind: "absent" };

/** A map as last read, and the look it was read at. */
interface HeldMap {
  readonly read: DesktopHarnessMapRead;
  readonly key: string;
}

function keyOf(look: MapFileLook): string {
  if (look.kind === "present") {
    return `present ${look.stamp}`;
  }
  return JSON.stringify(look);
}

function readOf(files: HarnessMapFiles, path: AbsolutePath, look: MapFileLook): DesktopHarnessMapRead {
  if (look.kind === "absent") {
    return ABSENT;
  }
  if (look.kind === "unreadable") {
    return { kind: "unusable", reason: `could not be read: ${look.reason}` };
  }
  const read = files.read(path);
  if (read.kind === "absent") {
    return ABSENT;
  }
  if (read.kind === "unreadable") {
    return { kind: "unusable", reason: `could not be read: ${read.reason}` };
  }
  return readDesktopHarnessMap(read.text);
}

const NOT_ABSOLUTE: HeldMap = {
  key: "not absolute",
  read: { kind: "unusable", reason: "is not an absolute path" },
};

/** The map at `path` as a look finds it now, or undefined when the look is the one `before` was read at. */
function lookedAt(files: HarnessMapFiles, path: string, before: HeldMap | undefined): HeldMap | undefined {
  const absolute = parseAbsolutePath(path);
  if (!absolute.ok) {
    return NOT_ABSOLUTE;
  }
  const look = files.look(absolute.value);
  const key = keyOf(look);
  if (before?.key === key) {
    return undefined;
  }
  return { key, read: readOf(files, absolute.value, look) };
}

export type { HeldMap };
export { ABSENT, lookedAt };
