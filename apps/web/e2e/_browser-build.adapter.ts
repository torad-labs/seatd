import { ownedProgramsFolder } from "./_browser-folders.adapter.ts";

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
 * The programs the browser worlds run, built once in each test process into a folder of its own and kept until that
 * process ends: under `bun test --parallel --no-isolate`, as the check and CI run it, once in each worker that runs a
 * journey file, and in a run without `--parallel`, or of one file, once. The tree does not change during a run, so a
 * later journey file's build would be the same programs again. A build compiles each program, about 90 MB, and bun
 * first writes each into its working folder, the tree, then copies it out (31-container-check.md).
 *
 * The worlds only read the folder: each runs the programs with a state and home folder of its own, and the sweep of
 * abandoned folders leaves alone a folder whose owner still runs (_browser-folders.adapter.ts). So keeping it across
 * files carries nothing from one file's worlds to the next's.
 */
const programs: { built: Promise<string> | undefined } = { built: undefined };

/**
 * Removes `folder` once this process has ended. No hook of the process's own can: Bun runs no exit handler in a test
 * process, and a preload's `afterAll` runs after every file, since a worker never knows which file is its last. A
 * watcher in a session of its own outlives the process and removes the folder within a second of its end, however it
 * ended, a kill included. It waits on this process's PID and removes only this process's folder, whose name carries
 * the process's PID and start, so no other test process's folder is ever its business; were the PID reused inside the
 * watcher's one-second poll, the folder would merely wait until that unrelated process ended. Should the watcher be
 * killed itself, or its `rm` fail, the folder stays until the next browser world's sweep of ended owners' folders
 * removes it, and that sweep fails by name if it cannot (_browser-folders.adapter.ts).
 */
function removeWhenEnded(folder: string): void {
  const watch = 'while kill -0 "$1" 2>/dev/null; do sleep 1; done; exec /bin/rm -rf -- "$2"';
  Bun.spawn(["/bin/sh", "-c", watch, "sh", String(process.pid), folder], {
    detached: true,
    stdio: ["ignore", "ignore", "ignore"],
  }).unref();
}

async function buildOnce(run: RunCommand): Promise<string> {
  const { folder, isNew } = await ownedProgramsFolder();
  // A rerun under --watch builds into the folder of the run before it, whose watcher still waits on this process.
  if (isNew) {
    removeWhenEnded(folder);
  }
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

export { builtPrograms };
