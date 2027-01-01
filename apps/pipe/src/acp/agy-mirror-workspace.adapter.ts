import { messageOf } from "@seatd/protocol/thrown-error";
import { isExpectedFsError } from "./acp-error.policy.ts";

/*
 * Which agy workspaces the `--sync-agy` mirror copies conversations from: a folder that still exists, and that no
 * program marked as its own. A program that runs `agy` for itself, in a folder it made, writes `.seatd-no-mirror`
 * there, and seatd needs to know nothing else about it.
 */

/** The mark any program leaves in a folder of its own that it runs `agy` in: the mirror copies nothing from it. */
const NO_MIRROR_MARK = ".seatd-no-mirror";

async function isExistingDirectory(cwd: string, warn: (message: string) => void): Promise<boolean> {
  try {
    return (await Bun.file(cwd).stat()).isDirectory();
  } catch (error: unknown) {
    if (!isExpectedFsError(error)) {
      warn(`could not stat workspace ${cwd}: ${messageOf(error)}`);
    }
    return false;
  }
}

/** Whether the mirror copies the conversations held in `cwd`: an existing folder no program marked as its own. */
async function isMirroredWorkspace(cwd: string, warn: (message: string) => void): Promise<boolean> {
  return (await isExistingDirectory(cwd, warn)) && !(await Bun.file(`${cwd}/${NO_MIRROR_MARK}`).exists());
}

export { isMirroredWorkspace, NO_MIRROR_MARK };
