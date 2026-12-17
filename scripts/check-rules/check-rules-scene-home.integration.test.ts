import { expect, setDefaultTimeout, test } from "bun:test";
import { TEST_TIMEOUT_MS } from "../test-timeout.ts";
import { astGrepFindings, expectedLinesOf, type SourceLine, sourceOf } from "./_check-rules-tree.ts";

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

async function reported(file: string): Promise<number[]> {
  const findings = await astGrepFindings({ [file]: sourceOf(CASES) });
  return findings.filter((finding) => finding.ruleId === RULE).map((finding) => finding.line);
}

test("a literal home under /home or /Users in a scene or the test root is refused, in any quoting", async () => {
  for (const file of [DAEMON_SCENE, WEB_SCENE, TEST_ROOT]) {
    expect(await reported(file)).toEqual(expectedLinesOf(CASES));
  }
});

test("a rig of the composition and an integration test, which parse paths as text, are left alone", async () => {
  expect(await reported(OTHER_RIG)).toEqual([]);
  expect(await reported(INTEGRATION)).toEqual([]);
});
