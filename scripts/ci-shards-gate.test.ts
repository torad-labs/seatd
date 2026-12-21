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

test("a gated matrix passes when every aggregator runs under always() and audits the gate's result and outputs", () => {
  expect(ciShardFindings(AUDITED_WORKFLOW)).toEqual([]);
});

test("a matrix condition tied to no upstream gate job is refused", () => {
  const ungatedIf = AUDITED_WORKFLOW.replace(
    `if: ${expression("needs.scope.outputs.ci != 'prose'")}`,
    `if: ${expression("github.event_name == 'push'")}`,
  );
  expect(ciShardFindings(ungatedIf).some((finding) => finding.includes("tied to no"))).toBe(true);
});

test("an aggregator that lacks always() or ignores the gate's result or outputs is refused", () => {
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
