import { afterAll, expect, test } from "bun:test";
import { agyFixturePathOf } from "../adapters/agy-state/_agy-state-fixture.ts";
import { controlLine } from "./_acp-fake.ts";
import { endOwned, ownChild } from "./_acp-owned-processes.ts";
import { readHookTable } from "./acp-hook-settings.adapter.ts";
import { commandsFor } from "./acp-hook-settings.policy.ts";
import { parseJsonRecordLine } from "./acp-json.policy.ts";

/*
 * The settings sources a real `seatd-pipe --acp` reads its hooks from, in Claude Code's order: user, project, local,
 * Desktop's `--settings` (a path or inline JSON) and each `--extra-settings` file. Then the whole program: a real
 * SessionStart hook writes Splice's peer names to CLAUDE_ENV_FILE before the agent starts, and the agent (a probe
 * script) gets them, but none of the translator's credentials, though the hook tried to rename the host-auth selector.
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
  const table = await readHookTable({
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
  const table = await readHookTable({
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

/** A probe agent: writes which of `names` it was started with, one per line, to `report`, then answers each request. */
function probeAgent(names: readonly string[], report: string): string {
  const checks = names.map((name) => `[ "\${${name}+x}" = x ] && echo ${name} >> '${report}'`);
  return [
    "#!/bin/sh",
    `: > '${report}'`,
    ...checks,
    "while IFS= read -r line; do",
    `  id=$(printf '%s' "$line" | sed -n 's/^{"jsonrpc":"2.0","id":\\([0-9]*\\),.*/\\1/p')`,
    '  [ -n "$id" ] || continue',
    `  printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"sessionId":"agy-1"}}\\n' "$id"`,
    "done",
    "",
  ].join("\n");
}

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

/** Lays the probe agent, the attach hook and `--extra-settings` under `home`; the translator's flags and env. */
async function layDesktopLaunch(home: string): Promise<{
  readonly flags: readonly string[];
  readonly env: Record<string, string>;
  readonly report: string;
}> {
  const agent = `${home}/agent.sh`;
  const attach = `${home}/attach.sh`;
  const report = `${home}/agent-env.txt`;
  await Bun.write(agent, probeAgent([...CREDENTIALS, ...PEER_NAMES], report));
  await Bun.write(attach, attachScript(home));
  await Bun.$`mkdir -p ${home}/project && chmod 700 ${agent} ${attach}`.quiet();
  await Bun.write(`${home}/desktop-hooks.json`, sessionStart(attach));
  const env = Object.fromEntries([
    ...CREDENTIALS.map((name) => [name, "synthetic"]),
    ["CLAUDE_CODE_HOST_AUTH_ENV_VAR", "SEATD_TEST_CUSTOM_AUTH"],
    ["HOME", home],
    ["PATH", Bun.env.PATH ?? "/usr/bin:/bin"],
    ["TMPDIR", home],
  ]);
  const flags = [`--acp-bin=${agent}`, `--extra-settings=${home}/desktop-hooks.json`, "--agy-reads=off"];
  return { flags, env, report };
}

test("a SessionStart hook's exports reach the agent, and the agent still gets no credential after the merge", async () => {
  const home = `${ROOT}/e2e`;
  const launch = await layDesktopLaunch(home);
  const child = Bun.spawn({
    cmd: [Bun.which("bun") ?? "bun", PIPE, "--acp", ...launch.flags],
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
  expect((await Bun.file(launch.report).text()).trim().split("\n")).toEqual(PEER_NAMES);
  expect(await Bun.$`ls ${home}`.text()).not.toContain("seatd-hook-env-");
});

/** Runs a real translator over `flags` in `project` and waits for it to answer `initialize` and exit. */
async function initializedOnce(home: string, project: string, flags: readonly string[]): Promise<number> {
  const child = Bun.spawn({
    cmd: [Bun.which("bun") ?? "bun", PIPE, "--acp", ...flags],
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
] as const)("%s into ~/.gemini are never read, with --agy-reads=off or not", async (_how, kind) => {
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
  const agent = `${home}/agent.sh`;
  await Bun.write(agent, probeAgent([], `${home}/agent-env.txt`));
  await Bun.$`mkdir -p ${project}/.claude && chmod 700 ${agent}`.quiet();
  const settingsAt = async (path: string): Promise<readonly string[]> => {
    if (kind === "named") {
      return [`--extra-settings=${path}`];
    }
    await Bun.$`ln -sfn ${path} ${project}/.claude/settings.json`.quiet();
    return [];
  };
  // The same settings in an allowed location run their hook, so only the disallowed target keeps them out.
  expect(await initializedOnce(home, project, [`--acp-bin=${agent}`, ...(await settingsAt(allowed))])).toBe(
    0,
  );
  expect(await Bun.file(marker).exists()).toBe(true);
  await Bun.$`rm -f ${marker}`.quiet();
  for (const mode of [[], ["--agy-reads=off"]]) {
    const flags = [`--acp-bin=${agent}`, ...mode, ...(await settingsAt(inside))];
    expect(await initializedOnce(home, project, flags)).toBe(0);
    expect(await Bun.file(marker).exists()).toBe(false);
  }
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
