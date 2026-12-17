import { CHECK_WORKSPACE_MARK } from "../check/check-workspace.policy.ts";
import { describeError, errorCode } from "./acp-error.policy.ts";

/*
 * Which agy workspaces the `--sync-agy` mirror copies conversations from: a folder that still exists, and is not an
 * agent check's own. `seatd-pipe --check` plays its scenarios against the real agent in a folder of its own and marks
 * it (`check/check-workspace.policy.ts`); a conversation held there is the check's, never the person's, so it never
 * joins their project list.
 */

const EXPECTED_STAT_CODES = new Set(["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP"]);

async function isExistingDirectory(cwd: string, warn: (message: string) => void): Promise<boolean> {
  try {
    return (await Bun.file(cwd).stat()).isDirectory();
  } catch (error: unknown) {
    const code = errorCode(error);
    if (code === undefined || !EXPECTED_STAT_CODES.has(code)) {
      warn(`could not stat workspace ${cwd}: ${describeError(error)}`);
    }
    return false;
  }
}

/** Whether the mirror copies the conversations held in `cwd`: an existing folder no agent check marked as its own. */
async function isMirroredWorkspace(cwd: string, warn: (message: string) => void): Promise<boolean> {
  if (!(await isExistingDirectory(cwd, warn))) {
    return false;
  }
  return !(await Bun.file(`${cwd}/${CHECK_WORKSPACE_MARK}`).exists());
}

export { isMirroredWorkspace };
