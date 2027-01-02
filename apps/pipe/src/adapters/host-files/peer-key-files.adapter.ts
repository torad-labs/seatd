import { unlinkSync } from "node:fs";

import { hasErrorCode, messageOf } from "@seatd/protocol/thrown-error";

const UNLINK_ABSENT_CODES: ReadonlySet<string> = new Set(["ENOENT", "ENOTDIR"]);

function unlinkPeerFile(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
      throw error;
    }
  }
}

/** Removes the file at `path` when there is one; one gone already, or that cannot be removed, is left as it is. */
function removeFileIfThereSync(path: string | undefined): void {
  if (path === undefined) {
    return;
  }
  try {
    unlinkPeerFile(path);
  } catch (error: unknown) {
    if (hasErrorCode(error, UNLINK_ABSENT_CODES)) {
      return;
    }
    process.stderr.write(`seatd-pipe: failed to remove ${path}: ${messageOf(error)}\n`);
  }
}

export { removeFileIfThereSync, unlinkPeerFile };
