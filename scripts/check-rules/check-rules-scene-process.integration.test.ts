import { expect, setDefaultTimeout, test } from "bun:test";
import { TEST_TIMEOUT_MS } from "../test-timeout.ts";
import { astGrepFindings, expectedLinesOf, type SourceLine, sourceOf } from "./_check-rules-tree.ts";

setDefaultTimeout(TEST_TIMEOUT_MS);

/*
 * scene-shell-is-owned and scene-child-is-ended-by-its-owner: what a test scene of apps/pipe/src/acp starts is ended
 * with the test, through the helper that registers it in the statement that starts it. A detached spawn of a scene's
 * own is refused wherever it is written but in the helper and the owners that end their groups by other means, and so
 * is a kill in a finally, which Bun never runs once the test times out.
 */

const SHELL_RULE = "scene-shell-is-owned";
const KILL_RULE = "scene-child-is-ended-by-its-owner";
const TEST_FILE = "apps/pipe/src/acp/acp-cases.integration.test.ts";
const UNIT_TEST_FILE = "apps/pipe/src/acp/acp-cases.test.ts";
const SCENE_FILE = "apps/pipe/src/acp/_acp-cases-scene.ts";
const OWNERS = [
  "apps/pipe/src/acp/_acp-owned-groups.ts",
  "apps/pipe/src/acp/_acp-fake-agy-jobs.ts",
  "apps/pipe/src/acp/_acp-product-world.adapter.ts",
  "apps/pipe/src/acp/_acp-product-build-folder.adapter.ts",
];
const PRODUCT_FILE = "apps/pipe/src/acp/acp-hook-run.adapter.ts";
const OTHER_FOLDER = "apps/pipe/src/pipe/pipe-cases.integration.test.ts";

const SHELLS: readonly SourceLine[] = [
  { code: 'const bare = Bun.spawn(["bash", "-c", "x"], { detached: true, stdin: "ignore" });', reports: 1 },
  { code: 'const named = Bun.spawn({ cmd: ["bash"], detached: true });', reports: 1 },
  { code: 'const free = spawn(["bash"], { detached: true });', reports: 1 },
  { code: 'const chosen = Bun.spawn(["bash"], { detached: isDetached });', reports: 1 },
  {
    code: 'const nested = Bun.spawn(["bash"], { ...QUIET, detached: how.isUngrouped !== true });',
    reports: 1,
  },
  // Through the helper, which is where the group is registered; a spawn that leads no group; and data that only says so.
  { code: 'const owned = startShell(ends, ["bash", "-c", "x"], { env: Bun.env });' },
  { code: "const agent = openOwnedConnection(launch, { bridge, cwd, env });" },
  { code: 'const same = Bun.spawn(["bash"], { detached: false });' },
  { code: 'const plain = Bun.spawn(["bash"], { stdin: "ignore" });' },
  { code: "const row = { detached: true, stop: UNIDENTIFIED };" },
  { code: "const lines = { detached: (command: string): string => command };" },
];

const KILLS: readonly SourceLine[] = [
  { code: 'try { work(); } finally { child.kill("SIGKILL"); }', reports: 1 },
  { code: 'try { work(); } finally { await dead.kill("SIGKILL"); }', reports: 1 },
  // The registration's end, a kill that is the test's own act, and another signal.
  { code: "try { work(); } finally { end(); }" },
  { code: 'child.kill("SIGKILL");' },
  { code: 'try { child.kill("SIGKILL"); } finally { cleanup(); }' },
  { code: 'try { work(); } finally { child.kill("SIGTERM"); }' },
];

async function reported(file: string, rule: string, cases: readonly SourceLine[]): Promise<number[]> {
  const findings = await astGrepFindings({ [file]: sourceOf(cases) });
  return findings.filter((finding) => finding.ruleId === rule).map((finding) => finding.line);
}

test("a scene's own detached spawn, in any shape of its options, is refused in a test and a test helper of the acp scenes", async () => {
  for (const file of [TEST_FILE, UNIT_TEST_FILE, SCENE_FILE]) {
    expect(await reported(file, SHELL_RULE, SHELLS)).toEqual(expectedLinesOf(SHELLS));
  }
});

test("the helper that registers the group and the owners that end theirs by other means may spawn detached", async () => {
  for (const file of [...OWNERS, PRODUCT_FILE, OTHER_FOLDER]) {
    expect(await reported(file, SHELL_RULE, SHELLS)).toEqual([]);
  }
});

test("a kill of a child in a finally is refused in a test and a test helper of the acp scenes, and the registration's end is not", async () => {
  for (const file of [TEST_FILE, UNIT_TEST_FILE, SCENE_FILE]) {
    expect(await reported(file, KILL_RULE, KILLS)).toEqual(expectedLinesOf(KILLS));
  }
});

test("a kill in a finally outside the acp tests and their helpers is left alone", async () => {
  for (const file of [PRODUCT_FILE, OTHER_FOLDER]) {
    expect(await reported(file, KILL_RULE, KILLS)).toEqual([]);
  }
});
