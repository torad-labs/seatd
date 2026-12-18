import { expect, test } from "bun:test";
import { ciShardFindings } from "./ci-shards.ts";

/** An Actions expression, built rather than written, so the source holds no `${{` of its own. */
const expression = (body: string): string => `$${"{{"} ${body} ${"}}"}`;

/** How ci.yml writes its `runs-on`: one label, from the leg's own `os`. */
const ONE_LABEL = `${expression("matrix.os")}`;
/** GitHub's other form: a mapping, whose labels read the same key. */
const A_LABEL_MAPPING = `\n      group: hosted\n      labels: ${expression("matrix.os")}`;
/** The key as a quoted name, for the bracket syntax below. */
const QUOTED_OS = "'os'";
/** The same mapping, reading the same key in bracket syntax, which Actions reads the same way. */
const A_BRACKET_READ: string = A_LABEL_MAPPING.replace(".os", `[${QUOTED_OS}]`);
/** A reading of the matrix that names no key at all. */
const AN_UNREADABLE_LABEL = `${expression("matrix")}`;

/** What `--shard=` is given in the workflows below, inside the quotes the template writes: the leg's own part, by way
 * of the variable ci.yml sets from it. */
const THE_LEG_S_PART = "$SHARD";

/** The matrix of a workflow of ci.yml's shape, indented as its own block, and what its `--shard=` is given. */
const workflowWith = (matrix: string, shard: string = THE_LEG_S_PART, runsOn: string = ONE_LABEL): string => `
name: CI
jobs:
  parts:
    runs-on: ${runsOn}
    strategy:
      matrix:
${matrix}
    steps:
      - name: Tests
        env:
          SHARD: ${expression("matrix.part")}
        run: bun test --shard="${shard}" --timings=scripts/test-timings.json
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

test("the same shard twice is reported, named in a list or in `include`", () => {
  const listed = ciShardFindings(workflowWith(bothPlatforms(["static", "1/3", "2/3", "2/3"])));
  expect(listed.some((finding) => finding.includes("more than once"))).toBe(true);
  expect(listed.some((finding) => finding.includes("3/3") && finding.includes("not run"))).toBe(true);
  // Two include entries naming the same shard are two jobs, not one: GitHub never matches an entry against a leg
  // another entry created, so the second does not extend the first.
  const included = perPlatform({ "macos-latest": ["static", "1/2", "2/2", "2/2"] });
  expect(ciShardFindings(workflowWith(included)).some((finding) => finding.includes("more than once"))).toBe(
    true,
  );
});

test("an `include` that overwrites the `part` of an existing leg is read as GitHub runs it", () => {
  // With `os` the only dimension, `part` is a field no product leg holds, so every entry joins the leg of its own
  // `os` and overwrites the `part` the entry before it added. GitHub runs two jobs, 5/5 on ubuntu and 6/6 on macOS.
  // Reading each entry as a leg of its own would see thirteen legs with every shard accounted for, and eleven of the
  // twelve shards would run nowhere with both aggregators green.
  const matrix = `        os: [ubuntu-latest, macos-latest]
