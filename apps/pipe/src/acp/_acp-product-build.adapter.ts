import { makeSharedFolder, ownChild } from "./_acp-owned-processes.ts";

/*
 * The packaged `seatd-pipe` a product test runs (`_acp-product-world.adapter.ts`): the binary a release check
 * unpacked and names in SEATD_PIPE_UNDER_TEST, or, without one, a build of the launcher alone by the project's own
 * build script, made once and shared by the tests of a file.
 */

const REPOSITORY = Bun.fileURLToPath(new URL("../../../../", import.meta.url));
const BUILD_SCRIPT = `${REPOSITORY}scripts/build.ts`;
/** The packaged launcher a release check hands in; without it the suite builds its own. */
const PIPE_UNDER_TEST = "SEATD_PIPE_UNDER_TEST";
const BASE_36 = 36;

let packaged: Promise<string> | undefined;

/**
 * The folder this process builds into, named by who runs it, which checkout, and which worker of the run. The build
 * is shared by the files of a worker and nothing can remove it when the worker ends (this Bun gives a test no event
 * for that), so the name is the same from run to run and the next run's first build replaces it: the folders there
 * are never more than one per user, checkout and worker slot. Two runs of one checkout at once, on the same slot,
 * would replace each other's build.
 */
function sharedBuildFolder(): string {
  const slot = Bun.env.BUN_TEST_WORKER_ID ?? "0";
  return `/tmp/seatd-acp-product-build-${process.getuid?.() ?? 0}-${Bun.hash(REPOSITORY).toString(BASE_36)}-${slot}`;
}

async function buildPipe(): Promise<string> {
  const given = Bun.env[PIPE_UNDER_TEST];
  if (given !== undefined && given.length > 0) {
    if (!(await Bun.file(given).exists())) {
      throw new Error(`${PIPE_UNDER_TEST} names no file: ${given}`);
    }
    return given;
  }
  const root = sharedBuildFolder();
  // The last run's build of this slot, if it left one: nothing removed it, since nothing can at the end of a process.
  Bun.spawnSync(["rm", "-rf", root]);
  makeSharedFolder(root);
  const build = Bun.spawn({
    cmd: [process.execPath, BUILD_SCRIPT, "--out", `${root}/out`, "seatd-pipe"],
    cwd: "/",
    env: {
      ...Bun.env,
      ...Object.fromEntries([
        ["HOME", root],
        ["XDG_CACHE_HOME", `${root}/cache`],
        ["XDG_CONFIG_HOME", `${root}/config`],
      ]),
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const endBuild = ownChild(build);
  const [out, err, code] = await Promise.all([
    new Response(build.stdout).text(),
    new Response(build.stderr).text(),
    build.exited,
  ]);
  endBuild();
  if (code !== 0) {
    throw new Error(`building seatd-pipe failed (${code}):\n${out}\n${err}`);
  }
  return `${root}/out/seatd-pipe`;
}

/**
 * The packaged launcher under test. The build is shared by the files of a worker, so no file's end removes it and no
 * later file's start does (`sharedBuildFolder` says what does). A build that is gone all the same is made again.
 */
async function packagedPipe(): Promise<string> {
  packaged ??= buildPipe();
  const building = packaged;
  const built = await building;
  if (!(await Bun.file(built).exists()) && packaged === building) {
    packaged = buildPipe();
  }
  return await packaged;
}

export { packagedPipe, REPOSITORY };
