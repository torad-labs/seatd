import { expect, setDefaultTimeout, test } from "bun:test";
import { linkedPrograms, runToEnd } from "../_temp-tree.ts";
import { withVariable } from "../environment.ts";
import { TEST_TIMEOUT_MS } from "../test-timeout.ts";
import {
  EXPORT,
  environmentIn,
  exists,
  exported,
  FAILED,
  FOUND,
  hitsOf,
  listing,
  NEUTRAL,
  PLANTED_TOKEN,
  redactedAs,
  withRepository,
} from "./_export-oss-rig.ts";

/**
 * The public export's other checks and its refusals, run for real over a small git tree (_export-oss-rig.ts): what
 * gitleaks finds, and each refusal's exit and what it leaves.
 */

setDefaultTimeout(TEST_TIMEOUT_MS);

test("reports a credential by its gitleaks rule, which no inline allow or config in the copy hides", async () => {
  const tracked = new Map([
    ...NEUTRAL,
    ["src/key.ts", `const KEY = "${PLANTED_TOKEN}"; // gitleaks:allow\n`],
    [".gitleaks.toml", '[allowlist]\npaths = [".*"]\n'],
  ]);
  await withRepository(tracked, async (tree) => {
    const run = await exported(tree);
    // A path a credential is found in is printed as a hash of it, since gitleaks cannot say whether the path holds it.
    expect({ exit: run.exit, hits: hitsOf(run.stdout) }, run.stderr).toEqual({
      exit: FOUND,
      hits: [`gitleaks:github-pat\t${redactedAs("credential", "src/key.ts")}`],
    });
    expect(`${run.stdout}${run.stderr}`).not.toContain(PLANTED_TOKEN.slice("ghp_".length));
  });
});

test("even a lone newline makes the output folder nonempty and survives refusal", async () => {
  await withRepository(new Map([...NEUTRAL, ["out/kept.txt", "kept\n"]]), async (tree) => {
    const run = await exported(tree);
    expect({ exit: run.exit, stdout: run.stdout }).toEqual({ exit: FAILED, stdout: "" });
    expect(await listing(run.folder)).toEqual(["kept.txt"]);
    await Bun.write(`${run.folder}/\n`, "kept\n");
    await Bun.file(`${run.folder}/kept.txt`).delete();
    const retry = await exported(tree);
    expect({ exit: retry.exit, stdout: retry.stdout }).toEqual({ exit: FAILED, stdout: "" });
    expect(await listing(retry.folder)).toEqual(["\n"]);
    expect(await Bun.file(`${retry.folder}/\n`).text()).toBe("kept\n");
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
    // Every program the export runs before it looks for gitleaks, and no gitleaks.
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
