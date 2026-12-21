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
 * The rule that keeps the Desktop turn's phase moved by its one owner (ast-grep/rules/turn-phase-moved-by-its-owner.yml),
 * held to cases: lines it must report and lines it must not, in a file it covers, and none in the files it leaves out.
 */

const RULE = "turn-phase-moved-by-its-owner";

const CASES: readonly SourceLine[] = [
  { code: 'moveTurn(s, "began");' },
  { code: "go(s.isTurnRunning);" },
  { code: "const isRunning = s.isTurnRunning || s.isFinalizingTurn;" },
  { code: "s.isTurnRunning = true;", reports: 1 },
  { code: "s.isFinalizingTurn = false;", reports: 1 },
  { code: "s.session.isTurnRunning = false;", reports: 1 },
  { code: "s.isTurnRunning ||= true;", reports: 1 },
  { code: "s.codexTurn.isRunning = true;" },
  { code: "Object.assign(s, { isTurnRunning: true });", reports: 1 },
  { code: "Object.assign(s, { isFinalizingTurn });", reports: 1 },
  { code: 'Object.assign(s, { ["isTurnRunning"]: true });', reports: 1 },
  { code: "Object.assign(s, { [`isFinalizingTurn`]: false });", reports: 1 },
  { code: "Object.assign(s, { isFinalizingTurn } as const);", reports: 1 },
  { code: "Object.assign(s, { other: true }, { isTurnRunning: true });", reports: 1 },
  { code: "Object.defineProperties(s, { isTurnRunning: { value: true } });", reports: 1 },
  { code: "Object.defineProperties(s, /* props */ { isTurnRunning: { value: true } });", reports: 1 },
  { code: 'Reflect.set(s, "isTurnRunning", true);', reports: 1 },
  { code: 'Reflect.set(s, /* key */ "isTurnRunning", true);', reports: 1 },
  { code: "Reflect.set(s, `isTurnRunning`, true);", reports: 1 },
  { code: 'Reflect.defineProperty(s, "isTurnRunning", { value: true });', reports: 1 },
  { code: 'Reflect.deleteProperty(s, "isFinalizingTurn");', reports: 1 },
  { code: 'Object.defineProperty(s, "isFinalizingTurn", { value: true });', reports: 1 },
  { code: "Object.assign(s, { hasTurnDrawnOutput: true });" },
  { code: "Object.assign({ isTurnRunning: false }, { other: true });" },
  { code: "Object.assign(/* target */ { isTurnRunning: false }, { other: true });" },
  { code: "Object.assign(s, { snapshot: { isFinalizingTurn: true } });" },
  { code: "Object.defineProperties({ isTurnRunning: false }, { other: { value: true } });" },
  { code: 'Reflect.set(s, "label", "isTurnRunning");' },
  { code: 'Reflect.set(s, "snapshot", { isFinalizingTurn: true });' },
  { code: "const fresh = { isTurnRunning: false, isFinalizingTurn: false };" },
  { code: "go({ ...s, isTurnRunning: false });" },
];

const COVERED = ["apps/pipe/src/acp/sample-cases.service.ts"];
const LEFT = [
  "apps/pipe/src/acp/acp-turn-phase.service.ts",
  "apps/pipe/src/acp/sample-cases.service.test.ts",
  "apps/pipe/src/acp/_sample-cases.ts",
  "apps/pipe/src/codex/sample-cases.service.ts",
];

test("a write to the turn's phase anywhere but its owner is reported, only where the rule looks", async () => {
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
