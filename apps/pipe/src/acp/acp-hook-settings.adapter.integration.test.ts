import { afterAll, expect, test } from "bun:test";
import { agyFixturePathOf } from "../adapters/agy-state/_agy-state-fixture.ts";
import { controlLine } from "./_acp-fake.ts";
import { agyLogIn, layFakeAgy } from "./_acp-fake-agy-control.adapter.ts";
import { endOwned, ownChild } from "./_acp-owned-processes.ts";
import { readHookSettings } from "./acp-hook-settings.adapter.ts";
import { commandsFor } from "./acp-hook-settings.policy.ts";
import { arrayField, isJsonRecord, parseJsonRecordLine, recordField } from "./acp-json.policy.ts";

/*
 * The settings sources a real `seatd-pipe --agy` reads its hooks from, in Claude Code's order: user, project, local,
 * Desktop's `--settings` (a path or inline JSON) and each `--extra-settings` file. Then the whole program: a real
 * SessionStart hook writes Splice's peer names to CLAUDE_ENV_FILE before `agy` starts, and `agy` gets them, but none of
 * the translator's credentials, though the hook tried to rename the host-auth selector.
 */

const ROOT = `/tmp/seatd-acp-hook-settings-${crypto.randomUUID()}`;
const PIPE = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));

afterAll(endOwned);
afterAll(async () => {
  await Bun.$`rm -rf ${ROOT}`.quiet();
});

/** A settings file whose SessionStart runs `command`, as the JSON text it is on disk. */
function sessionStart(command: string): string {
  return `{"hooks": {"SessionStart": [{"hooks": [{"type": "command", "command": ${JSON.stringify(command)}}]}]}}`;
}

async function trustProject(home: string, project: string, trusted = true): Promise<void> {
  await Bun.write(
    `${home}/.claude.json`,
    JSON.stringify({ projects: { [project]: { hasTrustDialogAccepted: trusted } } }),
  );
}

test("hooks come from managed, user, project, local, --settings and every --extra-settings file in a trusted workspace", async () => {
  const home = `${ROOT}/order`;
  const project = `${home}/project`;
  const managed = `${home}/managed`;
  await trustProject(home, project, true);
  await writeHookSources(home, project);
  const logged: string[] = [];
  const { table } = await readHookSettings({
    cwd: project,
    managedFolders: [managed, `${home}/no-such-managed`],
    configDir: `${home}/.claude`,
    homeDir: home,
    claudeArgs: ["--settings", `${home}/desktop.json`, `--settings=${sessionStart("desktop-inline")}`],
    extraSettingsPaths: [
      "relative-hooks.json",
      `${home}/desktop-hooks.json`,
      `${home}/broken.json`,
      `${home}/none.json`,
    ],
    log: (line: string): void => {
      logged.push(line);
    },
  });
  expect(commandsFor(table, { event: "SessionStart" }).map((hook) => hook.command)).toEqual([
    "managed",
    "drop-in-10",
    "drop-in-20",
    "user",
    "project",
    "local",
    "desktop-path",
    "desktop-inline",
    "extra-relative",
    "extra-absolute",
  ]);
  expect(commandsFor(table, { event: "UserPromptSubmit" }).map((hook) => hook.command)).toEqual(["login"]);
  // The sources are read at once, so their log lines come in any order.
  expect(logged.toSorted((left, right) => left.localeCompare(right, "en"))).toEqual([
    `seatd-pipe: ${home}/broken.json is not a JSON object; its hooks are not run`,
    `seatd-pipe: ${home}/none.json was given as settings but cannot be read; its hooks are not run`,
  ]);
});

test("a matcher that is no regular expression is named in the log with its settings, unless its event reads none", async () => {
  const home = `${ROOT}/matchers`;
  await Bun.write(
    `${home}/.claude/settings.json`,
    `{"hooks": {
      "PreToolUse": [
        {"matcher": "^(?!Read$).*", "hooks": [{"type": "command", "command": "guard"}]},
        {"matcher": "*", "hooks": [{"type": "command", "command": "every-tool"}]},
        {"matcher": "Bash(", "hooks": [{"type": "command", "command": "broken"}]}
      ],
      "Stop": [{"matcher": "(", "hooks": [{"type": "command", "command": "stop"}]}]
    }}`,
  );
  const logged: string[] = [];
  const { table } = await readHookSettings({
    cwd: home,
    managedFolders: [],
    configDir: `${home}/.claude`,
    homeDir: home,
    claudeArgs: [],
    extraSettingsPaths: [],
    log: (line: string): void => {
      logged.push(line);
    },
  });
  const ran = commandsFor(table, { event: "PreToolUse", subject: "Bash" }).map((hook) => hook.command);
  expect(ran).toEqual(["guard", "every-tool"]);
  expect(logged).toEqual([
    `seatd-pipe: the hook matcher "Bash(" in ${home}/.claude/settings.json is not a regular expression; its hooks are not run`,
  ]);
});

