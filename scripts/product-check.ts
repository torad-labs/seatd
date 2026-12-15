// Runs the Desktop Stop product check against a built `seatd-pipe`, for the release workflow
// (`.github/workflows/release.yml`): `SEATD_PIPE_UNDER_TEST=<path> bun scripts/product-check.ts`. It runs with the
// Bun that runs this script, so the release's pinned Bun is the one the scenarios run on. It fails unless the
// launcher named is there, every file of the check is, and exactly the check's scenarios ran, all passing and none
// skipped (`scripts/product-check-verdict.ts`).

import {
  PIPE_UNDER_TEST,
  PRODUCT_FILES,
  PRODUCT_SCENARIOS,
  productPreconditionFaults,
  productRunFaults,
} from "./product-check-verdict.ts";

const EXIT_OK = 0;
const EXIT_REFUSED = 1;

function refused(faults: readonly string[]): number {
  console.error(`the product check proved nothing:\n${faults.map((fault) => `  ${fault}`).join("\n")}`);
  return EXIT_REFUSED;
}

async function missingOf(files: readonly string[]): Promise<readonly string[]> {
  const found = await Promise.all(files.map((file) => Bun.file(file).exists()));
  return files.filter((_file, index) => found[index] !== true);
}

async function main(): Promise<number> {
  const launcher = Bun.env[PIPE_UNDER_TEST];
  const before = productPreconditionFaults({
    launcher,
    isLauncherThere: launcher !== undefined && (await Bun.file(launcher).exists()),
    missingFiles: await missingOf(PRODUCT_FILES),
  });
  if (before.length > 0) {
    return refused(before);
  }
  const report = `${Bun.env.RUNNER_TEMP ?? Bun.env.TMPDIR ?? "/tmp"}/seatd-product-check-${crypto.randomUUID()}.xml`;
  const run = Bun.spawn(
    [process.execPath, "test", "--reporter=junit", `--reporter-outfile=${report}`, ...PRODUCT_FILES],
    { stdin: "ignore", stdout: "inherit", stderr: "inherit" },
  );
  const status = await run.exited;
  const written = Bun.file(report);
  if (!(await written.exists())) {
    return refused([`bun test exited ${status} and wrote no report`]);
  }
  const after = productRunFaults(await written.text());
  await written.delete();
  if (after.length > 0) {
    return refused(after);
  }
  if (status !== 0) {
    return refused([`bun test exited ${status}`]);
  }
  console.log(`the product check passed: ${PRODUCT_SCENARIOS} scenarios against ${launcher}`);
  return EXIT_OK;
}

process.exitCode = await main();
