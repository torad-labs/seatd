// CI's fast pass over every unit test, while its shards exercise the full suite on both platforms.
import { TEMP_FOLDER } from "./environment.ts";
import { sampleEnvironment } from "./model-sample.ts";
import { testCommand, testReportVerdict } from "./test-command.ts";

const report = `${TEMP_FOLDER}/seatd-review-${crypto.randomUUID()}.xml`;
const child = Bun.spawn(
  [
    ...testCommand(report),
    "--no-env-file",
    "--path-ignore-patterns=**/*.integration.test.ts",
    "--path-ignore-patterns=**/*.e2e.test.ts",
  ],
  { env: sampleEnvironment(Bun.env), stdout: "pipe", stderr: "pipe" },
);
const [out, err, exit]: [string, string, number] = await Promise.all([
  new Response(child.stdout).text(),
  new Response(child.stderr).text(),
  child.exited,
]);
const failure: string | undefined = await testReportVerdict(report);
if (exit !== 0 || failure !== undefined) {
  console.error(out, err, failure ?? `bun test exited ${exit}`);
  process.exitCode = 1;
}
