// The one check a change gets on the machine it is written on: `bun run check:changed`, once, when the code is
// written. It lints and tests the files that changed and nothing else, so two changed files cost two files. What
// imports them is left to the type check, which reads the whole program but works again only on what the change
// reaches. The whole suite is the pull request's CI, never run here.
//
//   bun run check:changed                 what differs from main, committed or not
//   bun run check:changed <path> ...      these files alone, as on a branch that carries other work too
//
// A test file that passed is not run again until it or the source it is named after changes, so running this after a
// fix costs the fix and what had failed. On a machine whose own Bun is not the pinned one it
// fetches that one, once, and goes on with it.

import { SEATD_VARIABLE } from "../packages/protocol/src/seatd-variables.ts";
import { RUNNING_BUN } from "./bun-pin.ts";
import { TEMP_FOLDER, withFolderFirstOnPath } from "./environment.ts";
import { folderOf } from "./folder-path.ts";
import { sampleEnvironment } from "./model-sample.ts";
import { pinnedBun } from "./pinned-bun.ts";
import { mainBase, type RootGit, rootGit } from "./root-git.ts";
import { failedTests, reportedTests, skippedTests } from "./skipped-tests.ts";
import { testCommand, testReportVerdict } from "./test-command.ts";
import { BIOME_FLAGS, toolCommand } from "./tool-command.ts";

