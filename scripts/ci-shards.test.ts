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

test("complete shard lists work with or without a separate static leg", () => {
  expect(ciShardFindings(workflowWith(bothPlatforms(["static", "1/1"])))).toEqual([]);
  expect(ciShardFindings(workflowWith(perPlatform({ "macos-latest": ["1/2", "2/2"] })))).toEqual([]);
});

test("removing one macOS leg from a complete asymmetric matrix identifies only that gap", () => {
  const linux = ["static", "1/5", "2/5", "3/5", "4/5", "5/5"];
  const mac = ["static", "1/8", "2/8", "3/8", "4/8", "5/8", "6/8", "7/8", "8/8"];
  const both = (parts: string[]): string => perPlatform({ "ubuntu-latest": linux, "macos-latest": parts });
  expect(ciShardFindings(workflowWith(both(mac)))).toEqual([]);
  const matrix = both(mac.slice(0, -1));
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

test("a single inconsistent, implausible or empty shard count identifies the actual gap", () => {
  for (const [matrix, details] of [
    [perPlatform({ "macos-latest": ["static", "1/4", "2/4", "3/3"] }), ["4 and 3"]],
    [perPlatform({ "ubuntu-latest": ["static", "1/99"] }), ["the count itself looks wrong"]],
    [
      perPlatform({ "ubuntu-latest": ["static", "1/2", "2/2"], "macos-latest": ["static"] }),
      ["macos-latest", "no test shard"],
    ],
  ] as const) {
    const findings = ciShardFindings(workflowWith(matrix));
    expect(findings, matrix).toHaveLength(1);
    for (const detail of details) {
      expect(findings[0], matrix).toContain(detail);
    }
  }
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

test("a green shard requires an unconditional whole-suite run of its own matrix part", () => {
  const matrix = bothPlatforms(["static", "1/4", "2/4", "3/4", "4/4"]);
  const valid = workflowWith(matrix);
  expect(ciShardFindings(valid)).toEqual([]);
  const invalid = [
    [workflowWith(matrix, "1/4"), "outright"],
    [
      valid.replace(
        "      - name: Tests\n",
        `      - name: Tests\n        if: ${expression("matrix.part != '4/4'")}\n`,
      ),
      "in its `if`",
    ],
    [
      valid.replace(
        "    steps:\n      - name: Tests",
        "    continue-on-error: true\n    steps:\n      - name: Tests",
      ),
      "continue-on-error",
    ],
    [
      valid.replace(
        `SHARD: ${expression("matrix.part")}`,
        `SHARD: 1/4\n          PART: ${expression("matrix.part")}`,
      ),
      "the leg's own",
    ],
    [
      valid.replace("--timings=scripts/test-timings.json", "--timings=scripts/test-timings.json apps/pipe"),
      "apps/pipe",
    ],
  ] as const;
  for (const [workflow, reason] of invalid) {
    expect(ciShardFindings(workflow), reason).toContainEqual(expect.stringContaining(reason));
  }
});

test("the leg's part may reach the step through the job's variables, unless the step sets its own over it", () => {
  const steps = "    steps:\n      - name: Tests\n";
  const variable = `SHARD: ${expression("matrix.part")}`;
  const ofTheStep = `        env:\n          ${variable}\n`;
  const valid = workflowWith(bothPlatforms(["static", "1/2", "2/2"]));
  const ofTheJob = valid.replace(`${steps}${ofTheStep}`, `    env:\n      ${variable}\n${steps}`);
  expect(ofTheJob).not.toContain(ofTheStep);
  expect(ciShardFindings(ofTheJob)).toEqual([]);
  const overridden = ofTheJob.replace(steps, `${steps}        env:\n          SHARD: 1/2\n`);
  expect(ciShardFindings(overridden)).toContainEqual(expect.stringContaining("the leg's own"));
  const unsharded = ofTheJob.replace(' --shard="$SHARD"', "");
  expect(ciShardFindings(unsharded)).toContainEqual(expect.stringContaining("no step of `parts` passes"));
});

test("label syntax does not change per-platform holes, even with an unlabelled leg", () => {
  const matrix = `        os: [ubuntu-latest, macos-latest]
        part: [static, 1/2, 2/2]
        exclude:
          - os: ubuntu-latest
            part: 2/2
          - os: macos-latest
            part: 1/2
        include:
          - part: lint`;
  for (const runsOn of [ONE_LABEL, A_LABEL_MAPPING, A_BRACKET_READ]) {
    const findings = ciShardFindings(workflowWith(matrix, THE_LEG_S_PART, runsOn));
    expect(
      findings.some((finding) => finding.includes("ubuntu-latest") && finding.includes("2/2")),
      runsOn,
    ).toBe(true);
    expect(
      findings.some((finding) => finding.includes("macos-latest") && finding.includes("1/2")),
      runsOn,
    ).toBe(true);
  }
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

test("a complete shard set still rejects extra zero or past-the-end positions", () => {
  for (const extra of ["0/4", "5/4"]) {
    const matrix = perPlatform({ "macos-latest": ["static", "1/4", "2/4", "3/4", "4/4", extra] });
    const findings = ciShardFindings(workflowWith(matrix));
    expect(
      findings.some((finding) => finding.includes(extra) && finding.includes("no shard of 4")),
      extra,
    ).toBe(true);
    expect(findings.some((finding) => finding.includes("not run"))).toBe(false);
  }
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

test("a matrix needs a consumer of its result, in the step or its condition", () => {
  const workflow = workflowWith(bothPlatforms(["static", "1/2", "2/2"]));
  const check = `          RESULT: ${expression("needs.parts.result")}\n        run: test "$RESULT" = success`;
  const blind = workflow.replace(check, "        run: echo done");
  expect(ciShardFindings(blind)).toEqual([
    "`check` needs `parts` but no step of it reads `needs.parts.result`",
  ]);
  const inCondition = workflow.replace(
    check,
    `        if: ${expression("needs.parts.result == 'success'")}\n        run: echo done`,
  );
  expect(ciShardFindings(inCondition)).toEqual([]);

  expect(ciShardFindings(workflow.slice(0, workflow.indexOf("  check:")))).toEqual([
    "no job needs `parts`, so nothing reads whether its jobs passed",
  ]);
});

test("a workflow that is not YAML is reported rather than thrown", () => {
  const findings = ciShardFindings("jobs:\n  parts:\n   - [unclosed\n");
  expect(findings).toHaveLength(1);
  expect(findings[0]).toContain("not readable as YAML");
});
