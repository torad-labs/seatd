import { expect, test } from "bun:test";
import { ciShardFindings } from "./ci-shards.ts";

/** An Actions expression, built rather than written, so the source holds no `${{` of its own. */
const expression = (body: string): string => `$${"{{"} ${body} ${"}}"}`;

/** The matrix of a workflow of ci.yml's shape, indented as its own block. */
const workflowWith = (matrix: string): string => `
name: CI
jobs:
  parts:
    strategy:
      matrix:
${matrix}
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

/** One list of parts, run on both platforms: the product matrix. */
const bothPlatforms = (parts: readonly string[]): string =>
  `        os: [ubuntu-latest, macos-latest]\n        part: [${parts.join(", ")}]`;

/** A platform's own parts, as `include` entries: the way one platform is cut into more shards than another. */
const perPlatform = (platforms: Readonly<Record<string, readonly string[]>>): string => {
  const entries = Object.entries(platforms).flatMap(([os, parts]) =>
    parts.map((part) => `          - os: ${os}\n            part: ${part}`),
  );
  return `        include:\n${entries.join("\n")}`;
};

test("one list of parts run on both platforms covers the suite when it is the whole of 1/n to n/n", () => {
  expect(ciShardFindings(workflowWith(bothPlatforms(["static", "1/4", "2/4", "3/4", "4/4"])))).toEqual([]);
  expect(ciShardFindings(workflowWith(bothPlatforms(["static", "1/1"])))).toEqual([]);
});

test("each platform is held on its own, so one cut in eight and another in five both pass", () => {
  const matrix = perPlatform({
    "ubuntu-latest": ["static", "1/5", "2/5", "3/5", "4/5", "5/5"],
    "macos-latest": ["static", "1/8", "2/8", "3/8", "4/8", "5/8", "6/8", "7/8", "8/8"],
  });
  expect(ciShardFindings(workflowWith(matrix))).toEqual([]);
});

test("a shard missing from one platform is reported for that platform alone", () => {
  const matrix = perPlatform({
    "ubuntu-latest": ["static", "1/5", "2/5", "3/5", "4/5", "5/5"],
    "macos-latest": ["static", "1/8", "2/8", "3/8", "4/8", "5/8", "6/8", "7/8"],
  });
  const findings = ciShardFindings(workflowWith(matrix));
  expect(findings).toHaveLength(1);
  expect(findings[0]).toContain("macos-latest");
  expect(findings[0]).toContain("8/8");
  expect(findings[0]).toContain("not run");
});

test("a shard dropped from a list both platforms run is reported for each of them", () => {
  const findings = ciShardFindings(workflowWith(bothPlatforms(["static", "1/4", "2/4", "3/4"])));
  expect(findings).toHaveLength(2);
  expect(findings.some((finding) => finding.includes("ubuntu-latest"))).toBe(true);
  expect(findings.some((finding) => finding.includes("macos-latest"))).toBe(true);
  expect(findings.every((finding) => finding.includes("4/4"))).toBe(true);
});

test("an exclude that drops a platform's shard is reported: the list still names it, the run does not", () => {
  const matrix = `${bothPlatforms(["static", "1/4", "2/4", "3/4", "4/4"])}
        exclude:
          - os: macos-latest
            part: 4/4`;
  const findings = ciShardFindings(workflowWith(matrix));
  expect(findings).toHaveLength(1);
  expect(findings[0]).toContain("macos-latest");
  expect(findings[0]).toContain("4/4");
});

test("one platform cut into two counts at once is reported", () => {
  const matrix = perPlatform({ "macos-latest": ["static", "1/4", "2/4", "3/3"] });
  const findings = ciShardFindings(workflowWith(matrix));
  expect(findings).toHaveLength(1);
  expect(findings[0]).toContain("4 and 3");
});

test("the same shard twice in a list is reported, where in `include` it is one leg with more fields", () => {
  const listed = ciShardFindings(workflowWith(bothPlatforms(["static", "1/3", "2/3", "2/3"])));
  expect(listed.some((finding) => finding.includes("more than once"))).toBe(true);
  expect(listed.some((finding) => finding.includes("3/3") && finding.includes("not run"))).toBe(true);
  // An include entry that matches a leg extends it, so naming 2/3 twice there is one leg and no defect.
  const included = perPlatform({ "macos-latest": ["static", "1/2", "2/2", "2/2"] });
  expect(ciShardFindings(workflowWith(included))).toEqual([]);
});

test("a part that is no shard of the count is reported, whatever else the platform runs", () => {
  const matrix = perPlatform({ "macos-latest": ["static", "1/4", "2/4", "3/4", "4/4", "5/4"] });
  const findings = ciShardFindings(workflowWith(matrix));
  expect(findings.some((finding) => finding.includes("5/4") && finding.includes("no shard of 4"))).toBe(true);
  expect(findings.some((finding) => finding.includes("not run"))).toBe(false);
});

test("a zero shard is reported, since Bun counts its shards from one", () => {
  const matrix = perPlatform({ "ubuntu-latest": ["static", "0/2", "1/2", "2/2"] });
  expect(ciShardFindings(workflowWith(matrix)).some((finding) => finding.includes("0/2"))).toBe(true);
});

test("a count far past the shards run is reported as the count being wrong, not as shards missing", () => {
  const findings = ciShardFindings(workflowWith(perPlatform({ "ubuntu-latest": ["static", "1/99"] })));
  expect(findings).toHaveLength(1);
  expect(findings[0]).toContain("the count itself looks wrong");
});

test("a platform that runs no shard at all is reported, since its files would run nowhere", () => {
  const matrix = perPlatform({ "ubuntu-latest": ["static", "1/2", "2/2"], "macos-latest": ["static"] });
  const findings = ciShardFindings(workflowWith(matrix));
  expect(findings).toHaveLength(1);
  expect(findings[0]).toContain("macos-latest");
  expect(findings[0]).toContain("no test shard");
});

test("a platform's shards alone are left alone: where the static checks live is not this rule's business", () => {
  expect(ciShardFindings(workflowWith(perPlatform({ "macos-latest": ["1/2", "2/2"] })))).toEqual([]);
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

test("a sharded run narrowed to paths is reported, since a shard of those is not a shard of the suite", () => {
  const narrowed = workflowWith(bothPlatforms(["static", "1/2", "2/2"])).replace(
    "--timings=scripts/test-timings.json",
    "--timings=scripts/test-timings.json apps/pipe",
  );
  expect(ciShardFindings(narrowed).some((finding) => finding.includes("apps/pipe"))).toBe(true);
});

test("an aggregator that stops reading the matrix's result is reported", () => {
  const blind = workflowWith(bothPlatforms(["static", "1/2", "2/2"])).replace(
    `          RESULT: ${expression("needs.parts.result")}\n        run: test "$RESULT" = success`,
    "        run: echo done",
  );
  expect(ciShardFindings(blind)).toEqual([
    "`check` needs `parts` but no step of it reads `needs.parts.result`",
  ]);
});

test("an aggregator that reads the matrix's result in its own condition is accepted", () => {
  const inCondition = workflowWith(bothPlatforms(["static", "1/2", "2/2"])).replace(
    `          RESULT: ${expression("needs.parts.result")}\n        run: test "$RESULT" = success`,
    `        if: ${expression("needs.parts.result == 'success'")}\n        run: echo done`,
  );
  expect(ciShardFindings(inCondition)).toEqual([]);
});

test("a matrix nothing waits on is reported", () => {
  const alone = workflowWith(bothPlatforms(["static", "1/2", "2/2"]));
  expect(ciShardFindings(alone.slice(0, alone.indexOf("  check:")))).toEqual([
    "no job needs `parts`, so nothing reads whether its jobs passed",
  ]);
});

test("a workflow that is not YAML is reported rather than thrown", () => {
  const findings = ciShardFindings("jobs:\n  parts:\n   - [unclosed\n");
  expect(findings).toHaveLength(1);
  expect(findings[0]).toContain("not readable as YAML");
});
