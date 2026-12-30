// The release check: report independent failures together, without running tests against a stale library.
// Runs on the Bun .tool-versions pins and refuses any other, as the build does, since a pass on another Bun says
// nothing of the one seatd ships with. Every bun it starts is the one running it. Each tool runs as
// `bun --bun x --no-install <tool>`, the project's runner, so a package's node shebang runs on Bun, and a tool
// node_modules lacks fails rather than being fetched unpinned.
// See CONTRIBUTING.md.

import { isOnPinnedBun, RUNNING_BUN, UNPINNED_EXIT } from "./bun-pin.ts";
import { TEMP_FOLDER, withFolderFirstOnPath, withVariable } from "./environment.ts";
import { folderOf } from "./folder-path.ts";
import { staticStepsAtOnceOn } from "./host-sizing.ts";
import { testCommand, testReportVerdict } from "./test-command.ts";
import { BIOME_FLAGS, toolCommand } from "./tool-command.ts";

interface Step {
  readonly name: string;
  readonly command: readonly string[];
  /** Run after the command, whatever its exit: why the step failed although the command exited 0. */
  afterwards?(): Promise<string | undefined>;
}

const root = Bun.fileURLToPath(new URL("..", import.meta.url));

if (!(await isOnPinnedBun(root, "check", Bun.argv.slice(2)))) {
  process.exit(UNPINNED_EXIT);
}

// ast-grep's postinstall needs node, which Bun blocks; the package then prints these lines at each run. The
// pre-commit hook drops the same lines, from the same file. Each is dropped only as a whole line, so a line that only
// holds its words, as an error naming the postinstall, is kept, and a blank line in the file drops no line.
const noise: string = await Bun.file(`${root}scripts/postinstall-noise.txt`).text();
const noiseLines: readonly string[] = noise.split("\n").filter((line) => line.trim() !== "");

const MS_PER_SECOND = 1000;
const BYTES_PER_MIB = 1_048_576;
/** What each step runs in: the Bun running the check comes first on PATH, so every bun a step starts is that one. */
const STEP_ENV = withVariable(withFolderFirstOnPath(process.env, folderOf(RUNNING_BUN)), ["NO_COLOR", "1"]);

// The tools come from node_modules, and a fresh checkout has none.
// Installing first keeps Bun from auto-installing underneath a tool that is already running.
const install: Step = {
  name: "install",
  command: ["bun", "install", "--frozen-lockfile", "--ignore-scripts"],
};

// The build of the native library comes before every worker that loads it.
const independent: readonly Step[] = [
  { name: "build-native", command: ["bun", "scripts/build-native.ts"] },
  { name: "biome", command: toolCommand("biome", ...BIOME_FLAGS, ".") },
  {
    name: "dependency-cruiser",
    command: toolCommand("depcruise", "--config", ".dependency-cruiser.mjs", "apps", "packages", "scripts"),
  },
  { name: "knip", command: toolCommand("knip") },
  { name: "pipe ownership", command: ["bun", "scripts/pipe-ownership-check.ts"] },
  { name: "ci shards", command: ["bun", "scripts/ci-shards-check.ts"] },
  { name: "tests that catch nothing, dead ends", command: ["bun", "scripts/worth-check.ts"] },
  { name: "ast-grep", command: toolCommand("ast-grep", "scan", "apps", "packages", "scripts") },
  // One program types every workspace and scripts/, since they share tsconfig.base.json's settings. The packages
  // alone add isolatedDeclarations, which reports what the shared program cannot, so they are a second program.
  {
    name: "tsc, every app, package and script",
    command: toolCommand("tsc", "--noEmit", "-p", "tsconfig.json"),
  },
  {
    name: "tsc, the packages' isolated declarations",
    command: toolCommand("tsc", "--noEmit", "-p", "packages/tsconfig.json"),
  },
];

const testReport = `${TEMP_FOLDER}/seatd-check-tests-${crypto.randomUUID()}.xml`;
const testsThenParity: readonly Step[] = [
  {
    name: "bun test",
    command: testCommand(testReport),
    afterwards: (): Promise<string | undefined> => testReportVerdict(testReport),
  },
  { name: "parity", command: ["bun", "scripts/parity.ts"] },
];

const clean = (text: string): string =>
  text
    .split("\n")
    .filter((line) => !noiseLines.includes(line))
    .join("\n")
    .trim();

/**
 * The most memory the step's largest process held, from the kernel's account of the step's command and every process
 * under it that it waited for: what the heaviest unit of the step weighs, beside its seconds, on every run. Processes
 * running at once are not summed.
 */
const largestProcessOf = (usage: Bun.ResourceUsage | undefined): string => {
  const bytes = usage?.maxRSS;
  if (bytes === undefined || !Number.isFinite(bytes)) {
    return "";
  }
  return `  ${Math.round(bytes / BYTES_PER_MIB)}MiB`;
};

/** Runs one step, printing its result, and answers its name when it failed. */
async function runStep(step: Step): Promise<string | undefined> {
  const started = performance.now();
  const run = Bun.spawn([...step.command], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
    env: STEP_ENV,
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(run.stdout).text(),
    new Response(run.stderr).text(),
    run.exited,
  ]);
  const output = clean(`${stdout}\n${stderr}`);
  const leftOver = await step.afterwards?.();
  const took = `${Math.round((performance.now() - started) / MS_PER_SECOND)}s${largestProcessOf(run.resourceUsage())}`;
  if (exitCode === 0 && leftOver === undefined) {
    console.log(`ok    ${step.name}  ${took}`);
    return undefined;
  }
  // Both are printed when both failed, so neither the command's findings nor the step's reason is lost.
  const reasons: string[] = [];
  if (exitCode !== 0) {
    reasons.push(output);
  }
  // A signal comes from outside the command, as the out-of-memory killer's, so the step names it beside its output.
  if (run.signalCode !== null) {
    reasons.push(`the command was ended by ${String(run.signalCode)}`);
  }
  if (leftOver !== undefined) {
    reasons.push(leftOver);
  }
  console.log(`FAIL  ${step.name}  ${took}\n${reasons.join("\n")}\n`);
  return step.name;
}

/**
 * Runs the steps, `width` at a time, and answers the name of each that failed, in the steps' order. A step's result
 * is printed whole when it finishes, so steps running together never mix their lines.
 */
async function runSteps(steps: readonly Step[], width: number): Promise<(string | undefined)[]> {
  const failures: (string | undefined)[] = [];
  const waiting = steps.entries();
  const worker = async (): Promise<void> => {
    for (const [index, step] of waiting) {
      failures[index] = await runStep(step);
    }
  };
  await Promise.all(Array.from({ length: Math.min(width, steps.length) }, worker));
  return failures;
}

// A broken install invalidates the tools. A broken build invalidates both the tests and parity, but not lint.
const failed: string[] = [];
const installFailure: string | undefined = await runStep(install);
if (installFailure === undefined) {
  const findings = await runSteps(independent, staticStepsAtOnceOn(navigator.hardwareConcurrency));
  failed.push(...findings.filter((name) => name !== undefined));
  if (failed.includes("build-native")) {
    console.error("Not running tests or parity against a missing or stale screen library.");
  } else {
    const results = await runSteps(testsThenParity, 1);
    failed.push(...results.filter((name) => name !== undefined));
  }
} else {
  failed.push(installFailure);
}

if (failed.length === 0) {
  console.log("\ncheck passed");
} else {
  console.log(`\ncheck failed: ${failed.join(", ")}`);
  process.exitCode = 1;
}
