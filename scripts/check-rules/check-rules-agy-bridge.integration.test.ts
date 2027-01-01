import { expect, setDefaultTimeout, test } from "bun:test";
import { TEST_TIMEOUT_MS } from "../test-timeout.ts";
import {
  astGrepFindings,
  dependencyViolations,
  expectedLinesOf,
  linesReportedBy,
  type SourceLine,
  sourceOf,
} from "./_check-rules-tree.ts";

setDefaultTimeout(TEST_TIMEOUT_MS);

/*
 * The rules that keep Claude Desktop's Gemini sessions off ACP and on the one adapter and translator, held to cases. ast-grep's
 * agy-bridge-speaks-no-acp refuses the name of an ACP session method in the bridge, the `agy` adapter
 * and the `desktop` translator, and leaves the ACP adapter and the `acp` translator alone. dependency-cruiser's
 * desktop-agy-never-speaks-acp refuses an import of the ACP adapter from the same code, and lets it take the
 * conversation model both adapters share.
 */

const NAMES = "agy-bridge-speaks-no-acp";
const IMPORTS = "desktop-agy-never-speaks-acp";

const CASES: readonly SourceLine[] = [
  { code: 'send({ method: "session/prompt", params });', reports: 1 },
  { code: 'if (method === "session/update") go();', reports: 1 },
  { code: 'const OPEN = "session/new";', reports: 1 },
  { code: 'const RESUME = "session/resume";', reports: 1 },
  { code: 'const STOP = "session/cancel";', reports: 1 },
  { code: 'const SET = "session/set_config_option";', reports: 1 },
  { code: 'const folder = "session/prompts";' },
  { code: 'const note = "the session/prompt of ACP";' },
  { code: 'send({ name: "say", payload });' },
];

const COVERED = [
  "apps/pipe/src/acp/sample-cases.service.ts",
  "apps/pipe/src/acp/sample-cases.service.test.ts",
  "apps/pipe/src/drivers/agy/sample-cases.service.ts",
  "apps/pipe/src/translators/desktop-translator-cases.service.ts",
  "apps/pipe/src/translators/desktop-operations-cases.policy.ts",
];
const LEFT = [
  "apps/pipe/src/drivers/acp/acp-cases.service.ts",
  "apps/pipe/src/translators/acp-translator-cases.service.ts",
  "apps/pipe/src/stream/sample-cases.service.ts",
  "apps/pipe/src/codex/sample-cases.service.ts",
];

test("an ACP session method is reported in the code that speaks to agy for Claude Desktop, and nowhere else", async () => {
  const sample = sourceOf(CASES);
  const files = [...COVERED, ...LEFT];
  const findings = await astGrepFindings(Object.fromEntries(files.map((file) => [file, sample])));
  const reported = Object.fromEntries(
    files.map((file) => [file, linesReportedBy(findings, { ruleId: NAMES, file })]),
  );
  const expected = Object.fromEntries([
    ...COVERED.map((file) => [file, expectedLinesOf(CASES)]),
    ...LEFT.map((file) => [file, []]),
  ]);
  expect(reported).toEqual(expected);
});

test("the code that speaks to agy for Claude Desktop cannot import the ACP adapter, only the model beside it", async () => {
  const adapter = "apps/pipe/src/drivers/acp/acp-adapter.service.ts";
  const model = "apps/pipe/src/drivers/acp/rpc-turns.service.ts";
  const importing = (from: string, to: string): string =>
    `import { made } from "${"../".repeat(from.split("/").length - 1)}${to}";\nexport const used = made;\n`;
  const refused = [
    "apps/pipe/src/acp/acp-process.adapter.ts",
    "apps/pipe/src/drivers/agy/agy-owner.adapter.ts",
    "apps/pipe/src/translators/desktop-operations.policy.ts",
    "apps/pipe/src/translators/desktop-translator.service.ts",
  ];
  const allowed = [
    "apps/pipe/src/stream/pipe-live-driver.service.ts",
    "apps/pipe/src/drivers/pipe-profile.adapter.ts",
  ];
  const sharesModel = "apps/pipe/src/drivers/agy/agy-interactive.adapter.ts";
  const violations = await dependencyViolations(
    {
      [adapter]: "export const made = 1;\n",
      [model]: "export const made = 1;\n",
      ...Object.fromEntries([...refused, ...allowed].map((file) => [file, importing(file, adapter)])),
      [sharesModel]: importing(sharesModel, model),
    },
    "apps",
  );

  expect(violations.filter(([, rule]) => rule === IMPORTS)).toEqual(refused.map((file) => [file, IMPORTS]));
});
