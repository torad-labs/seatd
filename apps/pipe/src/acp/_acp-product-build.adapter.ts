import { ownChild } from "./_acp-owned-processes.ts";
import { claimBuildFolder } from "./_acp-product-build-folder.adapter.ts";

/*
 * The packaged `seatd-pipe` a product test runs (`drivers/agy/_agy-stand-in-world.adapter.ts`): the binary a release check
 * unpacked and names in SEATD_PIPE_UNDER_TEST, or, without one, a build of the launcher alone by the project's own
 * build script, made once into a folder of this process's own and shared by every file the process runs
 * (`_acp-product-build-folder.adapter.ts` says what removes it).
 */

const REPOSITORY = Bun.fileURLToPath(new URL("../../../../", import.meta.url));
const BUILD_SCRIPT = `${REPOSITORY}scripts/build.ts`;
/** The packaged launcher a release check hands in; without it the suite builds its own. */
const PIPE_UNDER_TEST = "SEATD_PIPE_UNDER_TEST";

let packaged: Promise<string> | undefined;

/** Builds `program` into the folder `root` with the project's own build script, and answers where it is. */
async function builtInto(
  root: string,
  program: "seatd" | "seatd-pipe",
  env: Readonly<Record<string, string | undefined>>,
): Promise<string> {
  const build = Bun.spawn({
    cmd: [process.execPath, BUILD_SCRIPT, "--out", `${root}/out`, program],
    cwd: "/",
    env,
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
    throw new Error(`building ${program} failed (${code}):\n${out}\n${err}`);
  }
  return `${root}/out/${program}`;
}

async function buildPipe(): Promise<string> {
  const given = Bun.env[PIPE_UNDER_TEST];
  if (given !== undefined && given.length > 0) {
    if (!(await Bun.file(given).exists())) {
      throw new Error(`${PIPE_UNDER_TEST} names no file: ${given}`);
    }
    return given;
  }
  const root = await claimBuildFolder();
  return await builtInto(root, "seatd-pipe", {
    ...Bun.env,
    ...Object.fromEntries([
      ["HOME", root],
      ["XDG_CACHE_HOME", `${root}/cache`],
      ["XDG_CONFIG_HOME", `${root}/config`],
    ]),
  });
}

/** Whether a build has failed in this process, and so has been said. */
let isFailureSaid = false;

/**
 * The packaged launcher under test. The build is shared by the files of a worker, so no file's end removes it. A build
 * that is gone all the same is made again. A build that failed is said once, with its cause, to the first test that
 * needed it; the tests after it are told the build failed, without the cause repeated.
 */
async function packagedPipe(): Promise<string> {
  packaged ??= buildPipe();
  const building = packaged;
  try {
    const built = await building;
    if (!(await Bun.file(built).exists()) && packaged === building) {
      packaged = buildPipe();
    }
    return await packaged;
  } catch (error: unknown) {
    if (isFailureSaid) {
      throw new Error("seatd-pipe could not be built for this run; the first test that needed it said why", {
        cause: error,
      });
    }
    isFailureSaid = true;
    throw error;
  }
}

export { builtInto, packagedPipe, REPOSITORY };
