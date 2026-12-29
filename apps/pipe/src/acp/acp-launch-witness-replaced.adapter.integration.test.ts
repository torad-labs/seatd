import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { testsOn } from "@seatd/host/_platform-tests";
import { agysIn, type FakeAgy, layFakeAgy, messagesGivenIn } from "./_acp-fake-agy-control.adapter.ts";
import { type End, endEach, endOwned, ownChild, ownFolder, waitFor } from "./_acp-owned-processes.ts";
import { GEMINI_MODEL, HARNESS_MAP } from "./_acp-product-argv.ts";
import { builtInto } from "./_acp-product-build.adapter.ts";
import type { JsonRecord } from "./acp.types.ts";
import {
  arrayField,
  isJsonRecord,
  parseJsonRecordLine,
  recordField,
  stringField,
  wireObject,
} from "./acp-json.policy.ts";

/*
 * End-to-end Linux regression test for a running `seatd-pipe` launcher whose installed binary is replaced by
 * rename-over before a model switch starts the `agy` translator. Even though `/proc/<pid>/exe` reads `<path> (deleted)`
 * inside both launcher and translator, the launcher spawns the translator via `/proc/<launcherPid>/exe`, and the
 * translator writes `hooks.json` and shell shims naming the surviving on-disk install path (stripped of `" (deleted)"`,
 * outside the witness folder and with no `/proc/<pid>/exe` dependency) so both live and post-death invocations record
 * `v1` arrivals cleanly.
 */

/** Of a UUID in a folder name: the path must stay short enough for `seatd-pipe` to keep its streams under it. */
const NAME_LENGTH = 8;
const TEST_TIMEOUT_MS = 60_000;
const BUILD_TIMEOUT_MS = 120_000;
const HOST_SESSION_VARIABLE = "CLAUDE_CODE_HOST_SESSION_ID";
const HOST_SESSION = "local_2c9c7404-6835-4311-8fff-b11ab2550f7c";
const SYSTEM_PATH = "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";
const REQUEST_ID = "request_id";
const ARRIVAL_TICKS_PATTERN = /^v1 \d+ ticks \d+\n$/u;

const CALL_ID = "call_replaced";
const COMMAND = "printf ok";

interface InstallForm {
  readonly form: "full" | "slim";
  readonly replacedName: "seatd" | "seatd-pipe";
  readonly isSymlink: boolean;
}

interface ScenePaths {
  readonly root: string;
  readonly installedTarget: string;
  readonly replacementStaging: string;
  readonly claudeStarted: string;
}

const INSTALL_FORMS: readonly InstallForm[] = [
  { form: "full", replacedName: "seatd", isSymlink: true },
  { form: "slim", replacedName: "seatd-pipe", isSymlink: false },
];

function readlinkOf(path: string): string {
  return Bun.spawnSync(["readlink", path], { stdout: "pipe", stderr: "pipe" }).stdout.toString().trim();
}

async function prepareScene(root: string, builtSeatd: string, form: InstallForm): Promise<ScenePaths> {
  const names = ["install", "bin", "home", "run", "config", "state", "tmp", "project", "out"];
  // Bun's own `mkdir` takes no mode.
  await Bun.$`/bin/mkdir -p -m 700 ${names.map((name) => `${root}/${name}`)}`.quiet();
  const installedTarget = `${root}/install/${form.replacedName}`;
  await Bun.$`cp ${builtSeatd} ${installedTarget}`.quiet();
  if (form.isSymlink) {
    await Bun.$`ln -s seatd ${root}/install/seatd-pipe`.quiet();
  }
  const claude = `${root}/bin/claude`;
  const claudeStarted = `${root}/out/claude-started`;
  await Bun.write(claude, `#!/bin/sh\necho started > '${claudeStarted}'\ncat >/dev/null\n`);
  await layFakeAgy(root, {});
  // Stage a fresh copy (new inode) of the compiled binary to simulate a real atomic rename-over upgrade.
  const replacementStaging = `${root}/install/.${form.replacedName}.new`;
  await Bun.$`cp ${builtSeatd} ${replacementStaging}`.quiet();
  await Bun.$`chmod 0755 ${installedTarget} ${claude} ${replacementStaging}`.quiet();
  return { root, installedTarget, replacementStaging, claudeStarted };
}