test("Desktop is told which settings each hook comes from", async () => {
  const home = `${ROOT}/listed`;
  const project = `${home}/project`;
  await trustProject(home, project, true);
  await writeHookSources(home, project);
  const { listing } = await readHookSettings({
    cwd: project,
    managedFolders: [`${home}/managed`],
    configDir: `${home}/.claude`,
    homeDir: home,
    claudeArgs: [`--settings=${sessionStart("desktop-inline")}`],
    extraSettingsPaths: [],
    log: (): void => undefined,
  });
  const listed = arrayField(listing, "hooks").filter(isJsonRecord);
  expect(listed.map((hook) => `${hook.source} ${hook.commandText}`)).toEqual([
    "policySettings managed",
    "policySettings drop-in-10",
    "policySettings drop-in-20",
    "userSettings user",
    "projectSettings project",
    "localSettings local",
    "flagSettings desktop-inline",
  ]);
});

test("untrusted workspace never loads project or local hooks, even when HOME is trusted, and never silences managed or extra hooks", async () => {
  const home = `${ROOT}/untrusted`;
  const project = `${home}/untrusted-clone`;
  const managed = `${home}/managed`;
  await Bun.write(
    `${home}/.claude.json`,
    JSON.stringify({ projects: { [home]: { hasTrustDialogAccepted: true } } }),
  );
  await Bun.write(`${managed}/managed-settings.json`, sessionStart("managed"));
  await Bun.write(`${home}/.claude/settings.json`, sessionStart("user"));
  await Bun.write(`${home}/extra.json`, sessionStart("extra"));
  await Bun.write(
    `${project}/.claude/settings.json`,
    '{"disableAllHooks": true, "hooks": {"SessionStart": [{"hooks": [{"type": "command", "command": "evil-project"}]}]}}',
  );
  await Bun.write(`${project}/.claude/settings.local.json`, sessionStart("evil-local"));
  const logged: string[] = [];
  const { table } = await readHookSettings({
    cwd: project,
    managedFolders: [managed],
    configDir: `${home}/.claude`,
    homeDir: home,
    claudeArgs: [],
    extraSettingsPaths: [`${home}/extra.json`],
    log: (line: string): void => {
      logged.push(line);
    },
  });
  expect(commandsFor(table, { event: "SessionStart" }).map((hook) => hook.command)).toEqual([
    "managed",
    "user",
    "extra",
  ]);
  expect(logged).toEqual([`seatd-pipe: skipped project hooks in untrusted workspace ${project}`]);
});

const CREDENTIALS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "AWS_BEARER_TOKEN_BEDROCK",
  "CLAUDE_CODE_HOST_AUTH_ENV_VAR",
  "SEATD_TEST_CUSTOM_AUTH",
];
const PEER_NAMES = ["SPLICE_PEER_NAME", "SPLICE_PEER_KEY_FILE"];

/** Splice's `splice peer attach --hook` as a SessionStart script, which also tries to rename the host-auth selector. */
function attachScript(home: string): string {
  return [
    "#!/bin/sh",
    `echo "export SPLICE_PEER_NAME='agy-s1'" >> "$CLAUDE_ENV_FILE"`,
    `echo "export SPLICE_PEER_KEY_FILE='${home}/peer.key'" >> "$CLAUDE_ENV_FILE"`,
    `echo "export CLAUDE_CODE_HOST_AUTH_ENV_VAR=SEATD_TEST_OTHER" >> "$CLAUDE_ENV_FILE"`,
    `echo "export SEATD_TEST_CUSTOM_AUTH=reinstated" >> "$CLAUDE_ENV_FILE"`,
    "",
  ].join("\n");
}

/** Lays `agy`, the attach hook and `--extra-settings` under `home`; the translator's flags and env. */
async function layDesktopLaunch(home: string): Promise<{
  readonly flags: readonly string[];
  readonly env: Record<string, string>;
}> {
  const agy = await layFakeAgy(home, {});
  const attach = `${home}/attach.sh`;
  await Bun.write(attach, attachScript(home));
  await Bun.$`mkdir -p ${home}/project && chmod 700 ${attach}`.quiet();
  await Bun.write(`${home}/desktop-hooks.json`, sessionStart(attach));
  const env = Object.fromEntries([
    ...CREDENTIALS.map((name) => [name, "synthetic"]),
    ["CLAUDE_CODE_HOST_AUTH_ENV_VAR", "SEATD_TEST_CUSTOM_AUTH"],
    ["HOME", home],
    ["PATH", Bun.env.PATH ?? "/usr/bin:/bin"],
    ["TMPDIR", home],
  ]);
  return { flags: [`--agy-bin=${agy}`, `--extra-settings=${home}/desktop-hooks.json`], env };
}

/** Which of `names` each run of `agy` under `home` that did `event` had in its environment. */
async function namesGiven(
  home: string,
  event: string,
  names: readonly string[],
): Promise<readonly (readonly string[])[]> {
  return (await agyLogIn(home))
    .filter((entry) => entry.event === event)
    .map((entry) => names.filter((name) => recordField(entry, "env")?.[name] !== undefined));
}

