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
 * The build runs only on the pinned Bun (scripts/bun-pin.ts), and that holds only when every bun it starts is the one
 * it was let run on. A command that names "bun" takes whichever PATH finds first, so the rule refuses it in the build's
 * own scripts, and lets a test file, whose children run with the running Bun first on PATH, and a list of programs to
 * link, keep the name. Only the build's scripts are held to it (scripts/build.ts, scripts/build-*.ts, bun-pin.ts): the
 * check runner and the tools it runs are not covered yet, and its pin lands in its own change.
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

test("only build scripts must go through the pinned Bun boundary", async () => {
  const sample = sourceOf(CASES);
  const covered = ["scripts/build.ts", "scripts/build-step.ts", "scripts/bun-pin.ts"];
  const excluded = ["scripts/check-step.ts", "scripts/build-step.integration.test.ts"];
  const findings = await astGrepFindings(
    Object.fromEntries([...covered, ...excluded].map((file) => [file, sample])),
  );
  for (const file of covered) {
    expect(linesReportedBy(findings, { ruleId: RULE, file }), file).toEqual(expectedLinesOf(CASES));
  }
  for (const file of excluded) {
    expect(linesReportedBy(findings, { ruleId: RULE, file }), file).toEqual([]);
  }
});
