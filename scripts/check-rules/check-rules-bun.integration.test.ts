import { expect, setDefaultTimeout, test } from "bun:test";
import { TEST_TIMEOUT_MS } from "../test-timeout.ts";
import {
  astGrepFindings,
  expectedLinesOf,
  linesReportedBy,
  type SourceLine,
  sourceOf,
} from "./_check-rules-tree.ts";

/*
 * The build and the check run only on the pinned Bun (scripts/bun-pin.ts), and that holds only when every bun they
 * start is the one they were let run on. A command that names "bun" takes whichever PATH finds first, so the rule
 * refuses it wherever a script, an app or a test helper writes one, and lets a test file, whose children run with the
 * running Bun first on PATH, and a list of programs to link, keep the name.
 */

setDefaultTimeout(TEST_TIMEOUT_MS);

const RULE = "bun-is-the-running-bun";

const CASES: readonly SourceLine[] = [
  { code: "declare const linkedPrograms: (folder: string, names: readonly string[]) => Promise<string>;" },
  { code: "declare const RUNNING_BUN: string;" },
  { code: 'const built = ["bun", "build", "--compile", "main.ts"];', reports: 1 },
  { code: "const native = ['bun', 'scripts/build-native.ts'];", reports: 1 },
  { code: 'const source = ["/usr/bin/env", "bun", "main.ts"];', reports: 1 },
  { code: 'Bun.spawn(["bun", "x", "biome"]);', reports: 1 },
  { code: 'const ran = [process.execPath, "build", "main.ts"];' },
  { code: 'const tool = [RUNNING_BUN, "--bun", "x", "tsc"];' },
  { code: 'const named = ["seatd", "bun"];' },
  { code: 'const linked = linkedPrograms("/tmp/with-bun", ["bun", "mkdir"]);' },
  { code: 'const word = "bun";' },
  { code: "export { built, native, source, ran, tool, named, linked, word };" },
];

test("a script, an app or a test helper never starts bun by name", async () => {
  const files = [
    "scripts/build-step.ts",
    "apps/web/e2e/_world-build.adapter.ts",
    "packages/host/src/run.adapter.ts",
  ];
  const findings = await astGrepFindings(Object.fromEntries(files.map((file) => [file, sourceOf(CASES)])));

  for (const file of files) {
    expect(linesReportedBy(findings, { ruleId: RULE, file })).toEqual(expectedLinesOf(CASES));
  }
});

test("a test file, whose children run with the running Bun first on PATH, may name it", async () => {
  const file = "scripts/build-step.integration.test.ts";
  const findings = await astGrepFindings({ [file]: sourceOf(CASES) });

  expect(linesReportedBy(findings, { ruleId: RULE, file })).toEqual([]);
});
