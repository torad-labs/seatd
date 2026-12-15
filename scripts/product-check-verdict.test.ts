import { expect, test } from "bun:test";
import {
  PRODUCT_FILES,
  PRODUCT_SCENARIOS,
  productPreconditionFaults,
  productRunFaults,
} from "./product-check-verdict.ts";

/*
 * What a release may conclude from a run of the Desktop Stop product check. A green `bun test` that ran fewer
 * scenarios, skipped one, or checked a launcher it built itself would ship a `seatd-pipe` nothing had checked.
 */

/** One test case as `bun test --reporter=junit` writes it. */
function testCase(file: string, name: string, body = ""): string {
  const opening = `<testcase name="${name}" classname="" time="0.1" file="${file}" line="1" assertions="1"`;
  if (body === "") {
    return `${opening} />`;
  }
  return `${opening}>${body}</testcase>`;
}

/** A report of the whole check, each of its scenarios passing, but for the bodies given by scenario number. */
function reportOf(bodies: ReadonlyMap<number, string> = new Map(), scenarios = PRODUCT_SCENARIOS): string {
  const cases: string[] = [];
  for (let index = 0; index < scenarios; index += 1) {
    const file = PRODUCT_FILES[index % PRODUCT_FILES.length] ?? "";
    cases.push(testCase(file, `scenario ${index}`, bodies.get(index)));
  }
  return `<testsuites><testsuite>${cases.join("")}</testsuite></testsuites>`;
}

/** The scenario a case marks as other than passed. */
const MARKED = 3;

const THERE = { launcher: "/proof/slim/seatd-pipe", isLauncherThere: true, missingFiles: [] };

test("a run of every scenario, all passing, against a launcher that is there leaves nothing unproved", () => {
  expect(productPreconditionFaults(THERE)).toEqual([]);
  expect(productRunFaults(reportOf())).toEqual([]);
});

test.each([undefined, "", "  "])(
  "a launcher named as %j is no launcher: the check would build its own",
  (launcher) => {
    expect(productPreconditionFaults({ ...THERE, launcher })).toEqual([
      expect.stringContaining("SEATD_PIPE_UNDER_TEST names no launcher"),
    ]);
  },
);

test("a launcher that is not there, and each file of the check that is missing, is said", () => {
  const [first, second] = PRODUCT_FILES;
  expect(
    productPreconditionFaults({
      ...THERE,
      isLauncherThere: false,
      missingFiles: [first ?? "", second ?? ""],
    }),
  ).toEqual([
    "SEATD_PIPE_UNDER_TEST names /proof/slim/seatd-pipe, which is not there",
    `${first} is missing: the product check would run without it`,
    `${second} is missing: the product check would run without it`,
  ]);
});

test.each([PRODUCT_SCENARIOS - 1, PRODUCT_SCENARIOS + 1, 0])(
  "a run of %d scenarios is not the product check",
  (ran) => {
    expect(productRunFaults(reportOf(new Map(), ran))).toContain(
      `${ran} scenario(s) ran, where the product check has ${PRODUCT_SCENARIOS}`,
    );
  },
);

test("a file of the check that no scenario ran from is said, though the count is right", () => {
  const [absent] = PRODUCT_FILES;
  const cases: string[] = [];
  for (let index = 0; index < PRODUCT_SCENARIOS; index += 1) {
    cases.push(testCase(PRODUCT_FILES[1] ?? "", `scenario ${index}`));
  }
  const faults = productRunFaults(`<testsuites>${cases.join("")}</testsuites>`);
  expect(faults).toContain(`no scenario of ${absent} ran`);
});

test.each([
  { label: "skipped", body: "<skipped />", said: "1 scenario(s) were left out" },
  { label: "marked todo", body: '<skipped message="TODO" />', said: "1 scenario(s) were left out" },
  {
    label: "failed",
    body: '<failure message="expected 1" type="AssertionError">at x</failure>',
    said: "1 scenario(s) failed",
  },
])("a scenario $label fails the check, though every scenario is in the report", ({ body, said }) => {
  const faults = productRunFaults(reportOf(new Map([[MARKED, body]])));
  expect(faults).toHaveLength(1);
  expect(faults[0]).toStartWith(said);
  expect(faults[0]).toContain(`scenario ${MARKED}`);
});
