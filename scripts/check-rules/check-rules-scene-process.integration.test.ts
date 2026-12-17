import { expect, setDefaultTimeout, test } from "bun:test";
import { TEST_TIMEOUT_MS } from "../test-timeout.ts";
import { astGrepFindings, expectedLinesOf, type SourceLine, sourceOf } from "./_check-rules-tree.ts";

setDefaultTimeout(TEST_TIMEOUT_MS);

/*
 * scene-shell-is-owned, scene-child-is-ended-by-its-owner and scene-file-ends-what-it-owns: what a test scene of
 * apps/pipe/src/acp starts is ended with the test, through the helper that registers it in the statement that starts
 * it. A detached spawn of a scene's own is refused wherever it is written but in the one function of the helper and
 * of each owner that ends its group by other means, whatever the spelling of the spawn's options; so is a kill in a
 * finally, which Bun never runs once the test times out; and a file that registers what it starts ends it with its
 * scope.
 */

const SHELL_RULE = "scene-shell-is-owned";
const KILL_RULE = "scene-child-is-ended-by-its-owner";
const ENDS_RULE = "scene-file-ends-what-it-owns";
const TEST_FILE = "apps/pipe/src/acp/acp-cases.integration.test.ts";
const UNIT_TEST_FILE = "apps/pipe/src/acp/acp-cases.test.ts";
const SCENE_FILE = "apps/pipe/src/acp/_acp-cases-scene.ts";
const OWNER_FILES = [
  "apps/pipe/src/acp/_acp-owned-groups.ts",
  "apps/pipe/src/acp/_acp-fake-agy-jobs.ts",
  "apps/pipe/src/acp/_acp-product-world.adapter.ts",
  "apps/pipe/src/acp/_acp-product-build-folder.adapter.ts",
];
/** The one function of each owner that starts the spawn the owner is for. */
const OWNER_FUNCTIONS = ["startShell", "startJob", "startLauncher", "startRemover"];
const PRODUCT_FILE = "apps/pipe/src/acp/acp-hook-run.adapter.ts";
const OTHER_FOLDER = "apps/pipe/src/pipe/pipe-cases.integration.test.ts";

