import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { testsOn } from "@seatd/host/_platform-tests";
import { type End, endEach, endOwned, ownChild, ownFolder, waitFor } from "./_acp-owned-processes.ts";
import { REPOSITORY } from "./_acp-product-build.adapter.ts";
import { parseJsonRecordLine, recordField, stringField } from "./acp-json.policy.ts";

/*
 * End-to-end Linux regression test for a running `seatd-pipe` launcher whose installed binary is replaced by
 * rename-over before a model switch starts the ACP translator. Even though `/proc/<pid>/exe` reads `<path> (deleted)`
 * inside both launcher and translator, the translator's launch hook (`hooks.json`) and arrival helper
 * (`--acp-launch-start`) must name `/proc/<translatorPid>/exe` so both run the live original build instead of failing
 * on the deleted path or falling into the replacement binary.
 */

const TEST_TIMEOUT_MS = 60_000;
const BUILD_TIMEOUT_MS = 120_000;
const BUILD_SCRIPT = `${REPOSITORY}scripts/build.ts`;
const HARNESS_MAP = `${REPOSITORY}fixtures/splice-harness-map/desktop-harnesses.v1.json`;
const HOST_SESSION_VARIABLE = "CLAUDE_CODE_HOST_SESSION_ID";
const HOST_SESSION = "local_2c9c7404-6835-4311-8fff-b11ab2550f7c";
const GEMINI_MODEL = "claude-antigravity--gem-4-neon";
const SYSTEM_PATH = "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";
const REQUEST_ID = "request_id";
const HOOK_COMMAND_PATTERN = /^'[^']+\/\.agents\/self' '--acp-launch-hook' /u;
const SELF_RUNNER_LIVE_PATTERN = /'\/proc\/\d+\/exe' 'pipe' "\$@"/u;
const SELF_RUNNER_STAT_PATTERN = /'\/proc\/\d+\/stat'/u;
const ARRIVAL_TICKS_PATTERN = /^v1 \d+ ticks \d+\n$/u;

const FAKE_AGY_SCRIPT = `
import { readdirSync } from "node:fs";

const outDir = Bun.env.TEST_OUT_DIR;
if (outDir === undefined) {
  throw new Error("missing TEST_OUT_DIR");
}
const addDirs = [];
for (let i = 2; i < Bun.argv.length; i += 1) {
  if (Bun.argv[i] === "--add-dir" && Bun.argv[i + 1] !== undefined) {
    addDirs.push(Bun.argv[i + 1]);
    i += 1;
  }
}
let witnessDir;
for (const dir of addDirs) {
  if (await Bun.file(dir + "/.agents/hooks.json").exists()) {
    witnessDir = dir;
    break;
  }
}
if (witnessDir === undefined) {
  await Bun.write(outDir + "/agy-error.txt", "no witness dir in " + JSON.stringify(addDirs));
  await Bun.write(outDir + "/agy-done", "error");
  process.exit(1);
}
const hooks = await Bun.file(witnessDir + "/.agents/hooks.json").json();
const command = hooks["seatd-pipe"]?.PreToolUse?.[0]?.hooks?.[0]?.command;
if (typeof command !== "string") {
  await Bun.write(outDir + "/agy-error.txt", "missing hook command");
  await Bun.write(outDir + "/agy-done", "error");
  process.exit(1);
}
await Bun.write(outDir + "/hook-command.txt", command);
await Bun.write(outDir + "/self-runner.txt", await Bun.file(witnessDir + "/.agents/self").text());
const call = {
  conversationId: "conv-replaced",
  stepIdx: 1,
  toolCall: { id: "call_replaced", name: "run_command", args: { CommandLine: "printf ok" } },
};
const hook = Bun.spawn(["sh", "-c", command], {
  stdin: new Blob([JSON.stringify(call)]),
  stdout: "pipe",
  stderr: "pipe",
});
const [hookOut, hookErr, hookExit] = await Promise.all([
  new Response(hook.stdout).text(),
  new Response(hook.stderr).text(),
  hook.exited,
]);
await Bun.write(outDir + "/hook-result.json", JSON.stringify({ hookExit, hookOut, hookErr }));
if (hookExit === 0) {
  const reply = JSON.parse(hookOut);
  const marked = reply?.overwrite?.CommandLine;
  if (typeof marked === "string") {
    const cmd = Bun.spawn(["bash", "-c", marked], {
      env: { ...Bun.env, PATH: witnessDir + "/bin:" + (Bun.env.PATH ?? "") },
      stdout: "pipe",
      stderr: "pipe",
    });
    await cmd.exited;
    const launches = readdirSync(witnessDir + "/launches");
    const texts = await Promise.all(
      launches.map((name) => Bun.file(witnessDir + "/launches/" + name).text()),
    );
    await Bun.write(outDir + "/arrivals.json", JSON.stringify(texts));
  }
}
await Bun.write(outDir + "/agy-done", "ok");
`;

