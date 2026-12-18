import { afterAll } from "bun:test";
import { forgetBrowserFolder, ownedBrowserFolder, removeFolder } from "./_browser-folders.adapter.ts";

const REPOSITORY = Bun.fileURLToPath(new URL("../../../", import.meta.url));
const BUILD_SCRIPT = `${REPOSITORY}/scripts/build.ts`;
const BUILD_TIMEOUT_MS = 240_000;
/**
 * The programs a browser world runs: the holder, the daemon, the CLI and the gateway. The build makes eight of about
 * 90 MB each, and in the check's machine they sit in its memory or its page cache for the whole test run, so the
 * worlds build the four they run (31-container-check.md).
 */
const WORLD_PROGRAMS = ["seatd-holder", "seatd-daemon", "seatd", "seatd-web"];

/** Runs a command to its end, and fails when it does. */
type RunCommand = (options: {
  readonly command: readonly string[];
  readonly cwd: string;
  readonly timeout: number;
}) => Promise<unknown>;

/**
 * The programs the browser worlds run, built into a folder of this test process's own, which the preload's `afterAll`
 * removes. Under `bun test --parallel` that hook runs after each test file, with or without `--no-isolate`, so the
 * programs are built for each journey file, removed after it, and built again for the next: the worlds of one file
 * share one build. A build compiles each program, about 90 MB, and bun first writes each into its working folder,
 * the tree, then copies it out (31-container-check.md).
 */
const programs: { folder: string | undefined; built: Promise<string> | undefined } = {
  folder: undefined,
  built: undefined,
};

async function buildOnce(run: RunCommand): Promise<string> {
  const folder = await ownedBrowserFolder(() => []);
  programs.folder = folder;
  await run({
    command: [process.execPath, BUILD_SCRIPT, "--out", folder, ...WORLD_PROGRAMS],
    cwd: REPOSITORY,
    timeout: BUILD_TIMEOUT_MS,
  });
  return folder;
}

/** The folder the programs are built in, built by `run` the first time; a failed build fails every world after it. */
function builtPrograms(run: RunCommand): Promise<string> {
  programs.built ??= buildOnce(run);
  return programs.built;
}

/** Removes the programs, built or not, once no world runs them. */
async function removeBuiltPrograms(): Promise<void> {
  let buildFailure: unknown;
  if (programs.built !== undefined) {
    try {
      await programs.built;
    } catch (error: unknown) {
      // The build failure was already reported to the caller that awaited builtPrograms; still clean up.
      buildFailure = error;
    }
  }
  const { folder } = programs;
  if (folder === undefined) {
    return;
  }
  let removalFailure: unknown;
  try {
    await removeFolder(folder);
  } catch (error: unknown) {
    removalFailure = error;
  }
  forgetBrowserFolder(folder);
  programs.folder = undefined;
  programs.built = undefined;
  if (removalFailure === undefined) {
    return;
  }
  if (buildFailure !== undefined) {
    throw new AggregateError([buildFailure, removalFailure], String(removalFailure));
  }
  throw removalFailure;
}

// Bun skips process exit handlers in tests. Under --parallel this runs after each test file, not once per worker.
afterAll(removeBuiltPrograms);

export { builtPrograms };
