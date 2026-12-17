import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import pipeManifest from "../apps/pipe/package.json" with { type: "json" };
import { runToEnd, setUp } from "./_temp-tree.ts";

/**
 * The pipe program built alone, as a release that ships it without the daemon builds it: the real `scripts/build.ts`
 * compiles `seatd-pipe` and nothing else into a folder under /tmp, and the program is then run from a folder that
 * holds only it. It starts and answers with no library, source tree or other program beside it
 * (37-splice-bundled-seatd.md 4.3), its version on the first line as scripts read it and its build on the second.
 */

const TEST_TIMEOUT_MS = 60_000;
/** The build in words: the version, the commit (marked when the tree had changes), the Bun, and the build's id. */
const BUILD_LINE = new RegExp(
  `^${pipeManifest.version.replaceAll(".", "\\.")} \\((no commit|[0-9a-f]{7,40}( with uncommitted changes)?), Bun ${Bun.version.replaceAll(".", "\\.")}, build [0-9a-f]{12}\\)$`,
  "u",
);
const BUILD_TIMEOUT_MS = 120_000;

setDefaultTimeout(TEST_TIMEOUT_MS);

const BUILD_SCRIPT = Bun.fileURLToPath(new URL("build.ts", import.meta.url));
const root = `/tmp/seatd-build-pipe-${crypto.randomUUID()}`;
const out = `${root}/out`;
const alone = `${root}/alone`;

beforeAll(async () => {
  await setUp(["bun", BUILD_SCRIPT, "--out", out, "seatd-pipe"], { cwd: "/" });
  await setUp(["mkdir", "-p", alone], { cwd: "/" });
  await setUp(["cp", `${out}/seatd-pipe`, `${alone}/seatd-pipe`], { cwd: "/" });
}, BUILD_TIMEOUT_MS);

afterAll(async () => {
  await Bun.spawn(["rm", "-rf", root]).exited;
});

test("the compiled seatd-pipe, copied alone into an empty folder, answers its version with no environment", async () => {
  const version = await runToEnd([`${alone}/seatd-pipe`, "--version"], { cwd: alone, env: {} });

  expect([...new Bun.Glob("*").scanSync({ cwd: alone, dot: true, onlyFiles: false })]).toEqual([
    "seatd-pipe",
  ]);
  expect(version).toMatchObject({ stderr: "", exit: 0 });
  const [first, second, ...rest] = version.stdout.split("\n");
  expect(first).toBe(pipeManifest.version);
  expect(second).toMatch(BUILD_LINE);
  expect(rest).toEqual([""]);
});
