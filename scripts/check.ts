// The release check: report independent failures together, without running tests against a stale library.
// Biome alone runs on what changed against main and what imports it, or on the whole tree when a change can move
// what every file is held to (lint-scope.ts).
// Runs on the Bun .tool-versions pins and refuses any other, as the build does, since a pass on another Bun says
// nothing of the one seatd ships with. Every bun it starts is the one running it. Each tool runs as
// `bun --bun x --no-install <tool>`, the project's runner, so a package's node shebang runs on Bun, and a tool
// node_modules lacks fails rather than being fetched unpinned.
// See CONTRIBUTING.md.

import { isOnPinnedBun, RUNNING_BUN, UNPINNED_EXIT } from "./bun-pin.ts";
import { TEMP_FOLDER, withFolderFirstOnPath, withVariable } from "./environment.ts";
import { staticStepsAtOnceOn } from "./host-sizing.ts";
import { BIOME_FLAGS, noneLinted } from "./lint-scope/biome-run.ts";
import { drawnScope } from "./lint-scope/drawn-scope.ts";
import { folderOf } from "./lint-scope/tree-texts.ts";
import { affectedPlan } from "./review-scope.ts";
import { testCommand, testReportVerdict } from "./test-command.ts";
import { toolCommand } from "./tool-command.ts";

interface Step {
  readonly name: string;
  readonly command: readonly string[];
  /** Run after the command, whatever its exit: why the step failed although the command exited 0. */
  afterwards?(): Promise<string | undefined>;
  /** Read once the command exits 0: the step to run in its place, when what the command printed says it checked nothing. */
  replacedBy?(output: string): Step | undefined;
}

/** A step, or the plan of one whose command is known only once the steps before it have run. */
type StepPlan = Step | (() => Promise<Step>);

const root = Bun.fileURLToPath(new URL("..", import.meta.url));
const isPreReview = Bun.argv.includes("--pre-review");

if (!(await isOnPinnedBun(root, "check", Bun.argv.slice(2)))) {
  process.exit(UNPINNED_EXIT);
}

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return undefined;
}

// ast-grep's postinstall needs node, which Bun blocks; the package then prints these lines at each run. The
// pre-commit hook drops the same lines, from the same file. Each is dropped only as a whole line, so a line that only
// holds its words, as an error naming the postinstall, is kept, and a blank line in the file drops no line. A file
// that cannot be read drops no line, as in the hook, so every step still runs and nothing a tool prints is lost.
async function readNoiseLines(): Promise<string[]> {
  let text: string;
  try {
    text = await Bun.file(`${root}scripts/postinstall-noise.txt`).text();
  } catch (error) {
    if (errorCodeOf(error) !== "ENOENT") {
      console.error(`postinstall-noise.txt could not be read: ${String(error)}`);
    }
    return [];
  }
  return text.split("\n").filter((line) => line.trim() !== "");
}

const noiseLines: readonly string[] = await readNoiseLines();

/**
 * Past this many bytes of the Biome command and its environment, Biome lints the whole tree rather than take the
 * paths a change reaches on one command line. Linux gives a command's arguments and environment 2 MiB together, and
 * every path this tree holds comes to 57 KB today. Each argument and each variable is counted at its bytes, its NUL
 * and the 8 bytes of its pointer in that room.
 */
const ARGUMENT_BYTE_LIMIT = 1_048_576;
/** The bytes a pointer to one argument takes in a 64-bit process's argument room. */
const ARGUMENT_POINTER_BYTES = 8;
/** The NUL that ends each argument and each variable. */
const NUL_BYTES = 1;

function staticStepsAtOnce(): number {
  return staticStepsAtOnceOn(navigator.hardwareConcurrency);
}
const MS_PER_SECOND = 1000;
const BYTES_PER_MIB = 1_048_576;
/** What each step runs in: the Bun running the check comes first on PATH, so every bun a step starts is that one. */
const STEP_ENV = withVariable(withFolderFirstOnPath(process.env, folderOf(RUNNING_BUN)), ["NO_COLOR", "1"]);

/** The bytes `texts`, a command's arguments or its variables, take in a process's argument room. */
const roomOf = (texts: readonly string[]): number =>
  texts.reduce(
    (bytes, text) => bytes + new TextEncoder().encode(text).length + NUL_BYTES + ARGUMENT_POINTER_BYTES,
    0,
  );

/** Biome over the whole tree, under `name`. */
const wholeTree = (name: string): Step => ({ name, command: toolCommand("biome", ...BIOME_FLAGS, ".") });

/**
 * The Biome step, on what lint-scope.ts says a change reaches. It is planned after the install. A scope that
 * cannot be drawn is a broken script, so Biome lints the whole tree and the step fails, saying why.
 */
async function biomeStep(): Promise<Step> {
  const scope = await drawnScope(root, { env: STEP_ENV });
  if (scope.kind === "undrawn") {
    return {
      ...wholeTree("biome, the whole tree, since the lint scope could not be drawn"),
      afterwards: (): Promise<string> => Promise.resolve(scope.why),
    };
  }
  if (scope.kind === "whole") {
    return wholeTree(`biome, the whole tree: ${scope.why}`);
  }
  const command = toolCommand("biome", ...BIOME_FLAGS, "--", ...scope.paths);
  const variables = Object.entries(STEP_ENV).map(([name, value]) => `${name}=${value ?? ""}`);
  if (roomOf([...command, ...variables]) > ARGUMENT_BYTE_LIMIT) {
    return wholeTree(
      `biome, the whole tree: the ${scope.paths.length} paths a change reaches are too long for one command`,
    );
  }
  return {
    name: `biome, ${scope.changed} file(s) changed against main and the ${scope.paths.length - scope.changed} more that import them`,
    command,
    // Main's own state is never taken as linted, so a change Biome lints none of has it lint the whole tree.
    replacedBy: (output: string): Step | undefined => {
      const why = noneLinted(output);
      if (why === undefined) {
        return undefined;
      }
      return wholeTree(`biome, the whole tree: ${why}, and main's own state is never taken as linted`);
    },
  };
}

