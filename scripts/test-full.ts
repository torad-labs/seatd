// `bun run test`: the whole suite as the check runs it (test-command.ts), with its output live, then the verdict the
// check would give on the JUnit report: a failed or a left-out test fails the run.

import { TEMP_FOLDER } from "./environment.ts";
import { testCommand, testReportVerdict } from "./test-command.ts";

const ROOT = Bun.fileURLToPath(new URL("..", import.meta.url));

/**
 * The screen engine's library, built before the workers start. The integration tests load it, and `bun scripts/
 * build-native.ts` returns at once when it is current; left to the workers, a stale library has each of them start
 * cargo on the same target folder, where all but one block on cargo's lock and print nothing while they wait. The
 * check builds it for the same reason (check.ts). A build that fails is left to the tests to report: they say which
 * of them could not load the library, where an exit code here would only say that something did not compile.
 */
async function buildLibrary(): Promise<void> {
  if (!(await Bun.file(`${ROOT}packages/screen-engine/native/Cargo.toml`).exists())) {
    return;
  }
  const build = Bun.spawn(["bun", "scripts/build-native.ts"], {
    cwd: ROOT,
    stdout: "inherit",
    stderr: "inherit",
  });
  await build.exited;
}

async function runSuite(): Promise<boolean> {
  const report = `${TEMP_FOLDER}/seatd-tests-${crypto.randomUUID()}.xml`;
  await buildLibrary();
  const run = Bun.spawn([...testCommand(report)], {
    cwd: ROOT,
    stdout: "inherit",
    stderr: "inherit",
  });
  const exitCode = await run.exited;
  const verdict = await testReportVerdict(report);
  if (verdict !== undefined) {
    console.log(`\n${verdict}`);
  }
  return exitCode === 0 && verdict === undefined;
}

if (!(await runSuite())) {
  process.exitCode = 1;
}
