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
 * scene-home-is-its-own: a test scene's home is a path of the scene's own, never a literal under /home or /Users.
 * The rule reads string and template literals in the e2e scenes and the test root, and only those: a path built by
 * joining parts or read from the machine is not a literal, and the rule does not see it.
 */

const RULE = "scene-home-is-its-own";
const DAEMON_SCENE = "apps/feature-daemon/e2e/_home-cases.ts";
const WEB_SCENE = "apps/web/e2e/_home-cases.ts";
const TEST_ROOT = "apps/feature-daemon/src/composition/test-root-cases.ts";
const OTHER_RIG = "apps/feature-daemon/src/composition/_other-rig.ts";
const INTEGRATION = "apps/feature-daemon/src/adapters/home-cases.integration.test.ts";

const CASES: readonly SourceLine[] = [
  { code: 'const double = "/home/tester";', reports: 1 },
  { code: "const single = '/Users/runner/work';", reports: 1 },
  { code: "const template = `/home/tester/.claude`;", reports: 1 },
  { code: 'const nested = { HOME: "/Users/tester" };', reports: 1 },
  // A home of the scene's own, and text that only mentions a folder of that name.
  { code: 'const scene = "/tmp/seatd-e2e/home";' },
  { code: 'const homeless = "/homework/tester";' },
  { code: 'const relative = "home/tester";' },
  // What the rule does not see: it reads literals, so a path made from parts or asked of the machine is outside it.
  { code: 'const joined = ["/home", "tester"].join("/");' },
  { code: 'const concatenated = "/" + "home" + "/tester";' },
  { code: 'const own = homedir() + "/.claude";' },
];

test("home literals are refused in shared scenes, not the callers of those scenes", async () => {
  const sample = sourceOf(CASES);
  const covered = [DAEMON_SCENE, WEB_SCENE, TEST_ROOT];
  const excluded = [OTHER_RIG, INTEGRATION];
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
