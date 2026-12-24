import { expect, test } from "bun:test";
import { ciShardFindings } from "./ci-shards.ts";

const expression = (body: string): string => `$${"{{"} ${body} ${"}}"}`;

const AUDITED_WORKFLOW = `
name: CI
jobs:
  scope:
    runs-on: ubuntu-latest
    outputs:
      ci: ${expression("steps.scope.outputs.ci")}
    steps:
      - id: scope
        run: echo "ci=full" >> "$GITHUB_OUTPUT"
  parts:
    needs: scope
    if: ${expression("needs.scope.outputs.ci != 'prose'")}
    runs-on: ${expression("matrix.os")}
    strategy:
      matrix:
        os: [ubuntu-latest, macos-latest]
        part: [static, 1/2, 2/2]
    steps:
      - name: Tests
        env:
          SHARD: ${expression("matrix.part")}
        run: bun test --shard="$SHARD" --timings=scripts/test-timings.json
  check:
    needs: [scope, parts]
    if: ${expression("always()")}
    steps:
      - name: Every static check and test shard passed
        env:
          SCOPE_RESULT: ${expression("needs.scope.result")}
          CI_MODE: ${expression("needs.scope.outputs.ci")}
          RESULT: ${expression("needs.parts.result")}
        run: test "$SCOPE_RESULT" = success && test "$RESULT" = success
`;

test("a prose exemption requires a real scope decision and a reader that still reports each result", () => {
  expect(ciShardFindings(AUDITED_WORKFLOW)).toEqual([]);
  const ungatedIf = AUDITED_WORKFLOW.replace(
    `if: ${expression("needs.scope.outputs.ci != 'prose'")}`,
    `if: ${expression("github.event_name == 'push'")}`,
  );
  expect(ciShardFindings(ungatedIf).some((finding) => finding.includes("tied to no"))).toBe(true);
  const skippableReader = AUDITED_WORKFLOW.replace(`    if: ${expression("always()")}\n`, "");
  expect(ciShardFindings(skippableReader).some((finding) => finding.includes("always()"))).toBe(true);

  const blindResult = AUDITED_WORKFLOW.replace(
    `          SCOPE_RESULT: ${expression("needs.scope.result")}\n`,
    "",
  );
  expect(ciShardFindings(blindResult).some((finding) => finding.includes("needs.scope.result"))).toBe(true);

  const missingNeed = AUDITED_WORKFLOW.replace("needs: [scope, parts]", "needs: parts");
  expect(ciShardFindings(missingNeed).some((finding) => finding.includes("without also needing"))).toBe(true);
});

test("a shard leaves files out only by the scope job's answer, and never on a push", () => {
  const answer = "github.event_name == 'pull_request' && needs.scope.outputs.left-out || ''";
  const leaving = (value: string, argument: string): string =>
    AUDITED_WORKFLOW.replace(
      "          SHARD:",
      () => `          LEFT_OUT: ${value}\n          SHARD:`,
    ).replace("--timings=", () => `\${LEFT_OUT:+--path-ignore-patterns="${argument}"} --timings=`);
  expect(ciShardFindings(leaving(expression(answer), "$LEFT_OUT"))).toEqual([]);
  for (const [value, argument] of [
    [expression(answer), "apps/**"],
    ["apps/**", "$LEFT_OUT"],
    [expression("needs.scope.outputs.left-out"), "$LEFT_OUT"],
    [expression("matrix.part == '1/2' && 'apps/**' || ''"), "$LEFT_OUT"],
  ] as const) {
    const findings = ciShardFindings(leaving(value, argument));
    expect(findings.length === 1 && findings[0]?.includes("leaves out"), `${value} ${argument}`).toBe(true);
  }
});