const hasTests = async (): Promise<boolean> => {
  const glob = new Bun.Glob("{apps,packages,scripts}/**/*.test.ts");
  for await (const path of glob.scan({ cwd: root, onlyFiles: true })) {
    if (!path.includes("node_modules")) {
      return true;
    }
  }
  return false;
};

// The tools come from node_modules, and a fresh checkout has none.
// Installing first keeps Bun from auto-installing underneath a tool that is already running.
const install: Step = {
  name: "install",
  command: ["bun", "install", "--frozen-lockfile", "--ignore-scripts"],
};

// Full plans. Pre-review can narrow them after the install. The release check builds native before every worker.
const independent: StepPlan[] = [];
if (isPreReview) {
  independent.push(wholeTree("biome, the whole tree"));
} else {
  if (await Bun.file(`${root}packages/screen-engine/native/Cargo.toml`).exists()) {
    independent.push({ name: "build-native", command: ["bun", "scripts/build-native.ts"] });
  }
  independent.push(biomeStep);
}
independent.push(
  {
    name: "dependency-cruiser",
    command: toolCommand("depcruise", "--config", ".dependency-cruiser.mjs", "apps", "packages", "scripts"),
  },
  { name: "knip", command: toolCommand("knip") },
  { name: "ci shards", command: ["bun", "scripts/ci-shards-check.ts"] },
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
);

const testsThenParity: StepPlan[] = [];
const testReport = `${TEMP_FOLDER}/seatd-check-tests-${crypto.randomUUID()}.xml`;
if (isPreReview) {
  testsThenParity.push({ name: "pre-review units", command: ["bun", "scripts/pre-review-tests.ts"] });
} else if (await hasTests()) {
  testsThenParity.push({
    name: "bun test",
    command: testCommand(testReport),
    afterwards: (): Promise<string | undefined> => testReportVerdict(testReport),
  });
}
if (!isPreReview && (await Bun.file(`${root}scripts/parity.ts`).exists())) {
  testsThenParity.push({ name: "parity", command: ["bun", "scripts/parity.ts"] });
}

const clean = (text: string): string =>
  text
    .split("\n")
    .filter((line) => !noiseLines.includes(line))
    .join("\n")
    .trim();

/**
 * The most memory the step's largest process held, from the kernel's account of the step's command and every process
 * under it that it waited for: what the heaviest unit of the step weighs, beside its seconds, on every run. Processes
 * running at once are not summed; the check machine's peak is their sum (scripts/container-check.sh).
 */
const largestProcessOf = (usage: Bun.ResourceUsage | undefined): string => {
  const bytes = usage?.maxRSS;
  if (bytes === undefined || !Number.isFinite(bytes)) {
    return "";
  }
  return `  ${Math.round(bytes / BYTES_PER_MIB)}MiB`;
};

/** Runs one step, or the one its output puts in its place, printing its result, and answers the name of one that failed. */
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
  if (exitCode === 0) {
    const replacement = step.replacedBy?.(output);
    if (replacement !== undefined) {
      return await runStep(replacement);
    }
  }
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

async function stepOf(planned: StepPlan): Promise<Step> {
  if (typeof planned === "function") {
    return await planned();
  }
  return planned;
}

/**
 * Runs the plans, `width` at a time, and answers the name of each that failed, in the plans' order. A step's result
 * is printed whole when it finishes, so steps running together never mix their lines.
 */
async function runPlans(plans: readonly StepPlan[], width: number): Promise<(string | undefined)[]> {
  const failures: (string | undefined)[] = [];
  const waiting = plans.entries();
  const worker = async (): Promise<void> => {
    for (const [index, planned] of waiting) {
      failures[index] = await runStep(await stepOf(planned));
    }
  };
  await Promise.all(Array.from({ length: Math.min(width, plans.length) }, worker));
  return failures;
}

// A broken install invalidates the tools. A broken build invalidates both the tests and parity, but not lint.
const failed: string[] = [];
const installFailure: string | undefined = await runStep(install);
if (installFailure === undefined) {
  let plan: Awaited<ReturnType<typeof affectedPlan>>;
  if (isPreReview) {
    plan = await affectedPlan(root, STEP_ENV);
  }
  const findings = await runPlans(plan?.independent ?? independent, staticStepsAtOnce());
  failed.push(...findings.filter((name) => name !== undefined));
  if (failed.includes("build-native")) {
    console.error("Not running tests or parity against a missing or stale screen library.");
  } else {
    const results = await runPlans(plan?.tests ?? testsThenParity, 1);
    failed.push(...results.filter((name) => name !== undefined));
  }
} else {
  failed.push(installFailure);
}

let label = "check";
if (isPreReview) {
  label = "pre-review";
}
if (failed.length === 0) {
  console.log(`\n${label} passed`);
} else {
  console.log(`\n${label} failed: ${failed.join(", ")}`);
  process.exitCode = 1;
}
