import { CHECK_WORKSPACE_MARK } from "../check/check-workspace.policy.ts";
import { ASIDE_WORKSPACE_MARK } from "./acp-aside.policy.ts";
import { describeError, errorCode } from "./acp-error.policy.ts";

/*
 * Which agy workspaces the `--sync-agy` mirror copies conversations from: a folder that still exists, and is not an
 * agent check's own. `seatd-pipe --check` plays its scenarios against the real agent in a folder of its own and marks
 * it (`check/check-workspace.policy.ts`); a conversation held there is the check's, never the person's, so it never
 * joins their project list. Neither does one a session asked something aside in (`acp-aside.policy.ts`), nor one
 * held in a folder another program marked as its own: a program that runs `agy` for itself, in a folder it made,
 * writes `.seatd-no-mirror` there, and seatd needs to know nothing else about it.
 */

/** The mark any program leaves in a folder of its own that it runs `agy` in: the mirror copies nothing from it. */
const NO_MIRROR_MARK = ".seatd-no-mirror";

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

/** Whether the mirror copies the conversations held in `cwd`: an existing folder no program marked as its own. */
async function isMirroredWorkspace(cwd: string, warn: (message: string) => void): Promise<boolean> {
  if (!(await isExistingDirectory(cwd, warn))) {
    return false;
  }
  const marks = [CHECK_WORKSPACE_MARK, ASIDE_WORKSPACE_MARK, NO_MIRROR_MARK];
  const found = await Promise.all(marks.map((mark) => Bun.file(`${cwd}/${mark}`).exists()));
  return !found.includes(true);
}

export { isMirroredWorkspace, NO_MIRROR_MARK };
