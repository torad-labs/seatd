import { expect, setDefaultTimeout, test } from "bun:test";
import { linkedPrograms, runToEnd, setUp, setUpGit } from "../_temp-tree.ts";
import { withVariable } from "../environment.ts";
import { TEST_TIMEOUT_MS } from "../test-timeout.ts";
import {
  CLEAN,
  EXPORT,
  environmentIn,
  exists,
  exported,
  FAILED,
  FOUND,
  hitsOf,
  isWithoutGitleaks,
  listing,
  NEUTRAL,
  PLANTED_TOKEN,
  redactedAs,
  withRepository,
} from "./_export-oss-rig.ts";

/**
 * The public export's other checks and its refusals, run for real over a small git tree (_export-oss-rig.ts): what
 * gitleaks finds, a link that leaves the copy, another markers file, and each refusal's exit and what it leaves.
 */

setDefaultTimeout(TEST_TIMEOUT_MS);

test("reports a credential by its gitleaks rule, which no inline allow or config in the copy hides", async () => {
  const tracked = new Map([
    ...NEUTRAL,
    ["src/key.ts", `const KEY = "${PLANTED_TOKEN}"; // gitleaks:allow\n`],
    [".gitleaks.toml", '[allowlist]\npaths = [".*"]\n'],
  ]);
  // The stand-in finds nothing, so with it the test sees that the stand-in ran in gitleaks' place.
  // A path a credential is found in is printed as a hash of it, since gitleaks cannot say whether the path holds it.
  const found = {
    exit: FOUND,
    hits: [`gitleaks:github-pat\t${redactedAs("credential", "src/key.ts")}`],
    hasStandInRun: false,
  };
  const standIn = { exit: CLEAN, hits: [], hasStandInRun: true };
  const expected = [found, standIn][Number(isWithoutGitleaks)] ?? found;
  await withRepository(tracked, async (tree) => {
    const run = await exported(tree);
    const seen = {
      exit: run.exit,
      hits: hitsOf(run.stdout),
      hasStandInRun: await exists(`${tree}/stand-in-ran`),
    };
    expect(seen, run.stderr).toEqual(expected);
    expect(`${run.stdout}${run.stderr}`).not.toContain(PLANTED_TOKEN.slice("ghp_".length));
  });
});

test("reports a tracked link that points out of the copy", async () => {
  await withRepository(NEUTRAL, async (tree) => {
    await setUp(["ln", "-s", "/etc/hosts", "outside"], { cwd: tree });
    await setUpGit(tree, "add", "outside");
    await setUpGit(tree, "commit", "--quiet", "-m", "a link out");
    const run = await exported(tree);
    expect({ exit: run.exit, hits: hitsOf(run.stdout) }, run.stderr).toEqual({
      exit: FOUND,
      hits: ["symlink\toutside"],
    });
  });
});

test("reads the markers file --markers names, and leaves it out when the tree holds it", async () => {
  const markers = "exclude private-records/\ntool thing\n";
  await withRepository(new Map([...NEUTRAL, [".docs/other-markers.txt", markers]]), async (tree) => {
    const run = await exported(tree, { args: ["--markers", ".docs/other-markers.txt"] });
    expect({ exit: run.exit, hits: hitsOf(run.stdout) }, run.stderr).toEqual({
      exit: FOUND,
      hits: ["tool\tREADME.md"],
    });
    expect(await exists(`${run.folder}/.docs/other-markers.txt`)).toBe(false);
  });
});

test("refuses a folder that is not empty, and keeps what is in it", async () => {
  await withRepository(new Map([...NEUTRAL, ["out/kept.txt", "kept\n"]]), async (tree) => {
    const run = await exported(tree);
    expect({ exit: run.exit, stdout: run.stdout }).toEqual({ exit: FAILED, stdout: "" });
    expect(await listing(run.folder)).toEqual(["kept.txt"]);
  });
});

for (const { why, args, said } of [
  { why: "without its markers file", args: ["--markers", "missing.txt"], said: "no markers file" },
  {
    why: "with a markers line it cannot read",
    args: ["--markers", ".docs/bad-markers.txt"],
    said: "the markers file:2",
  },
  { why: "with no folder named", args: ["--markers"], said: "usage:" },
]) {
  test(`refuses to run ${why}, saying so, and makes no folder`, async () => {
    await withRepository(NEUTRAL, async (tree) => {
      const run = await exported(tree, { args });
      expect({ exit: run.exit, hasSaid: run.stderr.includes(said) }, run.stderr).toEqual({
        exit: FAILED,
        hasSaid: true,
      });
      expect(await exists(run.folder)).toBe(false);
    });
  });
}

test("refuses to run without gitleaks, and makes no folder", async () => {
  await withRepository(NEUTRAL, async (tree) => {
    // Every program the export runs before it looks for gitleaks, and no gitleaks, stand-in or real.
    const programs = await linkedPrograms(`${tree}/.bare`, [
      "bash",
      "bun",
      "dirname",
      "git",
      "realpath",
      "test",
    ]);
    const run = await runToEnd([`${programs}/bash`, EXPORT, `${tree}/out`], {
      cwd: tree,
      env: withVariable(environmentIn(tree), ["PATH", programs]),
    });
    expect({ exit: run.exit, said: run.stderr.trim() }).toEqual({
      exit: FAILED,
      said: "export-oss: gitleaks is not on PATH; the copy is not made or checked without it",
    });
    expect(await exists(`${tree}/out`)).toBe(false);
  });
});
