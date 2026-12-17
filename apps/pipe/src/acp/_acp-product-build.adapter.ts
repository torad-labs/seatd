import { ownChild, ownFolderForProcess } from "./_acp-owned-processes.ts";

/*
 * The packaged `seatd-pipe` a product test runs (`_acp-product-world.adapter.ts`): the binary a release check
 * unpacked and names in SEATD_PIPE_UNDER_TEST, or, without one, a build of the launcher alone by the project's own
 * build script, made once and shared by the tests of a file.
 */

const REPOSITORY = Bun.fileURLToPath(new URL("../../../../", import.meta.url));
const BUILD_SCRIPT = `${REPOSITORY}scripts/build.ts`;
/** The packaged launcher a release check hands in; without it the suite builds its own. */
const PIPE_UNDER_TEST = "SEATD_PIPE_UNDER_TEST";

let packaged: Promise<string> | undefined;

async function buildPipe(): Promise<string> {
  const given = Bun.env[PIPE_UNDER_TEST];
  if (given !== undefined && given.length > 0) {
    if (!(await Bun.file(given).exists())) {
      throw new Error(`${PIPE_UNDER_TEST} names no file: ${given}`);
    }
    return given;
  }
  const root = `/tmp/seatd-acp-product-build-${crypto.randomUUID()}`;
  ownFolderForProcess(root);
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
 * The packaged launcher under test. The build is shared by the files of a worker, so it is owned for the process:
 * no file's end removes it, only the end of the process does (`ownFolderForProcess`). A build that is gone all the
 * same (removed by hand) is made again.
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