interface InstallForm {
  readonly form: "full" | "slim";
  readonly replacedName: "seatd" | "seatd-pipe";
  readonly isSymlink: boolean;
}

interface ScenePaths {
  readonly root: string;
  readonly installedTarget: string;
  readonly stubPath: string;
  readonly claudeStarted: string;
  readonly replacementRan: string;
}

const INSTALL_FORMS: readonly InstallForm[] = [
  { form: "full", replacedName: "seatd", isSymlink: true },
  { form: "slim", replacedName: "seatd-pipe", isSymlink: false },
];

function requireOk(exitCode: number, message: string): void {
  if (exitCode !== 0) {
    throw new Error(message);
  }
}

function chmodExecutable(path: string): void {
  requireOk(Bun.spawnSync(["chmod", "0755", path]).exitCode, `chmod failed for ${path}`);
}

function readlinkOf(path: string): string {
  return Bun.spawnSync(["readlink", path], { stdout: "pipe", stderr: "pipe" }).stdout.toString().trim();
}

async function buildMulticallSeatd(buildRoot: string): Promise<void> {
  const built = Bun.spawn([process.execPath, BUILD_SCRIPT, "--out", `${buildRoot}/out`, "seatd"], {
    cwd: "/",
    env: Bun.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(built.stdout).text(),
    new Response(built.stderr).text(),
    built.exited,
  ]);
  requireOk(code, `building seatd failed (${code}):\n${out}\n${err}`);
}

async function prepareScene(root: string, builtSeatd: string, form: InstallForm): Promise<ScenePaths> {
  const dirs = ["install", "bin", "home", "run", "config", "tmp", "project", "out"];
  requireOk(
    Bun.spawnSync(["mkdir", "-p", "-m", "700", ...dirs.map((d) => `${root}/${d}`)]).exitCode,
    `could not create test directories under ${root}`,
  );
  const installedTarget = `${root}/install/${form.replacedName}`;
  requireOk(
    Bun.spawnSync(["cp", builtSeatd, installedTarget]).exitCode,
    `could not copy ${builtSeatd} to ${installedTarget}`,
  );
  chmodExecutable(installedTarget);
  if (form.isSymlink) {
    requireOk(
      Bun.spawnSync(["ln", "-s", "seatd", `${root}/install/seatd-pipe`]).exitCode,
      "could not symlink seatd-pipe -> seatd",
    );
  }
  const claudeStarted = `${root}/out/claude-started`;
  const replacementRan = `${root}/out/replacement-ran`;
  const agyScript = `${root}/out/fake-agy.ts`;
  await Bun.write(`${root}/bin/claude`, `#!/bin/sh\necho started > '${claudeStarted}'\ncat >/dev/null\n`);
  chmodExecutable(`${root}/bin/claude`);
  await Bun.write(agyScript, FAKE_AGY_SCRIPT);
  await Bun.write(`${root}/bin/agy`, `#!/bin/sh\nexec '${process.execPath}' '${agyScript}' "$@"\n`);
  chmodExecutable(`${root}/bin/agy`);
  const stubPath = `${root}/install/.${form.replacedName}.new`;
  await Bun.write(stubPath, `#!/bin/sh\necho ran >> '${replacementRan}'\nexit 99\n`);
  chmodExecutable(stubPath);
  return { root, installedTarget, stubPath, claudeStarted, replacementRan };
}

