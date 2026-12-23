import { afterAll, expect, test } from "bun:test";
import { agyFixturePathOf } from "../adapters/agy-state/_agy-state-fixture.ts";
import { controlLine } from "./_acp-fake.ts";
import { endOwned, ownChild } from "./_acp-owned-processes.ts";
import type { JsonRecord } from "./acp.types.ts";
import {
  arrayField,
  isJsonRecord,
  parseJsonRecordLine,
  recordField,
  stringField,
} from "./acp-json.policy.ts";

const PIPE = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));

afterAll(endOwned);
const CONFIG = "config/mcp_config.json";

/** Runs the real translator once with a single control line and returns its answer's body. */
async function controlAnswerOf(options: {
  readonly home: string;
  readonly cwd?: string;
  readonly flags: readonly string[];
  readonly line: JsonRecord;
  readonly env?: readonly (readonly [string, string])[] | undefined;
}): Promise<JsonRecord> {
  const bun = Bun.which("bun");
  if (bun === null) {
    throw new Error("bun is not on PATH");
  }
  const child = Bun.spawn({
    cmd: [bun, PIPE, "--agy", ...options.flags],
    cwd: options.cwd ?? process.cwd(),
    env: Object.fromEntries([
      ["HOME", options.home],
      ["PATH", Bun.env.PATH ?? "/usr/bin:/bin"],
      ...(options.env ?? []),
    ]),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const end = ownChild(child);
  child.stdin.write(`${JSON.stringify(options.line)}\n`);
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
  if (code !== 0) {
    throw new Error(`the translator exited ${code}: ${stderr}`);
  }
  const message = stdout
    .split("\n")
    .map(parseJsonRecordLine)
    .find((line) => line?.type === "control_response");
  const response = recordField(recordField(message, "response"), "response");
  if (response === undefined) {
    throw new Error("the translator did not answer the control line");
  }
  return response;
}

async function connectorNamesOf(home: string, flags: readonly string[]): Promise<readonly string[]> {
  const response = await controlAnswerOf({
    home,
    flags,
    line: controlLine("status", { subtype: "mcp_status" }),
  });
  return arrayField(response, "mcpServers")
    .filter(isJsonRecord)
    .map((row) => stringField(row, "name"))
    .filter((name) => name !== undefined);
}

test("readback uses the default Gemini config only in session mode and still runs in off mode", async () => {
  const home = `/tmp/seatd-acp-reads-${crypto.randomUUID()}`;
  const override = `${home}/operator-config.json`;
  try {
    await Bun.write(agyFixturePathOf(home, CONFIG), '{"mcpServers":{"implicit":{"command":"unused"}}}');
    await Bun.write(override, '{"mcpServers":{"explicit":{"command":"unused"}}}');
    expect(await connectorNamesOf(home, [])).toEqual(["implicit"]);
    expect(await connectorNamesOf(home, ["--agy-reads=off"])).toEqual([]);
    expect(await connectorNamesOf(home, ["--agy-reads", "off", `--agy-own-mcp-config=${override}`])).toEqual([
      "explicit",
    ]);
  } finally {
    await Bun.$`rm -rf ${home}`.quiet();
  }
});

/** Skills `reload_skills` reports, discovered from Claude roots relative to the given project. */
async function skillNamesOf(options: {
  readonly home: string;
  readonly project: string;
  readonly flags: readonly string[];
  readonly env?: readonly (readonly [string, string])[] | undefined;
}): Promise<readonly string[]> {
  const response = await controlAnswerOf({
    home: options.home,
    cwd: options.project,
    flags: options.flags,
    env: options.env,
    line: controlLine("reload-1", { subtype: "reload_skills" }),
  });
  return arrayField(response, "skills")
    .filter(isJsonRecord)
    .map((row) => stringField(row, "name"))
    .filter((name) => name !== undefined);
}

test("neither read mode follows a skills plugin into a private root, even through a retargeted link", async () => {
  const home = `/tmp/seatd-acp-skills-off-${crypto.randomUUID()}`;
  const project = `${home}/project`;
  const plugin = agyFixturePathOf(home, "desktop-plugin");
  const link = `${home}/plugin-link`;
  const outside = `${home}/outside-plugin`;
  const skills = (configured: string, flags: readonly string[] = []): Promise<readonly string[]> =>
    skillNamesOf({
      home,
      project,
      flags,
      env: [["CLAUDE_CODE_DESKTOP_SKILLS_PLUGIN_DIR", configured]],
    });
  try {
    await Bun.write(`${project}/.git/HEAD`, "ref: refs/heads/main\n");
    // Neither an implicit Gemini root nor the explicitly configured plugin may add a skill.
    await Bun.write(agyFixturePathOf(home, "skills/ghost/SKILL.md"), "# Ghost skill\n");
    await Bun.write(`${plugin}/skills/inside/SKILL.md`, "# Inside skill\n");
    await Bun.write(`${home}/.claude/skills/real-one/SKILL.md`, "# Real skill\n");
    await Bun.write(`${outside}/skills/outside/SKILL.md`, "# Outside skill\n");
    await Bun.$`ln -s ${outside} ${link}`.quiet();
    expect(await skills(outside)).toEqual(["real-one", "outside"]);
    expect(await skills(link)).toEqual(["real-one", "outside"]);

    await Bun.$`ln -sfn ${plugin} ${link}`.quiet();
    expect(await skills(plugin)).toEqual(["real-one"]);
    expect(await skills(link)).toEqual(["real-one"]);
    expect(await skills(plugin, ["--agent-reads=off"])).toEqual(["real-one"]);
    expect(await skills(link, ["--agent-reads=off"])).toEqual(["real-one"]);
  } finally {
    await Bun.$`rm -rf ${home}`.quiet();
  }
});