function spawnLauncher(root: string): Bun.Subprocess<"pipe", "pipe", "pipe"> {
  const env = Object.fromEntries([
    ["HOME", `${root}/home`],
    ["XDG_RUNTIME_DIR", `${root}/run`],
    ["XDG_CONFIG_HOME", `${root}/config`],
    ["XDG_STATE_HOME", `${root}/state`],
    ["TMPDIR", `${root}/tmp`],
    ["PATH", `${root}/bin:${SYSTEM_PATH}`],
    [HOST_SESSION_VARIABLE, HOST_SESSION],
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
      "--permission-mode=bypassPermissions",
    ],
    { cwd: `${root}/project`, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" },
  );
}

interface ReplacedOutcome {
  readonly launcherExeAfterReplace: string;
  readonly expectedDeletedExe: string;
  /** How a hook's command begins: the program on disk, by its installed path. */
  readonly expectedHookPrefix: string;
  readonly witnessDir: string;
  /** What `agy` is to run before each model call, as the file says it. */
  readonly hookCommand: string;
  /** Everything the file has `agy` run. */
  readonly hooksFile: string;
  readonly hookDecision: string | undefined;
  readonly boundCommand: string | undefined;
  readonly arrivals: readonly string[];
  readonly stderr: string;
}

function lineOf(subtype: string, request: JsonRecord = {}): string {
  return `${JSON.stringify({ type: "control_request", [REQUEST_ID]: subtype, request: { subtype, ...request } })}\n`;
}

/** The folder `agy` was given that holds its hooks, and what they are. */
async function hooksOf(agy: FakeAgy): Promise<{ readonly dir: string; readonly text: string }> {
  for (const dir of arrayField(await agy.cue({ cue: "state" }), "args")) {
    const file = Bun.file(`${String(dir)}/.agents/hooks.json`);
    if (await file.exists()) {
      return { dir: String(dir), text: await file.text() };
    }
  }
  throw new Error("agy was given no folder with hooks");
}

function beforeModelCallOf(hooksFile: string): string {
  const [hook] = arrayField(recordField(parseJsonRecordLine(hooksFile), "seatd-pipe"), "PreInvocation");
  if (!isJsonRecord(hook)) {
    throw new Error(`no hook before a model call in ${hooksFile}`);
  }
  return stringField(hook, "command") ?? "";
}

/** `agy` has the person's message, calls for a command through its hook, and runs what the hook made of it. */
async function commandRunBy(
  root: string,
  isOver: () => boolean,
): Promise<Pick<ReplacedOutcome, "witnessDir" | "hooksFile" | "hookDecision" | "boundCommand" | "arrivals">> {
  await waitFor(async () => (await messagesGivenIn(root)).length > 0, "agy given the message", isOver);
  const [agy] = await agysIn(root);
  if (agy === undefined) {
    throw new Error("no agy runs");
  }
  const { dir, text } = await hooksOf(agy);
  const args = wireObject([["CommandLine", COMMAND]]);
  const made = await agy.cue({ cue: "call", callId: CALL_ID, name: "run_command", args });
  await agy.cue({ cue: "launch", callId: CALL_ID });
  const arrivals = (): Promise<string[]> =>
    Promise.all(
      [...new Bun.Glob("*").scanSync({ cwd: `${dir}/launches`, absolute: true })].map((path) =>
        Bun.file(path).text(),
      ),
    );
  await waitFor(async () => (await arrivals()).join("") !== "", "the command's arrival recorded", isOver);
  // The turn is let end, which the session waits for when its input closes.
  await agy.cue({ cue: "result", step: Number(made.step), status: "DONE", text: "ok" });
  await agy.cue({ cue: "endTurn" });
  return {
    witnessDir: dir,
    hooksFile: text,
    hookDecision: stringField(made, "decision"),
    boundCommand: stringField(made, "commandLine"),
    arrivals: await arrivals(),
  };
}

async function runReplacedCase(builtSeatd: string, form: InstallForm): Promise<ReplacedOutcome> {
  const root = `/tmp/seatd-rp-${crypto.randomUUID().slice(0, NAME_LENGTH)}`;
  const ends: End[] = [ownFolder(root)];
  try {
    const paths = await prepareScene(root, builtSeatd, form);
    const launcher = spawnLauncher(root);
    ends.push(ownChild(launcher));
    const isOver = (): boolean => launcher.exitCode !== null;
    const stdoutText = new Response(launcher.stdout).text();
    const stderrText = new Response(launcher.stderr).text();
    await waitFor(async () => await Bun.file(paths.claudeStarted).exists(), "native claude started", isOver);
    await Bun.$`mv -f ${paths.replacementStaging} ${paths.installedTarget}`.quiet();
    const launcherExeAfterReplace = readlinkOf(`/proc/${launcher.pid}/exe`);
    const message = { role: "user", content: "Run it." };
    launcher.stdin.write(lineOf("initialize"));
    launcher.stdin.write(lineOf("set_model", { model: GEMINI_MODEL }));
    launcher.stdin.write(`${JSON.stringify({ type: "user", uuid: "run-it", message })}\n`);
    await launcher.stdin.flush();
    const ran = await commandRunBy(root, isOver);
    await launcher.stdin.end();
    await launcher.exited;
    await stdoutText;
    let expectedHookPrefix = `'${paths.installedTarget}' '--acp-launch-hook' `;
    if (form.isSymlink) {
      expectedHookPrefix = `'${paths.installedTarget}' 'pipe' '--acp-launch-hook' `;
    }
    return {
      ...ran,
      launcherExeAfterReplace,
      expectedDeletedExe: `${paths.installedTarget} (deleted)`,
      expectedHookPrefix,
      hookCommand: beforeModelCallOf(ran.hooksFile),
      stderr: await stderrText,
    };
  } finally {
    endEach(ends);
  }
}

function registerLinuxTests(): void {
  setDefaultTimeout(TEST_TIMEOUT_MS);
  const buildRoot = `/tmp/seatd-pipe-replaced-build-${crypto.randomUUID()}`;
  let builtSeatd = "";

  beforeAll(async () => {
    builtSeatd = await builtInto(buildRoot, "seatd", Bun.env);
  }, BUILD_TIMEOUT_MS);

  afterAll(async () => {
    endOwned();
    await Bun.spawn(["rm", "-rf", buildRoot]).exited;
  });

  test.each(INSTALL_FORMS)(
    "after rename-over replaces the $form binary, a running launcher's model switch writes a surviving on-disk hook and helper outside the witness dir",
    async (form) => {
      const outcome = await runReplacedCase(builtSeatd, form);
      expect(outcome.launcherExeAfterReplace).toBe(outcome.expectedDeletedExe);
      expect(outcome.hooksFile).not.toContain("(deleted)");
      expect(outcome.hooksFile).not.toContain("/proc/");
      expect(outcome.hookCommand.startsWith(outcome.expectedHookPrefix)).toBe(true);
      expect(outcome.hookCommand.startsWith(`'${outcome.witnessDir}/`)).toBe(false);
      expect(outcome.hookDecision).toBe("allow");
      expect(outcome.boundCommand).toContain(COMMAND);
      expect(outcome.arrivals).toHaveLength(1);
      expect(outcome.arrivals[0]).toMatch(ARRIVAL_TICKS_PATTERN);
      expect(outcome.stderr).not.toContain("(deleted)");
    },
  );
}

testsOn("linux", registerLinuxTests);
