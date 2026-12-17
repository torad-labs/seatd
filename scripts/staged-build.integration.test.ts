import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { describeBuild, readBuildIdentity } from "../packages/protocol/src/build-identity.ts";
import { LIBRARY_FILE_NAME } from "../packages/screen-engine/src/rio-screen-library.ts";
import { RUNNING_BUN_ENV } from "./_temp-tree.ts";

/*
 * A real compiled seatd, built by `scripts/build.ts` and moved into a folder of its own as `seatd upgrade` stages a
 * release before trying it there: it must say that it loads the screen library beside it in that folder, and the
 * schema its daemon opens, which is what the upgrade's trial reads; and without the library beside it, that it does
 * not. The trial's own tests run stand-in builds; this one is the real program they stand for.
 */

const TEST_TIMEOUT_MS = 60_000;
const BUILD_TIMEOUT_MS = 120_000;

setDefaultTimeout(TEST_TIMEOUT_MS);

const root = `/tmp/seatd-staged-build-${crypto.randomUUID()}`;
const out = `${root}/out`;
const HOST_ENV: Record<string, string> = Object.fromEntries(
  Object.entries(RUNNING_BUN_ENV).filter((entry): entry is [string, string] => entry[1] !== undefined),
);

/** The programs the multi-call seatd runs by another name, as an install links them. */
const LINKED = [
  "seatd-daemon",
  "seatd-holder",
  "seatd-pipe",
  "seatd-web",
  "seatd-attach",
  "seatd-send",
  "seat",
];
/** A build's own id, drawn once per build. */
const BUILD_ID = /^[0-9a-f]{12}$/u;

async function run(
  command: readonly string[],
  env: Record<string, string>,
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  const child = Bun.spawn([...command], { env, stdout: "pipe", stderr: "pipe" });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

/** The build's seatd and, unless left out, its library copied into `folder`, as an upgrade's private folder holds them. */
async function staged(folder: string, input: { readonly hasLibrary: boolean }): Promise<string> {
  await Bun.write(`${folder}/seatd`, Bun.file(`${out}/seatd`));
  await Bun.spawn(["chmod", "755", `${folder}/seatd`]).exited;
  if (input.hasLibrary) {
    await Bun.write(`${folder}/${LIBRARY_FILE_NAME}`, Bun.file(`${out}/${LIBRARY_FILE_NAME}`));
  }
  return `${folder}/seatd`;
}

beforeAll(async () => {
  const build = Bun.fileURLToPath(new URL("build.ts", import.meta.url));
  const built = await run(["bun", build, "--out", out, "seatd"], HOST_ENV);
  if (built.exitCode !== 0) {
    throw new Error(`the build failed with ${built.exitCode}: ${built.stdout}${built.stderr}`);
  }
}, BUILD_TIMEOUT_MS);

afterAll(async () => {
  await Bun.spawn(["rm", "-rf", root]).exited;
});

describe("the compiled seatd in a staged folder", () => {
  test("says it loads the library beside it there, and the schema it opens", async () => {
    const seatd = await staged(`${root}/staging/next`, { hasLibrary: true });

    const version = await run([seatd, "--json", "version", "--root", `${root}/staging`], {});

    expect(version.exitCode).toBe(0);
    const { result } = JSON.parse(version.stdout);
    expect(result.schema).toBeInteger();
    expect(result.screenLibrary.loads).toBe(true);
    expect(result.screenLibrary.path).toEndWith(`staging/next/${LIBRARY_FILE_NAME}`);
  });

  test("with no library beside it, says it does not load, which the trial refuses", async () => {
    const seatd = await staged(`${root}/staging-bare/next`, { hasLibrary: false });

    const version = await run([seatd, "--json", "version", "--root", `${root}/staging-bare`], {});

    expect(version.exitCode).toBe(0);
    expect(JSON.parse(version.stdout).result.screenLibrary.loads).toBe(false);
  });
});

describe("every program of one build names that build", () => {
  test("its --version prints the version, then the one build seatd version --json names, dirty mark and Bun included", async () => {
    const folder = `${root}/linked`;
    const seatd = await staged(folder, { hasLibrary: true });
    for (const name of LINKED) {
      await Bun.spawn(["ln", "-s", "seatd", `${folder}/${name}`]).exited;
    }

    const version = await run([seatd, "--json", "version", "--root", `${root}/linked-root`], {});
    const own = readBuildIdentity(JSON.parse(version.stdout).result.build);
    if (own?.kind !== "built") {
      throw new Error(`the compiled seatd names no build: ${version.stdout}`);
    }
    expect(own.bun).toBe(Bun.version);
    expect(own.id).toMatch(BUILD_ID);
    for (const name of LINKED) {
      const answered = await run([`${folder}/${name}`, "--version"], {});
      expect({ name, ...answered }).toEqual({
        name,
        exitCode: 0,
        stdout: `${own.version}\n${describeBuild(own)}\n`,
        stderr: "",
      });
    }
  });
});
