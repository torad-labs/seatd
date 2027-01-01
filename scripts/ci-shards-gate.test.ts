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

test("a shard that leaves files out is refused, whatever names them", () => {
  const leaving = (argument: string): string =>
    AUDITED_WORKFLOW.replace("--timings=", () => `--path-ignore-patterns=${argument} --timings=`);
  for (const argument of ["apps/**", '"$LEFT_OUT"']) {
    const findings = ciShardFindings(leaving(argument));
    expect(findings.length === 1 && findings[0]?.includes("leaves out"), argument).toBe(true);
  }
});
