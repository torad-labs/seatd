import { expect, test } from "bun:test";
import {
  PRODUCT_FILES,
  PRODUCT_SCENARIOS,
  productFormsOf,
  productPreconditionFaults,
  productRunFaults,
  productRunTotals,
} from "./product-check-verdict.ts";

/*
 * What a release may conclude from a run of the product check. A green `bun test` that ran fewer scenarios, skipped one, or checked a launcher it built itself would ship a `seatd-pipe` nothing had checked, and
 * so would a check of one of the two forms the launcher ships in under both their names.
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

const SLIM = "/proof/slim/seatd-pipe";
const FULL = "/proof/seatd-1.2.3-linux-x86_64/seatd-pipe";
const THERE: Parameters<typeof productPreconditionFaults>[0] = {
  launcher: SLIM,
  isLauncherThere: true,
  missingFiles: [],
};

test("a run of every scenario, all passing, against a launcher that is there leaves nothing unproved", () => {
  expect(productPreconditionFaults(THERE)).toEqual([]);
  expect(productRunFaults(reportOf())).toEqual([]);
});

test("launcher labels and paths are independently unique; embedded equals signs belong to the path", () => {
  const pathWithEquals = "/proof/a=b/seatd-pipe";
  expect(productFormsOf([`slim=${pathWithEquals}`, `full=${FULL}`])).toEqual({
    forms: [
      { label: "slim", launcher: pathWithEquals },
      { label: "full", launcher: FULL },
    ],
    faults: [],
  });
  const { faults } = productFormsOf([`slim=${SLIM}`, `full=${SLIM}`]);
  expect(faults).toEqual([expect.stringContaining("the forms slim and full name one launcher")]);
  expect(productFormsOf([`slim=${SLIM}`, `slim=${FULL}`]).faults).toEqual(["the form slim is named twice"]);
});

test("missing and malformed forms are parse failures, unlike a named form with a blank launcher", () => {
  expect(productFormsOf([])).toEqual({
    forms: [],
    faults: [expect.stringContaining("no form of the launcher is named")],
  });
  for (const arg of [SLIM, "=slim", "Slim=/proof/slim/seatd-pipe", ""]) {
    expect(productFormsOf([arg]), arg).toEqual({
      forms: [],
      faults: [expect.stringContaining("names no form")],
    });
  }
  for (const launcher of ["", "  "]) {
    const named = productFormsOf([`slim=${launcher}`, `full=${launcher}`]);
    expect(named.faults).toEqual([]);
    expect(named.forms).toHaveLength(2);
    expect(productPreconditionFaults({ ...THERE, launcher, isLauncherThere: false })).toEqual([
      expect.stringContaining("it names no launcher"),
    ]);
  }
});

test("a launcher that is not there, and each file of the check that is missing, is said", () => {
  const [first] = PRODUCT_FILES;
  const second = "apps/pipe/src/another.integration.test.ts";
  expect(
    productPreconditionFaults({
      ...THERE,
      isLauncherThere: false,
      missingFiles: [first ?? "", second],
    }),
  ).toEqual([
    `its launcher ${SLIM} is not there`,
    `${first} is missing: the product check would run without it`,
    `${second} is missing: the product check would run without it`,
  ]);
});

test("a full scenario count is necessary but cannot hide a missing product file", () => {
  for (const ran of [0, PRODUCT_SCENARIOS - 1, PRODUCT_SCENARIOS + 1]) {
    expect(productRunFaults(reportOf(new Map(), ran))).toContain(
      `${ran} scenario(s) ran, where the product check has ${PRODUCT_SCENARIOS}`,
    );
  }
  const [absent] = PRODUCT_FILES;
  const cases: string[] = [];
  for (let index = 0; index < PRODUCT_SCENARIOS; index += 1) {
    cases.push(testCase("apps/pipe/src/another.integration.test.ts", `scenario ${index}`));
  }
  const faults = productRunFaults(`<testsuites>${cases.join("")}</testsuites>`);
  expect(faults).toContain(`no scenario of ${absent} ran`);
});

const unsuccessful = [
  { label: "skipped", body: "<skipped />", said: "1 scenario(s) were left out" },
  { label: "marked todo", body: '<skipped message="TODO" />', said: "1 scenario(s) were left out" },
  {
    label: "failed",
    body: '<failure message="expected 1" type="AssertionError">at x</failure>',
    said: "1 scenario(s) failed",
  },
] as const;

test("each unfinished or failed scenario identifies itself and changes the corresponding total", () => {
  for (const { label, body, said } of unsuccessful) {
    const report = reportOf(new Map([[MARKED, body]]));
    const faults = productRunFaults(report);
    expect(faults, label).toHaveLength(1);
    expect(faults[0], label).toStartWith(said);
    expect(faults[0], label).toContain(`scenario ${MARKED}`);
    expect(productRunTotals(report), label).toContain(`${PRODUCT_SCENARIOS - 1} passed`);
  }
});

test("a form's totals count its scenarios, and how many passed, failed and were left out", () => {
  expect(productRunTotals(reportOf())).toBe(
    `${PRODUCT_SCENARIOS} scenarios: ${PRODUCT_SCENARIOS} passed, 0 failed, 0 left out`,
  );
  const marked = new Map([
    [MARKED, '<failure message="expected 1" type="AssertionError">at x</failure>'],
    [MARKED + 1, "<skipped />"],
  ]);
  expect(productRunTotals(reportOf(marked))).toBe(
    `${PRODUCT_SCENARIOS} scenarios: ${PRODUCT_SCENARIOS - 2} passed, 1 failed, 1 left out`,
  );
});