const SOURCE = /^(?:apps|packages|scripts)\/.+\.ts$/u;
const EXTENSION = /\.ts$/u;
const TEST = /\.test\.ts$/u;
const TEST_NAME = /(?:\.integration|\.e2e)?\.test\.ts$/u;
const TEST_SUFFIXES = [".test.ts", ".integration.test.ts", ".e2e.test.ts"];
/** What a line at the top of a test file calls, where its tests are registered. */
const TOP_CALL = /^(?:await|for|if)\b|^\w+(?=[.<(])/gmu;
/** Calls there that register no test. */
const SET_UP = ["setDefaultTimeout", "beforeAll", "beforeEach", "afterAll", "afterEach"];
const NAMES_APART = /[\s,]+/u;
const PASSED_FILE = "node_modules/.cache/check-changed.json";
const INSTALL = ["bun", "install", "--frozen-lockfile", "--ignore-scripts"];
const CALLER_SEAT_VARIABLES = new Set<string>(
  [
    SEATD_VARIABLE.seat,
    SEATD_VARIABLE.seatToken,
    SEATD_VARIABLE.agyProcess,
    SEATD_VARIABLE.pipeParentSource,
    SEATD_VARIABLE.starterBuild,
  ].flatMap((entry) => [entry.current, ...entry.former]),
);
/** Every bun a command starts is the one running this check, without inheriting a caller seat's credentials. */
const ENV = Object.fromEntries(
  Object.entries(sampleEnvironment(withFolderFirstOnPath(Bun.env, folderOf(RUNNING_BUN)))).filter(
    ([name]) => !CALLER_SEAT_VARIABLES.has(name),
  ),
);

/** Each test file that passed, by the digest of what it was run on. */
type Passed = Readonly<Record<string, string>>;

/** The paths one git listing names. */
function listed(git: RootGit, args: readonly string[]): string[] {
  const run = git(args);
  if (!run.hasSucceeded) {
    throw new Error(`git ${args.join(" ")} failed`);
  }
  return new TextDecoder()
    .decode(run.out)
    .split("\0")
    .filter((path) => path !== "");
}

/** Every path that differs from where the tree at `root` left main: committed, staged, edited, deleted or new. */
function changedFiles(root: string): string[] {
  const git = rootGit(root);
  const base = git && mainBase(git);
  if (git === undefined || base === undefined) {
    throw new Error("check:changed: git finds no main to compare with, so name the files to check");
  }
  return [
    ...listed(git, ["diff", "--name-only", "-z", "--no-renames", base, "--"]),
    ...listed(git, ["ls-files", "--others", "--exclude-standard", "-z"]),
  ];
}

async function existing(root: string, paths: readonly string[]): Promise<string[]> {
  const found = await Promise.all(paths.map((path) => Bun.file(`${root}/${path}`).exists()));
  return paths.filter((_, index) => found[index]);
}

/** The tests of `changed`: each changed test file, and the test files named after each changed source. */
async function testsOf(root: string, changed: readonly string[]): Promise<string[]> {
  const named = changed
    .filter((path) => SOURCE.test(path))
    .flatMap((path) => {
      if (TEST.test(path)) {
        return [path];
      }
      return TEST_SUFFIXES.map((suffix) => path.replace(EXTENSION, suffix));
    });
  return await existing(root, [...new Set(named)]);
}

/** What a test file's last result stands for: its own text and that of the source it is named after. */
async function digestOf(root: string, test: string): Promise<string> {
  const digest = new Bun.CryptoHasher("sha256");
  const held = await existing(root, [test, test.replace(TEST_NAME, ".ts")]);
  for (const bytes of await Promise.all(held.map((path) => Bun.file(`${root}/${path}`).bytes()))) {
    digest.update(bytes);
  }
  return digest.digest("hex");
}

/** The digests `tests` have now. */
async function digestsOf(root: string, tests: readonly string[]): Promise<Passed> {
  return Object.fromEntries(
    await Promise.all(tests.map(async (test) => [test, await digestOf(root, test)] as const)),
  );
}

/** The files of a report whose every case ran and passed. */
function passedFiles(report: string): string[] {
  const bad = new Set([...failedTests(report), ...skippedTests(report)].map((test) => test.file));
  const files = new Set(reportedTests(report).map((test) => test.file));
  return [...files].filter((file) => !bad.has(file));
}

/** The lint and type commands for `changed`, which run side by side. */
async function staticCommands(
  root: string,
  changed: readonly string[],
): Promise<readonly (readonly string[])[]> {
  const held = await existing(root, changed);
  const sources = held.filter((path) => SOURCE.test(path));
  const commands: (readonly string[])[] = [];
  if (held.length > 0) {
    commands.push(toolCommand("biome", ...BIOME_FLAGS, "--", ...held));
  }
  if (sources.length > 0) {
    commands.push(
      toolCommand("ast-grep", "scan", ...sources),
      toolCommand("depcruise", "--config", ".dependency-cruiser.mjs", ...sources),
    );
  }
  if (changed.some((path) => SOURCE.test(path))) {
    commands.push(toolCommand("tsc", "--noEmit", "-p", "tsconfig.json"));
    commands.push(
      ...(await existing(root, ["scripts/worth-check.ts", "scripts/pipe-ownership-check.ts"])).map(
        (script) => ["bun", script],
      ),
    );
  }
  if (changed.some((path) => SOURCE.test(path) && path.startsWith("packages/"))) {
    commands.push(toolCommand("tsc", "--noEmit", "-p", "packages/tsconfig.json"));
  }
  return commands;
}

/** Runs one command, prints what it said when it failed, and answers whether it passed. */
async function hasPassed(root: string, command: readonly string[]): Promise<boolean> {
  const run = Bun.spawn([...command], { cwd: root, env: ENV, stdout: "pipe", stderr: "pipe" });
  const [out, err, exit] = await Promise.all([
    new Response(run.stdout).text(),
    new Response(run.stderr).text(),
    run.exited,
  ]);
  if (exit !== 0) {
    console.error(`${out}${err}`);
  }
  return exit === 0;
}

async function readPassed(root: string): Promise<Passed> {
  const file = Bun.file(`${root}/${PASSED_FILE}`);
  if (!(await file.exists())) {
    return {};
  }
  const passed: Passed = await file.json();
  return passed;
}

/**
 * Whether the test file whose text is `text` registers no test on this platform: each belongs to the other one, by
 * a `testsOn` or by where the file takes its `test` from, or to the run against the real Claude, not asked for here.
 */
function isGatedElsewhere(text: string): boolean {
  if (Bun.env.TURN_INBOX_REAL_CLAUDE !== "1" && text.includes("TURN_INBOX_REAL_CLAUDE")) {
    return true;
  }
  const others = ["linux", "darwin"].filter((name) => name !== process.platform);
  return others.some((other) => {
    const block = `\ntestsOn("${other}"`;
    // Taken by path (`../_linux-tests.ts`) or from the package (`@seatd/host/_linux-tests`).
    const taken = new RegExp(
      `^import \\{(?<names>[^}]*)\\} from "[^"]*/_${other}-tests(?:\\.ts)?"`,
      "mu",
    ).exec(text);
    if (taken === null && !text.includes(block)) {
      return false;
    }
    const quiet = [...SET_UP, ...(taken?.groups?.names ?? "").split(NAMES_APART)];
    const calls = text.replaceAll(block, "\n").match(TOP_CALL) ?? [];
    return calls.every((call) => quiet.includes(call));
  });
}

/** Those of `tests` that register a test on this machine. */
async function testsHere(root: string, tests: readonly string[]): Promise<string[]> {
  const gated = await Promise.all(
    tests.map(async (path) => isGatedElsewhere(await Bun.file(`${root}/${path}`).text())),
  );
  return tests.filter((_, index) => !gated[index]);
}

/** Runs those of `changed` that register tests here and have not passed as they are now, and keeps which passed. */
async function haveTestsPassed(root: string, changed: readonly string[]): Promise<boolean> {
  const tests = await testsHere(root, changed);
  const digests = await digestsOf(root, tests);
  const passed = await readPassed(root);
  const owed = tests.filter((test) => passed[test] !== digests[test]);
  console.log(
    `tests: ${owed.length} file(s) to run, ${tests.length - owed.length} passed already, ` +
      `${changed.length - tests.length} with no test for this machine`,
  );
  if (owed.length === 0) {
    return true;
  }
  const report = `${TEMP_FOLDER}/seatd-changed-${crypto.randomUUID()}.xml`;
  const isGreen = await hasPassed(root, [
    ...testCommand(report),
    "--no-env-file",
    ...owed.map((path) => `./${path}`),
  ]);
  const file = Bun.file(report);
  if (await file.exists()) {
    const green = passedFiles(await file.text()).map((path) => [path, digests[path]]);
    await Bun.write(`${root}/${PASSED_FILE}`, JSON.stringify({ ...passed, ...Object.fromEntries(green) }));
  }
  const failure = await testReportVerdict(report, owed);
  if (failure !== undefined) {
    console.error(failure);
  }
  return isGreen && failure === undefined;
}

async function isChecked(root: string, changed: readonly string[]): Promise<boolean> {
  if (!(await hasPassed(root, INSTALL))) {
    return false;
  }
  const commands = await staticCommands(root, changed);
  const results = await Promise.all(commands.map((command) => hasPassed(root, command)));
  const tests = await testsOf(root, changed);
  if (tests.length > 0) {
    results.push(await haveTestsPassed(root, tests));
  }
  return !results.includes(false);
}

if (Bun.main === import.meta.path) {
  const root = Bun.fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/u, "");
  let changed: readonly string[] = Bun.argv.slice(2);
  const bun = await pinnedBun(root);
  if (bun !== RUNNING_BUN) {
    process.exit(
      await Bun.spawn([bun, Bun.main, ...changed], { stdio: ["inherit", "inherit", "inherit"] }).exited,
    );
  }
  if (changed.length === 0) {
    changed = changedFiles(root);
  }
  console.log(`check:changed: ${changed.length} changed file(s)`);
  if (await isChecked(root, changed)) {
    console.log("check:changed passed");
  } else {
    console.log("check:changed failed");
    process.exitCode = 1;
  }
}

export { changedFiles, digestsOf, haveTestsPassed, passedFiles, staticCommands, testsHere, testsOf };
