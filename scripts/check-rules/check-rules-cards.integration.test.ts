import { expect, setDefaultTimeout, test } from "bun:test";
import { TEST_TIMEOUT_MS } from "../test-timeout.ts";
import { ruleScope, type SourceLine } from "./_check-rules-tree.ts";

setDefaultTimeout(TEST_TIMEOUT_MS);

/*
 * The rule that closes every card of an `agy` session in one place, which wakes what waits for it
 * (ast-grep/rules/cards-leave-from-one-place.yml), held to cases: lines it must report and lines it must not, in a
 * file it covers, and none in the files it leaves out.
 */

const RULE = "cards-leave-from-one-place";

const CASES: readonly SourceLine[] = [
  { code: "closeCard(s, id);" },
  { code: "go(s.pendingPermissions.get(id));" },
  { code: "s.pendingPermissions.set(id, card);" },
  { code: "s.pendingPermissions.delete(id);", reports: 1 },
  { code: "if (s.pendingPermissions.delete(id)) go();", reports: 1 },
  { code: "s.pendingPermissions.clear();", reports: 1 },
  { code: "s.pendingMcpCalls.delete(id);" },
  { code: "s.queued.clear();" },
];

const COVERED = ["apps/pipe/src/acp/sample-cases.service.ts"];
const LEFT = [
  "apps/pipe/src/acp/acp-card-close.service.ts",
  "apps/pipe/src/acp/sample-cases.service.test.ts",
  "apps/pipe/src/acp/_sample-cases.ts",
  "apps/pipe/src/codex/sample-cases.service.ts",
];

test("a card taken out of the open set anywhere but closeCard is reported, only where the rule looks", async () => {
  const { reported, expected } = await ruleScope({
    ruleId: RULE,
    cases: CASES,
    covered: COVERED,
    left: LEFT,
  });
  expect(reported).toEqual(expected);
});
