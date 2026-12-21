import { expect, setDefaultTimeout, test } from "bun:test";
import { TEST_TIMEOUT_MS } from "../test-timeout.ts";
import {
  astGrepFindings,
  expectedLinesOf,
  linesReportedBy,
  type SourceLine,
  sourceOf,
} from "./_check-rules-tree.ts";

setDefaultTimeout(TEST_TIMEOUT_MS);

/*
 * The rule that keeps the translator's queue written by its one owner (ast-grep/rules/queue-written-by-its-owner.yml),
 * held to cases: lines it must report and lines it must not, in a file it covers, and none in the files it leaves out.
 */

const RULE = "queue-written-by-its-owner";

const CASES: readonly SourceLine[] = [
  { code: "admitToQueue(s, action);" },
  { code: "go(s.queuedActions.find(isNext));" },
  { code: "go(s.queuedActions.slice(0, 2));" },
  { code: "const head = s.queuedActions[0];" },
  { code: "s.queuedActions.push(action);", reports: 1 },
  { code: "s.queuedActions.splice(0, 1);", reports: 1 },
  { code: "s.queuedActions.unshift(action);", reports: 1 },
  { code: "s.queuedActions.shift();", reports: 1 },
  { code: "s.queuedActions.sort(byOrder);", reports: 1 },
  { code: "s.queuedActions[0] = action;", reports: 1 },
  { code: "s.queuedActions.length = 0;", reports: 1 },
  { code: "queuedActions.splice(0, 2);", reports: 1 },
  { code: "s.queuedActions = [];", reports: 1 },
  { code: "s.queuedActions.length -= 1;", reports: 1 },
  { code: "delete s.queuedActions[0];", reports: 1 },
  { code: "Object.assign(s.queuedActions, { length: 0 });", reports: 1 },
  { code: "Reflect.set(s.queuedActions, 0, action);", reports: 1 },
  { code: "Array.prototype.push.call(s.queuedActions, action);", reports: 1 },
  { code: "Array.prototype.fill.apply(s.queuedActions, [action]);", reports: 1 },
  { code: "go(Object.keys(s.queuedActions));" },
  { code: "go(Array.prototype.slice.call(s.queuedActions));" },
  { code: "go(Array.prototype.includes.call(s.queuedActions, action));" },
  { code: "Object.assign(s.queued, { length: 0 });" },
  { code: "const fresh = { queuedActions: createQueue() };" },
  { code: "s.steer.unshown.push(action);" },
  { code: "s.queued.push(action);" },
];

const COVERED = ["apps/pipe/src/acp/sample-cases.service.ts"];
const LEFT = [
  "apps/pipe/src/acp/acp-scheduler.service.ts",
  "apps/pipe/src/acp/sample-cases.service.test.ts",
  "apps/pipe/src/acp/_sample-cases.ts",
  "apps/pipe/src/codex/sample-cases.service.ts",
];

test("a write to the translator's queue anywhere but its owner is reported, only where the rule looks", async () => {
  const sample = sourceOf(CASES);
  const files = [...COVERED, ...LEFT];
  const findings = await astGrepFindings(Object.fromEntries(files.map((file) => [file, sample])));
  const reported = Object.fromEntries(
    files.map((file) => [file, linesReportedBy(findings, { ruleId: RULE, file })]),
  );
  const expected = Object.fromEntries([
    ...COVERED.map((file) => [file, expectedLinesOf(CASES)]),
    ...LEFT.map((file) => [file, []]),
  ]);
  expect(reported).toEqual(expected);
});