const SHELLS: readonly SourceLine[] = [
  { code: 'const bare = Bun.spawn(["bash", "-c", "x"], { detached: true, stdin: "ignore" });', reports: 1 },
  { code: 'const named = Bun.spawn({ cmd: ["bash"], detached: true });', reports: 1 },
  { code: 'const free = spawn(["bash"], { detached: true });', reports: 1 },
  { code: 'const chosen = Bun.spawn(["bash"], { detached: isDetached });', reports: 1 },
  { code: 'const quoted = Bun.spawn(["bash"], { "detached": true });', reports: 1 },
  { code: 'const computed = Bun.spawn(["bash"], { ["detached"]: true });', reports: 1 },
  { code: 'const short = Bun.spawn(["bash"], { stdin: "ignore", detached });', reports: 1 },
  { code: 'const spread = Bun.spawn(["bash"], { ...OPTIONS });', reports: 1 },
  { code: 'const spreadNamed = Bun.spawn({ cmd: ["bash"], ...OPTIONS });', reports: 1 },
  { code: 'const variable = Bun.spawn(["bash"], OPTIONS);', reports: 1 },
  { code: 'const call = Bun.spawn(["bash"], optionsOf(root));', reports: 1 },
  { code: "const whole = Bun.spawn(OPTIONS);", reports: 1 },
  { code: "const words = Bun.spawn(argv);", reports: 1 },
  { code: 'const a = Bun.spawnSync(["sh"], { detached: true });', reports: 1 },
  { code: 'const b = Bun.spawnSync({ cmd: ["sh"], detached });', reports: 1 },
  { code: 'const c = Bun.spawnSync(["sh"], OPTIONS);', reports: 1 },
  { code: 'const d = spawnSync(["sh"], { detached: true });', reports: 1 },
  {
    code: 'const nested = Bun.spawn(["bash"], { ...QUIET, detached: how.isUngrouped !== true });',
    reports: 1,
  },
  // Through the helper, which is where the group is registered; a spawn that leads no group; and data that only says so.
  { code: 'const owned = startShell(ends, ["bash", "-c", "x"], { env: Bun.env });' },
  { code: "const agent = openOwnedConnection(launch, { bridge, cwd, env });" },
  { code: 'const same = Bun.spawn(["bash"], { detached: false });' },
  { code: 'const plain = Bun.spawn(["bash"], { stdin: "ignore" });' },
  { code: 'const spread = Bun.spawn(["bash"], { env: { ...Bun.env, A: "b" }, stdin: "ignore" });' },
  { code: 'const named = Bun.spawn({ cmd: [...argv], env: { ...Bun.env }, stdout: "pipe" });' },
  { code: 'const words = Bun.spawn(["bash", "-c", command]);' },
  { code: 'const array = Bun.spawn([...argv], { stdout: "pipe" });' },
  { code: 'const syncPlain = Bun.spawnSync(["rm", "-rf", root], { stdout: "ignore" });' },
  { code: "const row = spawn(scene, CALL);" },
  { code: "const own = spawn(scene, { detached: false });" },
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

test("the one function of the helper and of each owner that ends its group by other means may spawn detached, and nothing else of those files may", async () => {
  for (const name of OWNER_FUNCTIONS) {
    const inside: SourceLine[] = [
      { code: `function ${name}(): void {` },
      ...SHELLS.map((line) => ({ code: line.code })),
      { code: "}" },
    ];
    for (const file of OWNER_FILES) {
      expect(await reported(file, SHELL_RULE, inside)).toEqual([]);
    }
  }
  for (const file of OWNER_FILES) {
    expect(await reported(file, SHELL_RULE, SHELLS)).toEqual(expectedLinesOf(SHELLS));
  }
});

test("a spawn outside the acp tests and their helpers is left alone", async () => {
  for (const file of [PRODUCT_FILE, OTHER_FOLDER]) {
    expect(await reported(file, SHELL_RULE, SHELLS)).toEqual([]);
  }
});

const REGISTERING = [
  'import { ownChild } from "./_acp-owned-processes.ts";',
  'import { type End, own } from "./_acp-owned-processes.ts";',
  'import { inScene } from "./_acp-launch-witness-scene.ts";',
  'import { startShell } from "./_acp-owned-groups.ts";',
  'import { ranOver } from "./_acp-ran-over.ts";',
];
const ENDS_IT = ["afterAll(endOwned);", "afterAll(() => {\n  endOwned();\n});"];
const NOT_REGISTERING = [
  'import { type End, endEach } from "./_acp-owned-processes.ts";',
  'import { heard } from "./_acp-launch-witness-scene.ts";',
];

async function endsRuleReports(file: string, source: string): Promise<number> {
  const findings = await astGrepFindings({ [file]: source });
  return findings.filter((finding) => finding.ruleId === ENDS_RULE).length;
}

test("a test file that registers what it starts and never ends it with the file's scope is refused, once", async () => {
  for (const imported of REGISTERING) {
    expect(await endsRuleReports(TEST_FILE, `${imported}\ntest("x", () => {});\n`)).toBe(1);
    expect(await endsRuleReports(UNIT_TEST_FILE, `${imported}\ntest("x", () => {});\n`)).toBe(1);
  }
});

test("a test file that ends what it registers with the file's scope, or registers nothing, is not", async () => {
  for (const imported of REGISTERING) {
    for (const ends of ENDS_IT) {
      expect(await endsRuleReports(TEST_FILE, `${imported}\n${ends}\ntest("x", () => {});\n`)).toBe(0);
    }
  }
  for (const imported of NOT_REGISTERING) {
    expect(await endsRuleReports(TEST_FILE, `${imported}\ntest("x", () => {});\n`)).toBe(0);
  }
  // The helpers that register are not test files: the file's scope is the test file's.
  expect(await endsRuleReports(SCENE_FILE, `${REGISTERING[0]}\n`)).toBe(0);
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
