import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { describeBuild, readBuildIdentity } from "../packages/protocol/src/build-identity.ts";
import { LIBRARY_FILE_NAME } from "../packages/screen-engine/src/rio-screen-library.ts";
import { APPLETS } from "./_build-files.ts";
import { runToEnd } from "./_temp-tree.ts";

/*
 * A real compiled seatd, built by `scripts/build.ts` and moved into a folder of its own as `seatd upgrade` stages a
 * release before trying it there: it must say that it loads the screen library beside it in that folder, and the
 * schema its daemon opens, which is what the upgrade's trial reads; and without the library beside it, that it does
 * not. The trial's own tests run stand-in builds; this one is the real program they stand for.
 */

const TEST_TIMEOUT_MS = 60_000;
const BUILD_TIMEOUT_MS = 120_000;

setDefaultTimeout(TEST_TIMEOUT_MS);

const CHECKOUT = Bun.fileURLToPath(new URL("..", import.meta.url));
const root = `/tmp/seatd-staged-build-${crypto.randomUUID()}`;
const out = `${root}/out`;

/** A build's own id, drawn once per build. */
const BUILD_ID = /^[0-9a-f]{12}$/u;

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
  const built = await runToEnd(["bun", "scripts/build.ts", "--out", out, "seatd"], { cwd: CHECKOUT });
  if (built.exit !== 0) {
    throw new Error(`the build failed with ${built.exit}: ${built.stdout}${built.stderr}`);
  }
}, BUILD_TIMEOUT_MS);

afterAll(async () => {
  await Bun.spawn(["rm", "-rf", root]).exited;
});

describe("the compiled seatd in a staged folder", () => {
  test("says it loads the library beside it there, and the schema it opens", async () => {
    const seatd = await staged(`${root}/staging/next`, { hasLibrary: true });

    const version = await runToEnd([seatd, "--json", "version", "--root", `${root}/staging`], {
      cwd: root,
      env: {},
    });

    expect(version.exit).toBe(0);
    const { result } = JSON.parse(version.stdout);
    expect(result.schema).toBeInteger();
    expect(result.screenLibrary.loads).toBe(true);
    expect(result.screenLibrary.path).toEndWith(`staging/next/${LIBRARY_FILE_NAME}`);
  });

  test("with no library beside it, says it does not load, which the trial refuses", async () => {
    const seatd = await staged(`${root}/staging-bare/next`, { hasLibrary: false });

    const version = await runToEnd([seatd, "--json", "version", "--root", `${root}/staging-bare`], {
      cwd: root,
      env: {},
    });

    expect(version.exit).toBe(0);
    expect(JSON.parse(version.stdout).result.screenLibrary.loads).toBe(false);
  });
});

describe("every program of one build names that build", () => {
  test("its --version prints the version, then the one build seatd version --json names, dirty mark and Bun included", async () => {
    const folder = `${root}/linked`;
    const seatd = await staged(folder, { hasLibrary: true });
    for (const name of APPLETS) {
      await Bun.spawn(["ln", "-s", "seatd", `${folder}/${name}`]).exited;
    }

    const version = await runToEnd([seatd, "--json", "version", "--root", `${root}/linked-root`], {
      cwd: root,
      env: {},
    });
    const own = readBuildIdentity(JSON.parse(version.stdout).result.build);
    if (own?.kind !== "built") {
      throw new Error(`the compiled seatd names no build: ${version.stdout}`);
    }
    expect(own.bun).toBe(Bun.version);
    expect(own.id).toMatch(BUILD_ID);
    for (const name of APPLETS) {
      const answered = await runToEnd([`${folder}/${name}`, "--version"], { cwd: root, env: {} });
      expect({ name, ...answered }).toEqual({
        name,
        exit: 0,
        stdout: `${own.version}\n${describeBuild(own)}\n`,
        stderr: "",
      });
    }
  });
});
