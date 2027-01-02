import { readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";

import { codeOf } from "@seatd/protocol/thrown-error";

/*
 * The files `seatd-pipe --check` keeps: a private folder of its own for each run, removed whole when the run ends,
 * the small script that puts the recorder in the agent's place on the translator's PATH, and what a file is (its
 * size, change time and inode), which tells one build or one agent install from another without reading it. Each file
 * it writes is new, and is written whole and synced by the one whole-file write (`@seatd/host/files/private-file`).
 */

/** What `read` gives, or undefined when the system refuses it. */
function readOrNone<Read>(read: () => Read): Read | undefined {
  try {
    return read();
  } catch (error: unknown) {
    if (codeOf(error) === undefined) {
      throw error;
    }
    return undefined;
  }
}

/** A file's whole text, or undefined when it cannot be read; reads files the system makes up as it is read. */
function readTextSync(path: string): string | undefined {
  return readOrNone(() => readFileSync(path, "utf8"));
}

/** Where a link points, as the system says it, or undefined when it cannot be read (another user's process). */
function linkTargetSync(path: string): string | undefined {
  return readOrNone(() => readlinkSync(path));
}

/** A path with every link resolved, or undefined when it cannot be. */
function realPathSync(path: string): string | undefined {
  return readOrNone(() => realpathSync(path));
}

/** The names in a folder, or undefined when it cannot be listed. */
function folderNamesSync(path: string): readonly string[] | undefined {
  return readOrNone(() => readdirSync(path));
}

export { folderNamesSync, linkTargetSync, readTextSync, realPathSync };
