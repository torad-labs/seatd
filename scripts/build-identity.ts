// The build identity scripts/build.ts writes into every program it compiles, as the SEATD_BUILD define that
// packages/protocol/src/build-identity.ts reads: the release version, the commit and whether the tree had changes beyond
// it, and an id this run of the build alone has, so every program and archive of one build shares it and no other
// build's does. A commit alone does not name a build: two builds of one commit with different changes are two programs.
import { SEATD_BUILD_DEFINE, SEATD_VARIABLE } from "../packages/protocol/src/seatd-variables.ts";
import { printedLine, programRun } from "./program-run.ts";

const SOURCE_COMMIT = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u;
const BUILD_ID_LENGTH = 12;

/** This build's id, drawn once for the whole run. */
const BUILD_ID = crypto.randomUUID().replaceAll("-", "").slice(0, BUILD_ID_LENGTH);

/**
 * The full commit compiled: the release's, named by SEATD_RELEASE_COMMIT, else the tree's HEAD, or null with no git.
 * Whole, so a release and a local build of one commit spell it alike; it is shortened only where it is shown.
 */
function commitOf(cwd: string): string | null {
  const release = Bun.env[SEATD_VARIABLE.releaseCommit.current];
  if (release !== undefined) {
    if (!SOURCE_COMMIT.test(release)) {
      throw new Error(`${SEATD_VARIABLE.releaseCommit.current} must be a full Git object ID`);
    }
    return release;
  }
  const git = programRun(["git", "rev-parse", "HEAD"], { cwd, env: Bun.env });
  const commit = printedLine(git);
  if (!git.hasSucceeded || commit === "") {
    return null;
  }
  return commit;
}

/** Whether the tree holds changes its commit does not, untracked files included, or null where git cannot say. */
function dirtyOf(cwd: string): boolean | null {
  const status = programRun(["git", "status", "--porcelain"], { cwd, env: Bun.env });
  if (!status.hasSucceeded) {
    return null;
  }
  return printedLine(status) !== "";
}

/** The define that writes this build's identity, as release `version`, into a program compiled from the tree at `cwd`. */
export function buildIdentityDefines(cwd: string, version: string): readonly string[] {
  const commit = commitOf(cwd);
  let dirty: boolean | null = null;
  if (commit !== null) {
    dirty = dirtyOf(cwd);
  }
  const written = JSON.stringify({ version, commit, dirty, id: BUILD_ID });
  return ["--define", `${SEATD_BUILD_DEFINE.identity}=${JSON.stringify(written)}`];
}
