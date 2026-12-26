// Run the files named, as check-changed.ts does. With none named, run every fast behavior case, as CI does while its
// shards exercise the full suite on both platforms.
// A fixed sample keeps the three generated models cheap without filtering out their pinned counterexamples.
import { TEMP_FOLDER } from "./environment.ts";
import { testCommand, testReportVerdict } from "./test-command.ts";

const SEED = "20261221";
const DRAWS = "50";
const MODELS = ["ACP_MODEL", "ACP_QUIET", "ACP_BACKGROUND_MODEL"];

/** Never turn a fresh sample into a replay of one shrunk failure inherited from the caller. */
function sampleEnvironment(): Record<string, string | undefined> {
  const inherited = Object.entries(Bun.env).filter(([name]) => name !== "ACP_MODEL_PATH");
  const sample = MODELS.flatMap((model) => [
    [`${model}_SEED`, SEED],
    [`${model}_RUNS`, DRAWS],
  ]);
  return Object.fromEntries([...inherited, ...sample]);
}

const selected = Bun.argv.slice(2);
const report = `${TEMP_FOLDER}/seatd-review-${crypto.randomUUID()}.xml`;
const skippedSuites: string[] = [];
if (selected.length === 0) {
  skippedSuites.push(
    "--path-ignore-patterns=**/*.integration.test.ts",
    "--path-ignore-patterns=**/*.e2e.test.ts",
  );
}
const child = Bun.spawn(
  [
    ...testCommand(report),
    "--no-env-file",
    ...skippedSuites,
    ...selected.map((path) => `./${path}`),
  ],
  { env: sampleEnvironment(), stdout: "pipe", stderr: "pipe" },
);
const [out, err, exit]: [string, string, number] = await Promise.all([
  new Response(child.stdout).text(),
  new Response(child.stderr).text(),
  child.exited,
]);
const failure: string | undefined = await testReportVerdict(report, selected);
if (exit !== 0 || failure !== undefined) {
  console.error(out, err, failure ?? `bun test exited ${exit}`);
  process.exitCode = 1;
}
