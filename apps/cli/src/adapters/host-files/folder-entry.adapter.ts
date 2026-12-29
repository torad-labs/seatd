import { lstatSync, readlinkSync } from "node:fs";
import { hasErrorCode } from "@seatd/protocol/thrown-error";

/*
 * What stands at a path in an installed folder, as `seatd upgrade` judges it before and while it replaces a build.
 * Shared by the install folder, the unpacked release and the swap.
 */

const ABSENT_CODES: ReadonlySet<string> = new Set(["ENOENT", "ENOTDIR"]);
/** The owner's execute bit is the mode's seventh bit: its place value is 0o100. */
const OWNER_EXECUTE = 0o100;
const BIT = 2;

/** What stands at a path: nothing, a regular file and whether it may be run, a link and what it names, or else. */
type Entry =
  | { readonly kind: "absent" }
  | { readonly kind: "file"; readonly isExecutable: boolean }
  | { readonly kind: "link"; readonly target: string }
  | { readonly kind: "folder" }
  | { readonly kind: "other" };

function entryAt(path: string): Entry {
  try {
    const stats = lstatSync(path);
    if (stats.isSymbolicLink()) {
      return { kind: "link", target: readlinkSync(path) };
    }
    if (stats.isFile()) {
      // A file its owner may run is a program, as the release packs one (mode 0755).
      return { kind: "file", isExecutable: Math.trunc(stats.mode / OWNER_EXECUTE) % BIT === 1 };
    }
    if (stats.isDirectory()) {
      return { kind: "folder" };
    }
    return { kind: "other" };
  } catch (error: unknown) {
    if (hasErrorCode(error, ABSENT_CODES)) {
      return { kind: "absent" };
    }
    throw error;
  }
}

export type { Entry };
export { entryAt };
