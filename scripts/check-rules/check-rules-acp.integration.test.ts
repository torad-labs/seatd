import { expect, setDefaultTimeout, test } from "bun:test";
import { TEST_TIMEOUT_MS } from "../test-timeout.ts";
import { ruleScope, type SourceLine } from "./_check-rules-tree.ts";

setDefaultTimeout(TEST_TIMEOUT_MS);

/*
 * The rule that keeps whether an `agy` turn is in progress in one place
 * (ast-grep/rules/turn-in-progress-from-one-place.yml), held to cases: lines it must report and lines it must not, in
 * a file it covers, and none in the files it leaves out.
 */

const RULE = "turn-in-progress-from-one-place";

const CASES: readonly SourceLine[] = [
  { code: "go(isTurnInProgress(s));" },
  { code: "if (s.isTurnRunning) go();" },
  { code: "go(ok || isPromptHeld(s));" },
  { code: "go(s.isTurnRunning || isPromptHeld(s));", reports: 1 },
  { code: 'go(s.isTurnRunning || s.d?.phase === "given");', reports: 1 },
  { code: "go(s.isTurnRunning || ok || isPromptHeld(s));", reports: 1 },
  { code: "const running = s.isTurnRunning;", reports: 1 },
  { code: "const queued = { isQueued: s.isTurnRunning };" },
  { code: "const { isTurnRunning } = s;", reports: 1 },
  { code: "const { live, isTurnRunning: running } = s.session;", reports: 1 },
  { code: "const { live } = s.session;" },
];

const COVERED = ["apps/pipe/src/acp/sample-cases.service.ts"];
const LEFT = [
  "apps/pipe/src/acp/acp-turn-progress.service.ts",
  "apps/pipe/src/acp/sample-cases.service.test.ts",
  "apps/pipe/src/acp/_sample-cases.ts",
  "apps/pipe/src/codex/sample-cases.service.ts",
  "apps/cli/src/sample-cases.service.ts",
];

test("another || of a turn in progress's parts is reported, only where the rule looks", async () => {
  const { reported, expected } = await ruleScope({
    ruleId: RULE,
    cases: CASES,
    covered: COVERED,
    left: LEFT,
  });
  expect(reported).toEqual(expected);
});