function spawnLauncher(root: string): Bun.Subprocess<"pipe", "pipe", "pipe"> {
  const env = Object.fromEntries([
    ["HOME", `${root}/home`],
    ["XDG_RUNTIME_DIR", `${root}/run`],
    ["XDG_CONFIG_HOME", `${root}/config`],
    ["TMPDIR", `${root}/tmp`],
    ["PATH", `${root}/bin:${SYSTEM_PATH}`],
    [HOST_SESSION_VARIABLE, HOST_SESSION],
    ["TEST_OUT_DIR", `${root}/out`],
  ]);
  return Bun.spawn(
    [
      `${root}/install/seatd-pipe`,
      "--harness-map",
      HARNESS_MAP,
      "--root",
      `${root}/no-daemon`,
      "--",
      `${root}/bin/claude`,
    ],
    { cwd: `${root}/project`, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" },
  );
}

interface ReplacedOutcome {
  readonly launcherExeAfterReplace: string;
  readonly expectedDeletedExe: string;
  readonly agyDone: string;
  readonly hookCommand: string;
  readonly selfRunner: string;
  readonly hookExit: number;
  readonly hookDecision: string | undefined;
  readonly hookOverwrite: string | undefined;
  readonly arrivals: readonly string[];
  readonly hasReplacementRun: boolean;
  readonly stderr: string;
}

async function readReplacedOutcome(
  paths: ScenePaths,
  launcherExeAfterReplace: string,
  stderr: string,
): Promise<ReplacedOutcome> {
  const hookResult = await Bun.file(`${paths.root}/out/hook-result.json`).json();
  const reply = parseJsonRecordLine(hookResult.hookOut);
  const arrivalsFile = Bun.file(`${paths.root}/out/arrivals.json`);
  let arrivals: readonly string[] = [];
  if (await arrivalsFile.exists()) {
    arrivals = await arrivalsFile.json();
  }
  return {
    launcherExeAfterReplace,
    expectedDeletedExe: `${paths.installedTarget} (deleted)`,
    agyDone: await Bun.file(`${paths.root}/out/agy-done`).text(),
    hookCommand: await Bun.file(`${paths.root}/out/hook-command.txt`).text(),
    selfRunner: await Bun.file(`${paths.root}/out/self-runner.txt`).text(),
    hookExit: hookResult.hookExit,
    hookDecision: stringField(reply, "decision"),
    hookOverwrite: stringField(recordField(reply, "overwrite"), "CommandLine"),
    arrivals,
    hasReplacementRun: await Bun.file(paths.replacementRan).exists(),
    stderr,
  };
}

async function runReplacedCase(builtSeatd: string, form: InstallForm): Promise<ReplacedOutcome> {
  const root = `/tmp/seatd-pipe-replaced-${crypto.randomUUID()}`;
  const ends: End[] = [ownFolder(root)];
  try {
    const paths = await prepareScene(root, builtSeatd, form);
    const launcher = spawnLauncher(root);
    ends.push(ownChild(launcher));
    const stdoutText = new Response(launcher.stdout).text();
    const stderrText = new Response(launcher.stderr).text();
    await waitFor(
      async () => await Bun.file(paths.claudeStarted).exists(),
      "native claude started",
      () => launcher.exitCode !== null,
    );
    requireOk(
      Bun.spawnSync(["mv", "-f", paths.stubPath, paths.installedTarget]).exitCode,
      `could not replace ${paths.installedTarget}`,
    );
    const launcherExeAfterReplace = readlinkOf(`/proc/${launcher.pid}/exe`);
    const init = { type: "control_request", [REQUEST_ID]: "init", request: { subtype: "initialize" } };
    const sw = {
      type: "control_request",
      [REQUEST_ID]: "switch",
      request: { subtype: "set_model", model: GEMINI_MODEL },
    };
    launcher.stdin.write(`${JSON.stringify(init)}\n${JSON.stringify(sw)}\n`);
    await launcher.stdin.flush();
    await waitFor(
      async () => await Bun.file(`${root}/out/agy-done`).exists(),
      "translator launched fake agy and exercised hook and shim",
      () => launcher.exitCode !== null,
    );
    await launcher.stdin.end();
    await launcher.exited;
    await stdoutText;
    return await readReplacedOutcome(paths, launcherExeAfterReplace, await stderrText);
  } finally {
    endEach(ends);
  }
}

function registerLinuxTests(): void {
  setDefaultTimeout(TEST_TIMEOUT_MS);
  const buildRoot = `/tmp/seatd-pipe-replaced-build-${crypto.randomUUID()}`;
  const builtSeatd = `${buildRoot}/out/seatd`;

  beforeAll(async () => {
    await buildMulticallSeatd(buildRoot);
  }, BUILD_TIMEOUT_MS);

  afterAll(async () => {
    endOwned();
    await Bun.spawn(["rm", "-rf", buildRoot]).exited;
  });

  test.each(INSTALL_FORMS)(
    "after rename-over replaces the $form binary, a running launcher's model switch writes a start-guarded /proc/<pid>/exe hook and helper",
    async (form) => {
      const outcome = await runReplacedCase(builtSeatd, form);
      expect(outcome.launcherExeAfterReplace).toBe(outcome.expectedDeletedExe);
      expect(outcome.agyDone).toBe("ok");
      expect(outcome.hookCommand).not.toContain("(deleted)");
      expect(outcome.hookCommand).toMatch(HOOK_COMMAND_PATTERN);
      expect(outcome.selfRunner).toMatch(SELF_RUNNER_STAT_PATTERN);
      expect(outcome.selfRunner).toMatch(SELF_RUNNER_LIVE_PATTERN);
      expect(outcome.selfRunner).not.toContain("(deleted)");
      expect(outcome.hookExit).toBe(0);
      expect(outcome.hookDecision).toBe("allow");
      expect(outcome.hookOverwrite).toContain("printf ok");
      expect(outcome.arrivals).toHaveLength(1);
      expect(outcome.arrivals[0]).toMatch(ARRIVAL_TICKS_PATTERN);
      expect(outcome.hasReplacementRun).toBe(false);
      expect(outcome.stderr).not.toContain("(deleted)");
    },
  );
}

testsOn("linux", registerLinuxTests);
