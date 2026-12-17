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
 * What a release may conclude from a run of the Desktop Stop product check. A green `bun test` that ran fewer
 * scenarios, skipped one, or checked a launcher it built itself would ship a `seatd-pipe` nothing had checked, and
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

test("each form a release ships is checked under its own label, in the order named", () => {
  expect(productFormsOf([`slim=${SLIM}`, `full=${FULL}`])).toEqual({
    forms: [
      { label: "slim", launcher: SLIM },
      { label: "full", launcher: FULL },
    ],
    faults: [],
  });
});

test("a path holding an equals sign is the launcher's whole path", () => {
  expect(productFormsOf(["slim=/proof/a=b/seatd-pipe"]).forms).toEqual([
    { label: "slim", launcher: "/proof/a=b/seatd-pipe" },
  ]);
});

test("no form named is no check: the scenarios would build a launcher of their own", () => {
  expect(productFormsOf([])).toEqual({
    forms: [],
    faults: [expect.stringContaining("no form of the launcher is named")],
  });
});

test.each([SLIM, "=slim", "Slim=/proof/slim/seatd-pipe", ""])("%j names no form", (arg) => {
  expect(productFormsOf([arg])).toEqual({ forms: [], faults: [expect.stringContaining("names no form")] });
});

test("two forms naming one launcher would check one program twice and the other not at all", () => {
  const { faults } = productFormsOf([`slim=${SLIM}`, `full=${SLIM}`]);
  expect(faults).toEqual([expect.stringContaining("the forms slim and full name one launcher")]);
});

test("a form named twice is said", () => {
  expect(productFormsOf([`slim=${SLIM}`, `slim=${FULL}`]).faults).toEqual(["the form slim is named twice"]);
});

test.each(["", "  "])("a form whose launcher is %j is kept and names no launcher", (launcher) => {
  const named = productFormsOf([`slim=${launcher}`, `full=${launcher}`]);
  expect(named.faults).toEqual([]);
  expect(named.forms).toHaveLength(2);
  expect(productPreconditionFaults({ ...THERE, launcher, isLauncherThere: false })).toEqual([
    expect.stringContaining("it names no launcher"),
  ]);
});

test("a launcher that is not there, and each file of the check that is missing, is said", () => {
  const [first, second] = PRODUCT_FILES;
  expect(
    productPreconditionFaults({
      ...THERE,
      isLauncherThere: false,
      missingFiles: [first ?? "", second ?? ""],
    }),
  ).toEqual([
    `its launcher ${SLIM} is not there`,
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
