import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { TEST_TIMEOUT_MS } from "../test-timeout.ts";
import {
  astGrepFindings,
  expectedLinesOf,
  FEATURE,
  linesReportedBy,
  type SourceLine,
  sourceOf,
} from "./_check-rules-tree.ts";

setDefaultTimeout(TEST_TIMEOUT_MS);

const RULE_ID = "no-swallowed-errors";

const CATCH_CASES: readonly SourceLine[] = [
  { code: "declare const work: () => void;" },
  { code: "declare const report: (failure: unknown) => void;" },
  { code: "try { work(); } catch {}", reports: 1 },
  { code: "try { work(); } catch { /* ignore */ }", reports: 1 },
  { code: "try { work(); } catch { report('lost'); }", reports: 1 },
  { code: "try { work(); } catch (_error) { report('lost'); }", reports: 1 },
  { code: "try { work(); } catch ({}) { report('lost'); }", reports: 1 },
  { code: "try { work(); } catch ([]) { report('lost'); }", reports: 1 },
  { code: "try { work(); } catch ({ message: _m }) { report('lost'); }", reports: 1 },
  { code: "try { work(); } catch ([_x]) { report('lost'); }", reports: 1 },
  { code: "try { work(); } catch (error) {}", reports: 1 },
  { code: "try { work(); } catch (error) { /* comment only */ }", reports: 1 },
  { code: "try { work(); } catch (error) { ; }", reports: 1 },
  { code: "try { work(); } catch (error) { void error; }", reports: 1 },
  { code: "try { work(); } catch (error) { report(error); }" },
  {
    code: "try { work(); } catch (error) { if (error instanceof SyntaxError) { report(error); } else { throw error; } }",
  },
];

const CATCH_KEY = JSON.stringify("catch");
const THEN_KEY = JSON.stringify("then");

const PROMISE_CASES: readonly SourceLine[] = [
  { code: "declare const pending: Promise<number>;" },
  { code: "declare const report: (failure: unknown) => number;" },
  { code: "void pending.catch(() => undefined);", reports: 1 },
  { code: "void pending.catch(() => {});", reports: 1 },
  { code: "void pending.catch(() => { /* ignore */ });", reports: 1 },
  { code: "void pending.catch(async () => 0);", reports: 1 },
  { code: "void pending.catch((_error: unknown) => 0);", reports: 1 },
  { code: "void pending.catch(_error => 0);", reports: 1 },
  { code: "void pending.catch((_error?: unknown) => 0);", reports: 1 },
  { code: "void pending.catch((..._args: unknown[]) => 0);", reports: 1 },
  { code: "void pending.catch(({ message: _m }: { message?: string }) => 0);", reports: 1 },
  { code: "void pending.catch((error: unknown) => {});", reports: 1 },
  { code: "void pending.catch((error: unknown) => void error);", reports: 1 },
  { code: "void pending.catch((error: unknown) => { void error; return 0; });", reports: 1 },
  { code: "void pending.catch((() => undefined));", reports: 1 },
  { code: `void pending[${CATCH_KEY}](() => undefined);`, reports: 1 },
  { code: "void pending.catch(function () { return 0; });", reports: 1 },
  { code: "void pending.catch(function (_error: unknown) { return 0; });", reports: 1 },
  { code: "void pending.catch(function (error: unknown) { /* empty */ });", reports: 1 },
  { code: "void pending.then((value) => value, () => 0);", reports: 1 },
  { code: "void pending.then((value) => value, (_error: unknown) => 0);", reports: 1 },
  { code: "void pending.then((value) => value, (error: unknown) => {});", reports: 1 },
  { code: `void pending[${THEN_KEY}]((value) => value, () => 0);`, reports: 1 },
  { code: "void pending.then(undefined, () => undefined);", reports: 1 },
  { code: "void pending.catch((error: unknown) => report(error));" },
  { code: "void pending.catch(report);" },
  { code: "void pending.then((value) => value, (error: unknown) => report(error));" },
  { code: "void pending.then((value) => value, report);" },
];

describe("no-swallowed-errors rule", () => {
  test("refuses parameterless, underscore-ignored, void-discarded, and empty catch clauses", async () => {
    const file = `${FEATURE}/catch-cases.ts`;
    const findings = await astGrepFindings({ [file]: sourceOf(CATCH_CASES) });

    expect(linesReportedBy(findings, { ruleId: RULE_ID, file })).toEqual(expectedLinesOf(CATCH_CASES));
  });

  test("refuses silent .catch and .then rejection handlers across production, tests, and scripts", async () => {
    const files = [
      `${FEATURE}/promise-cases.ts`,
      `${FEATURE}/promise-cases.test.ts`,
      "scripts/promise-cases.ts",
    ];
    const sample = sourceOf(PROMISE_CASES);
    const tree = Object.fromEntries(files.map((file) => [file, sample]));
    const findings = await astGrepFindings(tree);

    for (const file of files) {
      expect(linesReportedBy(findings, { ruleId: RULE_ID, file })).toEqual(expectedLinesOf(PROMISE_CASES));
    }
  });
});