${perPlatform({
  "ubuntu-latest": ["static", "1/5", "2/5", "3/5", "4/5", "5/5"],
  "macos-latest": ["static", "1/6", "2/6", "3/6", "4/6", "5/6", "6/6"],
})}`;
  const findings = ciShardFindings(workflowWith(matrix));
  expect(findings.some((finding) => finding.includes("ubuntu-latest") && finding.includes("not run"))).toBe(
    true,
  );
  expect(findings.some((finding) => finding.includes("macos-latest") && finding.includes("1 shard(s)"))).toBe(
    true,
  );
});

test("an `include` that only adds a field to a leg leaves that platform whole", () => {
  const matrix = `${bothPlatforms(["static", "1/4", "2/4", "3/4", "4/4"])}
        include:
          - os: macos-latest
            part: 4/4
            slow: true`;
  expect(ciShardFindings(workflowWith(matrix))).toEqual([]);
});

test("a `bun test` given a shard outright is reported, since every leg would run that one", () => {
  const workflow = workflowWith(bothPlatforms(["static", "1/4", "2/4", "3/4", "4/4"]), "1/4");
  expect(ciShardFindings(workflow).some((finding) => finding.includes("outright"))).toBe(true);
});

test("a shard named in a step's `if` is reported, since a step that does not run leaves its leg green", () => {
  const workflow = workflowWith(bothPlatforms(["static", "1/4", "2/4", "3/4", "4/4"])).replace(
    "      - name: Tests\n",
    `      - name: Tests\n        if: ${expression("matrix.part != '4/4'")}\n`,
  );
  expect(ciShardFindings(workflow).some((finding) => finding.includes("in its `if`"))).toBe(true);
});

test("`continue-on-error` is reported, since a leg that failed would read as one that passed", () => {
  const workflow = workflowWith(bothPlatforms(["static", "1/4", "2/4", "3/4", "4/4"])).replace(
    "    steps:\n      - name: Tests",
    "    continue-on-error: true\n    steps:\n      - name: Tests",
  );
  expect(ciShardFindings(workflow).some((finding) => finding.includes("continue-on-error"))).toBe(true);
});

test("a leg that carries no `os` is its own platform, not folded into the ones it may not run on", () => {
  // `runs-on` reads `matrix.os`, so `os` says which machine a leg lands on. Grouping instead by the keys the legs
  // happen to share let one entry with no `os` take `os` out of the grouping and run every platform together, where
  // a shard excluded on one platform was covered by the other's.
  const matrix = `        os: [ubuntu-latest, macos-latest]
        part: [static, 1/2, 2/2]
        exclude:
          - os: ubuntu-latest
            part: 2/2
          - os: macos-latest
            part: 1/2
        include:
          - part: lint`;
  const findings = ciShardFindings(workflowWith(matrix));
  expect(findings.some((finding) => finding.includes("ubuntu-latest") && finding.includes("2/2"))).toBe(true);
  expect(findings.some((finding) => finding.includes("macos-latest") && finding.includes("1/2"))).toBe(true);
});

test("a `--shard=` reading a variable set to a fixed shard is reported, whatever else the step mentions", () => {
  const workflow = workflowWith(bothPlatforms(["static", "1/4", "2/4", "3/4", "4/4"])).replace(
    `SHARD: ${expression("matrix.part")}`,
    `SHARD: 1/4\n          PART: ${expression("matrix.part")}`,
  );
  expect(ciShardFindings(workflow).some((finding) => finding.includes("the leg's own"))).toBe(true);
});

test("a `runs-on` mapping still says which machine a leg lands on", () => {
  // `runs-on` takes a label, a list of them, or a mapping of `group` and `labels`. Read as a plain string, a mapping
  // says only `[object Object]`, and the grouping fell back to the keys the legs share -- the rule the test above
  // shows is wrong.
  const matrix = `        os: [ubuntu-latest, macos-latest]
        part: [static, 1/2, 2/2]
        exclude:
          - os: ubuntu-latest
            part: 2/2
          - os: macos-latest
            part: 1/2
        include:
          - part: lint`;
  const findings = ciShardFindings(workflowWith(matrix, THE_LEG_S_PART, A_LABEL_MAPPING));
  expect(findings.some((finding) => finding.includes("ubuntu-latest") && finding.includes("2/2"))).toBe(true);
  expect(findings.some((finding) => finding.includes("macos-latest") && finding.includes("1/2"))).toBe(true);
});

test("a platform key is read in bracket syntax too, and from whichever leg carries it", () => {
  // `matrix['os']` is as valid as `matrix.os`, and the leg that carries `os` may not be the first one.
  const matrix = `        os: [ubuntu-latest, macos-latest]
        part: [static, 1/2, 2/2]
        exclude:
          - os: ubuntu-latest
            part: 2/2
          - os: macos-latest
            part: 1/2
        include:
          - part: lint`;
  const findings = ciShardFindings(workflowWith(matrix, THE_LEG_S_PART, A_BRACKET_READ));
  expect(findings.some((finding) => finding.includes("ubuntu-latest") && finding.includes("2/2"))).toBe(true);
  expect(findings.some((finding) => finding.includes("macos-latest") && finding.includes("1/2"))).toBe(true);
});

test("a `runs-on` that reads the matrix but names no key this can follow is reported, not guessed at", () => {
  // Falling back to the keys the legs share cannot tell one platform's shards from another's once a leg carries no
  // `os`, so a spelling this does not know fails the check rather than passing an incomplete matrix quietly.
  const matrix = bothPlatforms(["static", "1/2", "2/2"]);
  const findings = ciShardFindings(workflowWith(matrix, THE_LEG_S_PART, AN_UNREADABLE_LABEL));
  expect(findings.some((finding) => finding.includes("cannot follow"))).toBe(true);
});

test("a matrix of objects keeps its platforms apart, as a cross-compile matrix is written", () => {
  // `platform: {runner, target}`, read as `matrix.platform.runner`, is the usual shape for a cross-compile matrix.
  // Read as plain text every object says `[object Object]`, which made both platforms one and their shards look
  // complete: ubuntu never runs 2/2 here, and macOS never runs 1/2.
  const entry = (runner: string, part: string): string =>
    `          - platform:\n              runner: ${runner}\n              target: t-${runner}\n            part: ${part}`;
  const matrix = `        include:\n${[
    entry("ubuntu-latest", "static"),
    entry("ubuntu-latest", "1/2"),
    entry("macos-latest", "static"),
    entry("macos-latest", "2/2"),
  ].join("\n")}`;
  const findings = ciShardFindings(
    workflowWith(matrix, THE_LEG_S_PART, `${expression("matrix.platform.runner")}`),
  );
  expect(findings.some((finding) => finding.includes("2/2") && finding.includes("not run"))).toBe(true);
  expect(findings.some((finding) => finding.includes("1/2") && finding.includes("not run"))).toBe(true);
});

test("an `exclude` of an object value drops its leg however its keys are ordered", () => {
  // GitHub matches an entry against a value, not against the text of one, so `{target, runner}` excludes the leg
  // `{runner, target}` names. Compared as the workflow spelled them, the entry matched nothing and a leg the run
  // would not have was counted as covering its shard.
  const matrix = `        platform:
          - runner: ubuntu-latest
            target: t-ubuntu-latest
        part: [static, 1/2, 2/2]
        exclude:
          - platform:
              target: t-ubuntu-latest
              runner: ubuntu-latest
            part: 2/2`;
  const findings = ciShardFindings(
    workflowWith(matrix, THE_LEG_S_PART, `${expression("matrix.platform.runner")}`),
  );
  expect(findings.some((finding) => finding.includes("2/2") && finding.includes("not run"))).toBe(true);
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
    runs-on: ${ONE_LABEL}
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
