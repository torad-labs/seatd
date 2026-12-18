import { expect, test } from "bun:test";
import { ciShardFindings } from "./ci-shards.ts";

/** An Actions expression, built rather than written, so the source holds no `${{` of its own. */
const expression = (body: string): string => `$${"{{"} ${body} ${"}}"}`;

/** A workflow of the shape ci.yml has, with the parts a case names. */
const workflowOf = (parts: readonly string[]): string => `
name: CI
jobs:
  parts:
    strategy:
      matrix:
        os: [ubuntu-latest, macos-latest]
        part: [${parts.join(", ")}]
    steps:
      - name: Tests
        env:
          SHARD: ${expression("matrix.part")}
        run: bun test --shard="$SHARD" --timings=scripts/test-timings.json
  check:
    needs: parts
    steps:
      - name: Every static check and test shard passed
        env:
          RESULT: ${expression("needs.parts.result")}
        run: test "$RESULT" = success
`;

test("a matrix whose shards are the whole of 1/n to n/n covers the suite", () => {
  expect(ciShardFindings(workflowOf(["static", "1/4", "2/4", "3/4", "4/4"]))).toEqual([]);
  expect(ciShardFindings(workflowOf(["static", "1/3", "2/3", "3/3"]))).toEqual([]);
  expect(ciShardFindings(workflowOf(["static", "1/1"]))).toEqual([]);
});

test("a shard dropped from the matrix is reported, naming what nobody would run", () => {
  const findings = ciShardFindings(workflowOf(["static", "1/4", "2/4", "3/4"]));
  expect(findings).toHaveLength(1);
  expect(findings[0]).toContain("4/4");
  expect(findings[0]).toContain("not run");
});

test("shards of two different counts are reported, whichever way the files would fall", () => {
  const findings = ciShardFindings(workflowOf(["static", "1/4", "2/4", "3/3"]));
  expect(findings).toHaveLength(1);
  expect(findings[0]).toContain("4 and 3");
});

test("the same shard named twice is reported", () => {
  const findings = ciShardFindings(workflowOf(["static", "1/3", "2/3", "2/3"]));
  expect(findings.some((finding) => finding.includes("more than once"))).toBe(true);
  expect(findings.some((finding) => finding.includes("3/3"))).toBe(true);
});

test("a matrix with no shard at all is reported, since no test file would run", () => {
  expect(ciShardFindings(workflowOf(["static"]))).toEqual([
    "`parts` names no test shard: every test file would go unrun",
  ]);
});

test("a matrix of shards alone is reported, since the static checks would have no part", () => {
  const findings = ciShardFindings(workflowOf(["1/2", "2/2"]));
  expect(findings.some((finding) => finding.includes("static checks"))).toBe(true);
});

test("a part that never reaches bun's --shard is reported", () => {
  const detached = `
name: CI
jobs:
  parts:
    strategy:
      matrix:
        part: [static, 1/2, 2/2]
    steps:
      - name: Tests
        run: bun test --shard=1/2 --timings=scripts/test-timings.json
  check:
    needs: parts
    steps:
      - name: Every static check and test shard passed
        env:
          RESULT: ${expression("needs.parts.result")}
        run: test "$RESULT" = success
`;
  expect(ciShardFindings(detached).some((finding) => finding.includes("matrix.part"))).toBe(true);
});

test("an aggregator that stops reading the matrix's result is reported", () => {
  const blind = workflowOf(["static", "1/2", "2/2"]).replace(
    `          RESULT: ${expression("needs.parts.result")}\n        run: test "$RESULT" = success`,
    "        run: echo done",
  );
  expect(ciShardFindings(blind)).toEqual([
    "`check` needs `parts` but no step of it reads `needs.parts.result`",
  ]);
});

test("a matrix nothing waits on is reported", () => {
  const alone = workflowOf(["static", "1/2", "2/2"]);
  const findings = ciShardFindings(alone.slice(0, alone.indexOf("  check:")));
  expect(findings).toEqual(["no job needs `parts`, so nothing reads whether its jobs passed"]);
});

test("a workflow that is not YAML is reported rather than thrown", () => {
  const findings = ciShardFindings("jobs:\n  parts:\n   - [unclosed\n");
  expect(findings).toHaveLength(1);
  expect(findings[0]).toContain("not readable as YAML");
});
