// What a run of the Desktop Stop product check proved, read from the JUnit report `bun test` wrote for it. The
// release runs the check against the `seatd-pipe` it is about to ship (`scripts/product-check.ts`), and a green
// `bun test` is not that proof by itself: it exits 0 when a file is missing from the run, when a scenario is skipped
// or marked todo, and when no launcher was named so that each file built one of its own and checked that instead.

import {
  describeFailed,
  describeSkipped,
  failedTests,
  reportedTests,
  skippedTests,
} from "./skipped-tests.ts";

/** The files of the product check (`CONTRIBUTING.md`, "Tests"), from the repository's root. */
export const PRODUCT_FILES: readonly string[] = [
  "apps/pipe/src/acp/acp-stop-product.integration.test.ts",
  "apps/pipe/src/acp/acp-stop-product-rows.integration.test.ts",
  "apps/pipe/src/acp/acp-stop-product-session.integration.test.ts",
  "apps/pipe/src/acp/acp-stop-product-connection.integration.test.ts",
  "apps/pipe/src/acp/acp-stop-product-subagent.integration.test.ts",
];

/** How many scenarios those files hold. A scenario added or removed changes this number with it. */
export const PRODUCT_SCENARIOS = 27;

/** Where the launcher under test is named (`_acp-product-build.adapter.ts`). */
export const PIPE_UNDER_TEST = "SEATD_PIPE_UNDER_TEST";

/** What must hold before the check runs: the launcher that ships is named, and every file of the check is there. */
export function productPreconditionFaults(given: {
  /** The value of `SEATD_PIPE_UNDER_TEST`. */
  readonly launcher: string | undefined;
  readonly isLauncherThere: boolean;
  /** The files of the check that are not on disk. */
  readonly missingFiles: readonly string[];
}): readonly string[] {
  const faults: string[] = [];
  if (given.launcher === undefined || given.launcher.trim() === "") {
    faults.push(
      `${PIPE_UNDER_TEST} names no launcher: each file would build one of its own and check that, not the one that ships`,
    );
  } else if (!given.isLauncherThere) {
    faults.push(`${PIPE_UNDER_TEST} names ${given.launcher}, which is not there`);
  }
  for (const file of given.missingFiles) {
    faults.push(`${file} is missing: the product check would run without it`);
  }
  return faults;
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
