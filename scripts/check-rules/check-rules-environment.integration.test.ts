import { expect, setDefaultTimeout, test } from "bun:test";
import { TEST_TIMEOUT_MS } from "../test-timeout.ts";
import {
  astGrepFindings,
  expectedLinesOf,
  FEATURE,
  linesReportedBy,
  type SourceLine,
  sourceOf,
} from "./_check-rules-tree.ts";

setDefaultTimeout(TEST_TIMEOUT_MS);

/*
 * seatd-variable-named-once: a SEATD_ or TORAD_ variable, or a loader pattern of the seats' denylist, is named in the
 * environment contract's table alone, so no process keeps a copy of the contract that can drift from the daemon's.
 */

const RULE = "seatd-variable-named-once";

/** A template's substitution of `name` in a case's code, spelled so no string of this file holds a placeholder. */
function substitution(name: string): string {
  return ["$", "{", name, "}"].join("");
}

const CASES: readonly SourceLine[] = [
  { code: "declare const env: Record<string, string | undefined>;" },
  { code: 'const seat = env["SEATD_SEAT"];', reports: 1 },
  { code: "const legacy = env.TORAD_SEAT;", reports: 1 },
  { code: "const prefixes = ['SEATD_', 'TORAD_FLEET_'];", reports: 2 },
  { code: 'const loaders = ["LD_*", "DYLD_", "BASH_FUNC_*"];', reports: 3 },
  { code: "declare const kind: string;" },
  { code: "const built = 'SEATD_GROUP_' + kind;", reports: 1 },
  { code: "const record = { TORAD_ATTACH_TOKEN: 'x' };", reports: 1 },
  { code: "const { SEATD_ROOT } = env;", reports: 1 },
  // A name inside a longer string or a template's text: an assignment, a shell line, a grep pattern, prose.
  { code: 'const assigned = "SEATD_SEAT=1";', reports: 1 },
  { code: "declare const shell: string;" },
  { code: `const exported = \`export SEATD_SEAT=${substitution("shell")}\`;`, reports: 1 },
  { code: "declare const pattern: string;" },
  {
    code: `const reclaim = \`ps eww -o pid=,command= | grep -E '(SEATD_SCOPE|PTY_SCOPE_ID)=(${substitution("pattern")})( |$)'\`;`,
    reports: 1,
  },
  { code: 'const said = "SEATD_EXEC_POLICY must be any or profiles";', reports: 1 },
  { code: "const usage = `the old name TORAD_FLEET_ROOT still works`;", reports: 1 },
  // A name built from the table, and names outside seatd's, are not copies of it.
  { code: "declare const SEATD_VARIABLE: { root: { current: string } };" },
  { code: "const root = env[SEATD_VARIABLE.root.current];" },
  {
    code: `const line = \`export ${substitution("SEATD_VARIABLE.root.current")}=${substitution("shell")}\`;`,
  },
  { code: 'const other = env["OLD_PRELOAD"] ?? env.HOME ?? env["NOT_SEATD_SEAT"];' },
];

test("a seatd variable or a loader pattern named outside the contract's table is refused", async () => {
  const file = `${FEATURE}/variable-cases.ts`;
  const findings = await astGrepFindings({ [file]: sourceOf(CASES) });

  expect(linesReportedBy(findings, { ruleId: RULE, file })).toEqual(expectedLinesOf(CASES));
});

test("the table itself, the host's placement variables and tests name variables freely", async () => {
  const code = 'export const names = ["SEATD_ROOT", "TORAD_FLEET_ROOT", "LD_*"];\n';
  const files = [
    "packages/protocol/src/seatd-variables.ts",
    "packages/host/src/scope-variables.ts",
    `${FEATURE}/widget.policy.test.ts`,
    `${FEATURE}/_widget-fixtures.ts`,
  ];
  const findings = await astGrepFindings(Object.fromEntries(files.map((file) => [file, code])));

  for (const file of files) {
    expect(linesReportedBy(findings, { ruleId: RULE, file })).toEqual([]);
  }
  const elsewhere = "packages/protocol/src/root-folder.ts";
  const outside = await astGrepFindings({ [elsewhere]: code, "scripts/build-step.ts": code });
  expect(linesReportedBy(outside, { ruleId: RULE, file: elsewhere })).toEqual([1, 1, 1]);
  expect(linesReportedBy(outside, { ruleId: RULE, file: "scripts/build-step.ts" })).toEqual([1, 1, 1]);
});
