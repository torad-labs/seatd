import { lstatSync } from "node:fs";
import type { StartMark, StartMarkReading } from "../../pipe/pipe-run.types.ts";
import { createHandoffDirSync, removeHandoffDirSync } from "./pipe-escape-handoff.adapter.ts";

/*
 * Confined `node:fs` for the start mark (`pipe-start-mark.policy.ts`): a file that util-linux's `flock` makes in a
 * fresh owner-only folder, then runs the program in its own place (`--no-fork`), so the pid, the environment and the
 * standard streams are the program's as if it were not there. A shell could make the file too, but some drop the
 * variables whose names are not identifiers. The program inherits `flock`'s descriptor of the empty file. The folder
 * goes when the launcher ends; one killed outright leaves it behind, empty of anything but the mark.
 */

const MARK_FILE = "started";

function isThere(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

function readingOf(dir: string): StartMarkReading {
  try {
    if (isThere(`${dir}/${MARK_FILE}`)) {
      return "left";
    }
    // A folder something else removed took the mark with it, or never let it be made: that proves nothing.
    if (isThere(dir)) {
      return "absent";
    }
  } catch (error: unknown) {
    process.stderr.write(`seatd-pipe: the start mark in ${dir} could not be read: ${String(error)}\n`);
  }
  return "unknown";
}

/** A fresh folder on the first prefix that takes one. No reason it cannot be made keeps the program from running. */
function freshFolderOn(prefixes: readonly string[]): string | undefined {
  for (const prefix of prefixes) {
    try {
      const dir = createHandoffDirSync(prefix);
      if (dir !== undefined) {
        return dir;
      }
    } catch (error: unknown) {
      process.stderr.write(`seatd-pipe: a start mark could not be made: ${String(error)}\n`);
    }
  }
  return undefined;
}

/** A mark of its own in a fresh folder on the first of `dirPrefixes` that takes one, or none where none does. */
function createStartMark(options: {
  readonly flock: string;
  readonly dirPrefixes: readonly string[];
}): StartMark | undefined {
  const dir = freshFolderOn(options.dirPrefixes);
  if (dir === undefined) {
    return undefined;
  }
  return {
    argv: [options.flock, "--no-fork", `${dir}/${MARK_FILE}`],
    read: () => readingOf(dir),
    clear: () => removeHandoffDirSync(dir),
  };
}

export { createStartMark };
