import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { TEST_TIMEOUT_MS } from "../test-timeout.ts";
import {
  astGrepFindings,
  expectedLinesOf,
  FEATURE,
  filesReportedBy,
  linesReportedBy,
  type SourceLine,
  sourceOf,
} from "./_check-rules-tree.ts";

/**
 * The naming and shape rules `bun run check` holds, run the way it runs them over a tree this test writes
 * under /tmp. Each tree puts files at the paths a rule names, so a rule is judged by what it reports on real
 * files: the name, binding or import the conventions refuse is reported, and the shape they allow is not.
 * The rules on Bun's I/O in a unit test, and on the layers, are in the files beside this one.
 */

setDefaultTimeout(TEST_TIMEOUT_MS);

const PLAIN = "export const shape = 1;\n";
const ROLE_RULES = ["file-role-suffix", "file-role-suffix-test", "file-role-suffix-integration-test"];

/** A name is refused wherever it is bound. Each line says how many times it is reported. */
const BINDINGS: readonly SourceLine[] = [
  { code: "declare const event: { data: number; rest: number[] };", reports: 1 }, // a type's field, reported
  { code: "const { data } = event;", reports: 1 },
  { code: "const { rest: items } = event;", reports: 1 },
  { code: "const [obj, tmp = 2] = event.rest;", reports: 2 },
  { code: "const { val = 1, ...stuff } = { val: 0 };", reports: 2 },
  { code: "for (const thing of event.rest) {}", reports: 1 },
  { code: "try {} catch (temp) {}", reports: 1 },
  { code: "export function collect(...item: number[]): number[] { return item; }", reports: 1 },
  { code: "const { data: chunk } = event;" }, // renamed, passes
  { code: "const sum = chunk;" },
];

const CALLS: readonly SourceLine[] = [
  { code: "export function openPair(first: number, second: number, options: { retries: number }): void {}" },
  { code: "export function openNamed(first: number, second: number, options: OpenOptions = {}): void {}" },
  { code: "export const openArrow = (first: number, options: { retries: number }): void => {};" },
  { code: "export function three(first: number, second: number, third: number): void {}", reports: 1 },
  { code: "export function four(a: number, b: number, c: { x: number }, d: number): void {}", reports: 1 },
  { code: "export const arrow = (a: number, b: string, c: boolean): void => {};", reports: 1 },
  { code: "interface OpenOptions { readonly retries?: number }" },
  { code: "export interface Port { write(a: number, b: number, c: number): void }", reports: 1 },
];

const OUTSIDE = "apps/pipe/src/acp/outside.adapter.ts";
const INSIDE = "apps/pipe/src/adapters/agy-state/inside.adapter.ts";
const dollar = "$";
const STATE_PATHS: readonly SourceLine[] = [
  { code: 'const literal = "~/.gemini/config/mcp_config.json";', reports: 1 },
  { code: `const template = \`${dollar}{home}/.gemini/${dollar}{name}\`;`, reports: 1 },
  { code: 'const component = join(home, ".gemini");', reports: 1 },
  { code: 'const adjacent = "~/.gemini-other/config";' },
  { code: "// The ~/.gemini path is not constructed here." },
];

const BINDINGS_FILE = `${FEATURE}/bindings.ts`;
const CALLS_FILE = `${FEATURE}/calls.ts`;
let findings: Awaited<ReturnType<typeof astGrepFindings>>;

// Run the real rules together, as check does, retaining separate diagnostics for each rule.
beforeAll(async () => {
  const state = sourceOf(STATE_PATHS);
  findings = await astGrepFindings({
    [`${FEATURE}/widget.bogus.ts`]: PLAIN,
    [`${FEATURE}/widget.bogus.test.ts`]: PLAIN,
    [`${FEATURE}/widget.bogus.integration.test.ts`]: PLAIN,
    "apps/feature-daemon/e2e/widget.bogus.e2e.test.ts": PLAIN,
    "packages/protocol/src/frame.helper.ts": PLAIN,
    [`${FEATURE}/widget.service.ts`]: PLAIN,
    [`${FEATURE}/widget.service.test.ts`]: PLAIN,
    [`${FEATURE}/widget.adapter.integration.test.ts`]: PLAIN,
    [`${FEATURE}/result.ts`]: PLAIN,
    [`${FEATURE}/result.test.ts`]: PLAIN,
    [`${FEATURE}/result.integration.test.ts`]: PLAIN,
    "apps/feature-daemon/e2e/send.e2e.test.ts": PLAIN,
    [`${FEATURE}/globals.d.ts`]: PLAIN,
    [BINDINGS_FILE]: sourceOf(BINDINGS),
    [CALLS_FILE]: sourceOf(CALLS),
    [OUTSIDE]: state,
    [INSIDE]: state,
  });
});

describe("role suffixes on file names", () => {
  test("a dotted base that ends in no role is refused, a test included; the role or no dot passes", () => {
    expect(filesReportedBy(findings, ROLE_RULES)).toEqual([
      "apps/feature-daemon/e2e/widget.bogus.e2e.test.ts",
      `${FEATURE}/widget.bogus.integration.test.ts`,
      `${FEATURE}/widget.bogus.test.ts`,
      `${FEATURE}/widget.bogus.ts`,
      "packages/protocol/src/frame.helper.ts",
    ]);
  });
});

describe("banned identifiers", () => {
  test("a banned name is refused wherever it is bound, destructured ones included", () => {
    expect(linesReportedBy(findings, { ruleId: "identifier-banned", file: BINDINGS_FILE })).toEqual(
      expectedLinesOf(BINDINGS),
    );
  });
});

describe("positional parameters", () => {
  test("two positional parameters may be followed by an options object, and by nothing else", () => {
    expect(linesReportedBy(findings, { ruleId: "positional-parameters", file: CALLS_FILE })).toEqual(
      expectedLinesOf(CALLS),
    );
  });
});

test("only the agy-state adapter may construct a Gemini state path in the pipe app", () => {
  const ruleId = "agy-state-confined";

  expect(linesReportedBy(findings, { ruleId, file: OUTSIDE })).toEqual(expectedLinesOf(STATE_PATHS));
  expect(linesReportedBy(findings, { ruleId, file: INSIDE })).toEqual([]);
});
