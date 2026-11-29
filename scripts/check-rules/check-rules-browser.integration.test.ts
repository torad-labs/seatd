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

const HELPER = "apps/web/e2e/_terminal-journey.adapter.ts";
const CALLBACKS: readonly SourceLine[] = [
  { code: "await page.evaluate(() => document.title);" },
  { code: "await page.evaluate(async () => navigator.clipboard.readText());" },
  { code: "await page.locator('textarea').evaluate((element) => element === document.activeElement);" },
  { code: "await page.evaluate(function () { return document.title; });" },
  { code: "await page.evaluate(source);", reports: 1 },
  { code: "await page.evaluate('document.title');", reports: 1 },
  { code: "const execute = page.evaluate;", reports: 1 },
  { code: "other.call(() => 1, page.evaluate);", reports: 1 },
  { code: "await page.evaluate(source, () => document.title);", reports: 1 },
];
const LOADERS: readonly SourceLine[] = [
  { code: "await import(path);", reports: 1 },
  { code: "eval(source);", reports: 1 },
  { code: "await page['evaluate'](() => document.title);", reports: 1 },
];

test("only the exact browser helper accepts literal callbacks, preserving daemon and loader bans", async () => {
  const daemon = "apps/feature-daemon/src/features/widgets/browser.adapter.ts";
  const other = "apps/web/e2e/other.adapter.ts";
  const literal = "await page.evaluate(() => document.title);\n";
  const findings = await astGrepFindings({
    [HELPER]: sourceOf([...CALLBACKS, ...LOADERS]),
    [daemon]: literal,
    [other]: literal,
  });
  expect(linesReportedBy(findings, { ruleId: "browser-evaluate-callback", file: HELPER })).toEqual(
    expectedLinesOf(CALLBACKS),
  );
  expect(linesReportedBy(findings, { ruleId: "no-runtime-load", file: HELPER })).toEqual(
    expectedLinesOf(LOADERS).map((line) => line + CALLBACKS.length),
  );
  expect(linesReportedBy(findings, { ruleId: "no-runtime-evaluate", file: daemon })).toEqual([1]);
  expect(linesReportedBy(findings, { ruleId: "no-runtime-evaluate", file: other })).toEqual([1]);
});
