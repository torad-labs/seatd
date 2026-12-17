// `bun run test`: the whole suite as the check runs it (test-command.ts), with its output live, then the verdict the
// check would give on the JUnit report: a failed or a left-out test fails the run.

import { TEMP_FOLDER } from "./environment.ts";
import { testCommand, testReportVerdict } from "./test-command.ts";

async function runSuite(): Promise<boolean> {
  const report = `${TEMP_FOLDER}/seatd-tests-${crypto.randomUUID()}.xml`;
  const run = Bun.spawn([...testCommand(report)], {
    cwd: Bun.fileURLToPath(new URL("..", import.meta.url)),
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
