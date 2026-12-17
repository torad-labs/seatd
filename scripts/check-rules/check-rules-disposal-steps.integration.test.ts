import { expect, setDefaultTimeout, test } from "bun:test";
import { TEST_TIMEOUT_MS } from "../test-timeout.ts";
import { astGrepFindings, expectedLinesOf, type SourceLine, sourceOf } from "./_check-rules-tree.ts";

setDefaultTimeout(TEST_TIMEOUT_MS);

/*
 * disposal-steps-are-named: the daemon root's disposal steps are made through disposal-steps.ts, which names them, so
 * that a disposal that outlasts the force deadline says where it stood. Every way to put an unnamed step on the stack is
 * refused in the composition, and the file that makes the named ones is not.
 */

const RULE = "disposal-steps-are-named";
const HELD = "apps/feature-daemon/src/composition/daemon-wiring.ts";
const MAKER = "apps/feature-daemon/src/composition/disposal-steps.ts";
const ELSEWHERE = "apps/feature-daemon/src/features/seats/seat.service.ts";

const DOUBLE = '"';
const SINGLE = "'";

const CASES: readonly SourceLine[] = [
  { code: "stack.defer(() => undefined);", reports: 1 },
  { code: "const opened = stack.use(resource);", reports: 1 },
  { code: "stack.adopt(resource, () => undefined);", reports: 1 },
  { code: "options.stack.defer(() => undefined);", reports: 1 },
  { code: "deps.stack.use(resource);", reports: 1 },
  // Another name for the stack, a second stack, and the name reached another way.
  { code: "const alias = stack;", reports: 0 },
  { code: "alias.defer(() => undefined);", reports: 1 },
  { code: "disposables.defer(() => undefined);", reports: 1 },
  { code: "other.use(resource);", reports: 1 },
  { code: "stack?.defer(() => undefined);", reports: 1 },
  { code: `stack[${DOUBLE}use${DOUBLE}](resource);`, reports: 1 },
  { code: `stack[${SINGLE}adopt${SINGLE}](resource);`, reports: 1 },
  { code: "const add = stack.defer.bind(stack);", reports: 1 },
  { code: "const take = stack.use;", reports: 1 },
  { code: "const { defer } = stack;", reports: 1 },
  { code: "const { use: take } = stack;", reports: 1 },
  // The named forms, and what a stack does besides take steps.
  { code: 'deferStep(stack, "the server", () => undefined);' },
  { code: 'const opened = adoptStep(stack, "the database", resource);' },
  { code: "await stack.disposeAsync();" },
  { code: "const moved = stack.move();" },
];

async function reported(file: string): Promise<number[]> {
  const findings = await astGrepFindings({ [file]: sourceOf(CASES) });
  return findings.filter((finding) => finding.ruleId === RULE).map((finding) => finding.line);
}

test("a step put on a stack by its own defer, use or adopt is refused in the composition, whatever the stack is called", async () => {
  expect(await reported(HELD)).toEqual(expectedLinesOf(CASES));
});

test("the file that makes the named steps, and code outside the composition, are left alone", async () => {
  expect(await reported(MAKER)).toEqual([]);
  expect(await reported(ELSEWHERE)).toEqual([]);
});
