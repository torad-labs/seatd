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

test("a matrix of shards alone is left alone: where the static checks live is not this rule's business", () => {
  expect(ciShardFindings(workflowOf(["1/2", "2/2"]))).toEqual([]);
});

test("a part that is no shard of the count is reported, whatever else the matrix names", () => {
  const findings = ciShardFindings(workflowOf(["static", "1/4", "2/4", "3/4", "4/4", "5/4"]));
  expect(findings.some((finding) => finding.includes("5/4") && finding.includes("no shard of 4"))).toBe(true);
  expect(findings.some((finding) => finding.includes("not run"))).toBe(false);
});

test("a zero shard is reported, since Bun counts its shards from one", () => {
  const findings = ciShardFindings(workflowOf(["static", "0/2", "1/2", "2/2"]));
  expect(findings.some((finding) => finding.includes("0/2"))).toBe(true);
});

test("a count far past the shards named is reported as the count being wrong, not as shards missing", () => {
  const findings = ciShardFindings(workflowOf(["static", "1/99"]));
  expect(findings).toHaveLength(1);
  expect(findings[0]).toContain("the count itself looks wrong");
});

test("a matrix whose legs are added or dropped by include or exclude is refused rather than read", () => {
  for (const key of ["include", "exclude"]) {
    const withKey = workflowOf(["static", "1/4", "2/4", "3/4", "4/4"]).replace(
      "        part: [static, 1/4, 2/4, 3/4, 4/4]\n",
      `        part: [static, 1/4, 2/4, 3/4, 4/4]\n        ${key}:\n          - part: 4/4\n            os: macos-latest\n`,
    );
    const findings = ciShardFindings(withKey);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain(key);
  }
});

test("a sharded run narrowed to paths is reported, since a shard of those is not a shard of the suite", () => {
  const narrowed = workflowOf(["static", "1/2", "2/2"]).replace(
    "--timings=scripts/test-timings.json",
    "--timings=scripts/test-timings.json apps/pipe",
  );
  const findings = ciShardFindings(narrowed);
  expect(findings.some((finding) => finding.includes("apps/pipe"))).toBe(true);
});

test("an aggregator that reads the matrix's result in its own condition is accepted", () => {
  const inCondition = workflowOf(["static", "1/2", "2/2"]).replace(
    `          RESULT: ${expression("needs.parts.result")}\n        run: test "$RESULT" = success`,
    `        if: ${expression("needs.parts.result == 'success'")}\n        run: echo done`,
  );
  expect(ciShardFindings(inCondition)).toEqual([]);
});

test("a part passed to Bun through the job's own variables is accepted", () => {
  const jobLevel = workflowOf(["static", "1/2", "2/2"])
    .replace(`          SHARD: ${expression("matrix.part")}\n`, "")
    .replace(
      "    steps:\n      - name: Tests",
      `    env:\n      SHARD: ${expression("matrix.part")}\n    steps:\n      - name: Tests`,
    );
  expect(ciShardFindings(jobLevel)).toEqual([]);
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
