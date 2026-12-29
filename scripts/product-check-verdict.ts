// What a run of the Desktop Stop and Gemini delivery product check proved, read from the JUnit report `bun test` wrote for it. The
// release runs the check against each form of `seatd-pipe` it is about to ship (`scripts/product-check.ts`), and a
// green `bun test` is not that proof by itself: it exits 0 when a file is missing from the run, when a scenario is
// skipped or marked todo, and when no launcher was named so that each file built one of its own and checked that
// instead.

import { SEATD_VARIABLE } from "../packages/protocol/src/seatd-variables.ts";
import {
  describeFailed,
  describeSkipped,
  failedTests,
  reportedTests,
  skippedTests,
} from "./skipped-tests.ts";

const FORM_ARGUMENT = /^(?<label>[a-z][a-z0-9-]*)=(?<launcher>.*)$/u;

/** The form one argument names, or what is wrong with it beside the forms named before it. */
function namedForm(arg: string, earlier: readonly ProductForm[]): ProductForm | string {
  const named = FORM_ARGUMENT.exec(arg)?.groups;
  const label = named?.label;
  const launcher = named?.launcher;
  if (label === undefined || launcher === undefined) {
    return `${JSON.stringify(arg)} names no form: a form is <label>=<path of its seatd-pipe>`;
  }
  if (earlier.some((form) => form.label === label)) {
    return `the form ${label} is named twice`;
  }
  // A form with no launcher is kept, so that it is said under its own label that it names none.
  const twin = earlier.find((form) => form.launcher === launcher && launcher.trim() !== "");
  if (twin !== undefined) {
    return `the forms ${twin.label} and ${label} name one launcher, ${launcher}: it would be checked twice and the other form not at all`;
  }
  return { label, launcher };
}

/** The files of the product check (`CONTRIBUTING.md`, "Tests"), from the repository's root. */
export const PRODUCT_FILES: readonly string[] = [
  "apps/pipe/src/acp/acp-stop-product.integration.test.ts",
  "apps/pipe/src/acp/acp-stop-product-rows.integration.test.ts",
  "apps/pipe/src/acp/acp-stop-product-session.integration.test.ts",
  "apps/pipe/src/acp/acp-stop-product-connection.integration.test.ts",
  "apps/pipe/src/acp/acp-stop-product-subagent.integration.test.ts",
  "apps/pipe/src/acp/acp-desktop-gemini-transport.integration.test.ts",
];

/** How many scenarios those files hold. A scenario added or removed changes this number with it. */
export const PRODUCT_SCENARIOS = 45;

/** Where a scenario reads the launcher under test from (`_acp-product-build.adapter.ts`). */
export const PIPE_UNDER_TEST: string = SEATD_VARIABLE.pipeUnderTest.current;

/**
 * One form `seatd-pipe` ships in, as the check's caller names it: a release's slim archive holds the program as a
 * file of its own, and its full archive holds a symlink of that name to the multi-call `seatd`, which starts its
 * translator and its launch hook again by another path (`pipe-self.adapter.ts`).
 */
export interface ProductForm {
  /** What the caller calls the form; every line the check prints about it begins with this. */
  readonly label: string;
  /** The path of that form's `seatd-pipe`, as it was unpacked. */
  readonly launcher: string;
}

/** The forms the check's arguments name, `<label>=<launcher>` each, and what is wrong with the naming. */
export function productFormsOf(args: readonly string[]): {
  readonly forms: readonly ProductForm[];
  readonly faults: readonly string[];
} {
  const forms: ProductForm[] = [];
  const faults: string[] = [];
  for (const arg of args) {
    const named = namedForm(arg, forms);
    if (typeof named === "string") {
      faults.push(named);
    } else {
      forms.push(named);
    }
  }
  if (args.length === 0) {
    faults.push(
      "no form of the launcher is named: each file would build a launcher of its own and check that, not one that ships",
    );
  }
  return { forms, faults };
}

/** What must hold before a form is checked: its launcher is named and there, and every file of the check is. */
export function productPreconditionFaults(given: {
  /** The path the form names as its launcher. */
  readonly launcher: string;
  readonly isLauncherThere: boolean;
  /** The files of the check that are not on disk. */
  readonly missingFiles: readonly string[];
}): readonly string[] {
  const faults: string[] = [];
  if (given.launcher.trim() === "") {
    faults.push(
      "it names no launcher: each file would build one of its own and check that, not the one that ships",
    );
  } else if (!given.isLauncherThere) {
    faults.push(`its launcher ${given.launcher} is not there`);
  }
  for (const file of given.missingFiles) {
    faults.push(`${file} is missing: the product check would run without it`);
  }
  return faults;
}

/** How a run's scenarios came out, for the one line the check prints of a form. */
export function productRunTotals(report: string): string {
  const ran = reportedTests(report).length;
  const failed = failedTests(report).length;
  const skipped = skippedTests(report).length;
  return `${ran} scenarios: ${ran - failed - skipped} passed, ${failed} failed, ${skipped} left out`;
}

/** What the run left unproved, one line each; nothing when every scenario ran and passed. */
export function productRunFaults(report: string): readonly string[] {
  const faults: string[] = [];
  const reported = reportedTests(report);
  for (const file of PRODUCT_FILES) {
    if (!reported.some((test) => test.file.endsWith(file))) {
      faults.push(`no scenario of ${file} ran`);
    }
  }
  if (reported.length !== PRODUCT_SCENARIOS) {
    faults.push(`${reported.length} scenario(s) ran, where the product check has ${PRODUCT_SCENARIOS}`);
  }
  const skipped = skippedTests(report);
  if (skipped.length > 0) {
    faults.push(`${skipped.length} scenario(s) were left out:\n${describeSkipped(skipped)}`);
  }
  const failed = failedTests(report);
  if (failed.length > 0) {
    faults.push(`${failed.length} scenario(s) failed:\n${describeFailed(failed)}`);
  }
  return faults;
}