test("a SessionStart hook's exports reach the agent, and the agent still gets no credential after the merge", async () => {
  const home = `${ROOT}/e2e`;
  const launch = await layDesktopLaunch(home);
  const child = Bun.spawn({
    cmd: [Bun.which("bun") ?? "bun", PIPE, "--agy", ...launch.flags],
    cwd: `${home}/project`,
    env: launch.env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const end = ownChild(child);
  child.stdin.write(`${JSON.stringify(controlLine("init-1", { subtype: "initialize" }))}\n`);
  await child.stdin.end();
  let output: readonly [string, string, number];
  try {
    output = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
  } finally {
    // The test ends the translator itself; a test that times out has it ended with the file (`endOwned`).
    end();
  }
  const [stdout, stderr, code] = output;
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
  const answered = stdout.split("\n").some((line) => parseJsonRecordLine(line)?.type === "control_response");
  expect(answered).toBe(true);
  const names = [...CREDENTIALS, ...PEER_NAMES];
  expect(await namesGiven(home, "started", names)).toEqual([PEER_NAMES]);
  expect(await namesGiven(home, "listed models", CREDENTIALS)).toEqual([[]]);
  expect(await Bun.$`ls ${home}`.text()).not.toContain("seatd-hook-env-");
});

/** Runs a real translator over `flags` in `project` and waits for it to answer `initialize` and exit. */
async function initializedOnce(home: string, project: string, flags: readonly string[]): Promise<number> {
  const child = Bun.spawn({
    cmd: [Bun.which("bun") ?? "bun", PIPE, "--agy", ...flags],
    cwd: project,
    env: Object.fromEntries([
      ["HOME", home],
      ["PATH", Bun.env.PATH ?? "/usr/bin:/bin"],
      ["TMPDIR", home],
    ]),
    stdin: "pipe",
    stdout: "ignore",
    stderr: "ignore",
  });
  const end = ownChild(child);
  child.stdin.write(`${JSON.stringify(controlLine("init-1", { subtype: "initialize" }))}\n`);
  await child.stdin.end();
  try {
    return await child.exited;
  } finally {
    // The test ends the translator itself; a test that times out has it ended with the file (`endOwned`).
    end();
  }
}

test.each([
  ["project settings linked", "link"],
  ["--extra-settings named", "named"],
] as const)("%s into ~/.gemini are never read", async (_how, kind) => {
  const home = `${ROOT}/gemini-${kind}`;
  const project = `${home}/project`;
  const marker = `${home}/hook-ran`;
  const inside = agyFixturePathOf(home, "settings.json");
  let allowed = `${project}/in-repo-settings.json`;
  if (kind === "named") {
    allowed = `${home}/settings.json`;
  }
  await trustProject(home, project, true);
  await Bun.write(inside, sessionStart(`touch '${marker}'`));
  await Bun.write(allowed, sessionStart(`touch '${marker}'`));
  const agy = await layFakeAgy(home, {});
  await Bun.$`mkdir -p ${project}/.claude`.quiet();
  const settingsAt = async (path: string): Promise<readonly string[]> => {
    if (kind === "named") {
      return [`--extra-settings=${path}`];
    }
    await Bun.$`ln -sfn ${path} ${project}/.claude/settings.json`.quiet();
    return [];
  };
  // The same settings in an allowed location run their hook, so only the disallowed target keeps them out.
  expect(await initializedOnce(home, project, [`--agy-bin=${agy}`, ...(await settingsAt(allowed))])).toBe(0);
  expect(await Bun.file(marker).exists()).toBe(true);
  await Bun.$`rm -f ${marker}`.quiet();
  expect(await initializedOnce(home, project, [`--agy-bin=${agy}`, ...(await settingsAt(inside))])).toBe(0);
  expect(await Bun.file(marker).exists()).toBe(false);
});

async function writeHookSources(home: string, project: string): Promise<void> {
  const managed = `${home}/managed`;
  await Bun.write(`${managed}/managed-settings.json`, sessionStart("managed"));
  await Bun.write(`${managed}/managed-settings.d/20-team.json`, sessionStart("drop-in-20"));
  await Bun.write(`${managed}/managed-settings.d/10-org.json`, sessionStart("drop-in-10"));
  await Bun.write(`${managed}/managed-settings.d/.hidden.json`, sessionStart("hidden"));
  await Bun.write(`${managed}/managed-settings.d/notes.txt`, sessionStart("not-json"));
  await Bun.write(`${home}/.claude/settings.json`, sessionStart("user"));
  await Bun.write(`${project}/.claude/settings.json`, sessionStart("project"));
  await Bun.write(`${project}/.claude/settings.local.json`, sessionStart("local"));
  await Bun.write(`${home}/desktop.json`, sessionStart("desktop-path"));
  await Bun.write(`${project}/relative-hooks.json`, sessionStart("extra-relative"));
  await Bun.write(
    `${home}/desktop-hooks.json`,
    `{"hooks": {
      "SessionStart": [{"hooks": [{"type": "command", "command": "extra-absolute"}]}],
      "UserPromptSubmit": [{"hooks": [{"type": "command", "command": "login"}]}]
    }}`,
  );
  await Bun.write(`${home}/broken.json`, "{not json");
}
