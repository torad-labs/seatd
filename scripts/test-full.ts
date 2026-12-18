// `bun run test`: the whole suite as the check runs it (test-command.ts), with its output live, then the verdict the
// check would give on the JUnit report: a failed or a left-out test fails the run.

import { TEMP_FOLDER } from "./environment.ts";
import { testCommand, testReportVerdict } from "./test-command.ts";

const ROOT = Bun.fileURLToPath(new URL("..", import.meta.url));

/**
 * Builds the screen engine's library before the workers start, and says whether it is there to load. The integration
 * tests load it, and `bun scripts/build-native.ts` returns at once when it is current; left to the workers, a stale
 * library has each of them start cargo on the same target folder, where all but one block on cargo's lock and print
 * nothing while they wait. The check builds it for the same reason (check.ts).
 *
 * A failed build stops the run rather than being left to the tests. A Rust change that does not compile leaves the
 * library it built last time in place, which rio-screen-library.ts loads without complaint, so the screen engine's
 * tests would pass against the old code while every worker that reaches build.ts found the library stale and started
 * cargo again -- the very race this build is here to prevent, now with a compile error at the end of each wait. The
 * run would go red after its full length and point at the journeys rather than at the build.
 */
async function buildLibrary(): Promise<boolean> {
  if (!(await Bun.file(`${ROOT}packages/screen-engine/native/Cargo.toml`).exists())) {
    return true;
  }
  const build = Bun.spawn(["bun", "scripts/build-native.ts"], {
    cwd: ROOT,
    stdout: "inherit",
    stderr: "inherit",
  });
  if ((await build.exited) === 0) {
    return true;
  }
  console.log(
    "\nthe screen engine's library did not build, so the tests would run against the last one that did",
  );
  return false;
}

async function runSuite(): Promise<boolean> {
  const report = `${TEMP_FOLDER}/seatd-tests-${crypto.randomUUID()}.xml`;
  if (!(await buildLibrary())) {
    return false;
  }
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
