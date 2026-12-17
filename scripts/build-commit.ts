import { SEATD_BUILD_DEFINE, SEATD_VARIABLE } from "../packages/protocol/src/seatd-variables.ts";
import { printedLine, programRun } from "./program-run.ts";

const SOURCE_COMMIT = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u;
const RELEASE_SHORT_LENGTH = 7;

/** Build metadata for `seatd version --json`; source archives and hosts without git have no commit. */
export function buildCommitDefines(cwd: string): readonly string[] {
  const release = Bun.env[SEATD_VARIABLE.releaseCommit.current];
  if (release !== undefined) {
    if (!SOURCE_COMMIT.test(release)) {
      throw new Error(`${SEATD_VARIABLE.releaseCommit.current} must be a full Git object ID`);
    }
    return [
      "--define",
      `${SEATD_BUILD_DEFINE.commit}=${JSON.stringify(release.slice(0, RELEASE_SHORT_LENGTH))}`,
    ];
  }
  const git = programRun(["git", "rev-parse", "--short", "HEAD"], { cwd, env: Bun.env });
  const commit = printedLine(git);
  if (!git.hasSucceeded || commit === "") {
    return [];
  }
  return ["--define", `${SEATD_BUILD_DEFINE.commit}=${JSON.stringify(commit)}`];
}
