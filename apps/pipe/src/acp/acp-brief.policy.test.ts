import { expect, test } from "bun:test";
import type { JsonRecord } from "./acp.types.ts";
import { type BriefInput, desktopPromptOf, sessionBriefOf } from "./acp-brief.policy.ts";

/*
 * The session brief gives the agent what a Claude session in Claude Desktop is given, with nothing shortened: these
 * protect that Desktop's prompt, each server's instructions and each always-loaded tool's description and schema
 * arrive whole, that every other tool is named with where its whole definition is, and that model ids are either
 * listed or said to be missing.
 */

/** How often a filler sentence repeats, so each text is far longer than anything the bridge once clipped to. */
const LONG_REPEATS = 1500;
const DESKTOP_PROMPT = `Desktop law alpha.\n${"Every sentence of Desktop's prompt matters. ".repeat(LONG_REPEATS)}\nDesktop law omega.`;
const START_DESCRIPTION = `Start a new session.\n\n${"A long paragraph on initiation and context. ".repeat(LONG_REPEATS)}Pass \`model\` as an id.`;
const START_SCHEMA: JsonRecord = {
  $schema: "http://json-schema.org/draft-07/schema#",
  type: "object",
  additionalProperties: false,
  required: ["title", "initiation"],
  properties: {
    title: { type: "string", description: "Under 60 chars." },
    initiation: { type: "string", enum: ["offer", "user_asked", "own_initiative"] },
    model: { type: "string", description: "A model id exactly as listed." },
    effort: { type: "string" },
  },
};
const SESSION_INSTRUCTIONS = `A session you start reports back with a note.\n${"More on notes. ".repeat(LONG_REPEATS)}End of instructions.`;

function input(overrides: Partial<BriefInput> = {}): BriefInput {
  return {
    desktopPrompt: DESKTOP_PROMPT,
    servers: [
      {
        name: "ccd_session",
        instructions: SESSION_INSTRUCTIONS,
        tools: [
          {
            name: "start_session",
            description: START_DESCRIPTION,
            inputSchema: START_SCHEMA,
            _meta: { "anthropic/alwaysLoad": true },
          },
          { name: "list_start_targets", description: "Lists places.", inputSchema: { type: "object" } },
        ],
      },
      { name: "exa", instructions: undefined, tools: undefined },
    ],
    offServerNames: ["ast-grep"],
    models: { kind: "desktop", ids: ["claude-fable-5-2", "claude-opus-5-5"] },
    memory: "## Claude Memory Files\n\nMemory law zeta-41.",
    skillIndex: "## Skills\n\n- deploy: ships it",
    ...overrides,
  };
}

const own =
  "Your own configuration has an MCP server of this name, and that one is the server your calls reach";

test("the folder brief includes Desktop's whole prompt and instructions but defers tools not always loaded", () => {
  const brief = sessionBriefOf(input()) ?? "";

  expect(brief).toContain(DESKTOP_PROMPT);
  expect(brief).not.toContain(own);
  expect(brief).toContain(
    "These are the model ids Claude Desktop accepts, exactly as written. Pass one whole wherever a tool takes `model`: `claude-fable-5-2`, `claude-opus-5-5`.",
  );

  expect(brief).toContain(SESSION_INSTRUCTIONS);
  expect(brief).toContain(START_DESCRIPTION);
  const encoded = brief.split("\x60\x60\x60json\n")[1]?.split("\n\x60\x60\x60")[0] ?? "null";
  expect(JSON.parse(encoded)).toEqual(START_SCHEMA);
  const servers = input()
    .servers.toReversed()
    .map((server) => ({
      ...server,
      tools: server.tools?.toReversed().map((tool) => {
        if (tool.name !== "start_session") {
          return tool;
        }
        return { ...tool, inputSchema: Object.fromEntries(Object.entries(START_SCHEMA).reverse()) };
      }),
    }));
  expect(sessionBriefOf(input({ servers }))).toBe(brief);
  expect(brief).toContain(
    "`ccd_session` tool `start_session` (Claude Desktop's `mcp__ccd_session__start_session`)",
  );
  expect(brief).toContain("Memory law zeta-41.");
  expect(brief).toContain("- deploy: ships it");
  expect(brief).toContain("Tools of `ccd_session` to read before the first call: `list_start_targets`.");
  expect(brief).toContain("read that file before your first call to the tool");
  expect(brief).not.toContain("Lists places.");
  expect(brief).toContain("### Server `exa`");
  expect(brief).toContain(
    "They are in its folder, `<appDataDir>/mcp/exa/` (`instructions.md` when it gives any, and one schema file per tool)",
  );
  expect(brief).toContain("their tools cannot be called here: `ast-grep`.");
  expect(brief).toContain(
    '`call_mcp_tool` (`ServerName: "<server>"`, `ToolName: "<tool>"`, `Arguments: { ... }`)',
  );
});

test("server provenance and tool spelling survive Desktop name normalization", () => {
  const servers = [
    { name: "exa", instructions: undefined, tools: undefined, isAgentsOwn: true },
    {
      name: "Claude Browser",
      instructions: undefined,
      tools: [{ name: "navigate", description: "Opens a page.", _meta: { "anthropic/alwaysLoad": true } }],
    },
  ];
  const brief = sessionBriefOf(input({ servers })) ?? "";
  expect(brief).toContain(`### Server \`exa\`\n\n${own}`);
  expect(brief).toContain(
    "#### `Claude Browser` tool `navigate` (Claude Desktop's `mcp__Claude_Browser__navigate`)",
  );
});

test("without Desktop model ids the brief gives the gateway's or says why there are none; with nothing to say there is no brief", () => {
  expect(sessionBriefOf(input({ models: { kind: "gateway", ids: ["claude-opus-5-5"] } }))).toContain(
    "Claude Desktop gave this session no list of model ids, so these are the ids its gateway serves, exactly as written. Pass one whole wherever a tool takes `model`: `claude-opus-5-5`.",
  );
  const missing = sessionBriefOf(
    input({
      models: { kind: "none", reason: "Claude Desktop passed none, and the gateway answered HTTP 400." },
    }),
  );
  expect(missing).toContain(
    "No list of model ids reached this session: Claude Desktop passed none, and the gateway answered HTTP 400.",
  );
  expect(missing).toContain("leave `model` out so the session inherits, and say that you did");
  expect(
    sessionBriefOf({
      desktopPrompt: undefined,
      servers: [],
      offServerNames: [],
      models: { kind: "desktop", ids: ["claude-opus-5-5"] },
      memory: undefined,
      skillIndex: undefined,
    }),
  ).toBeUndefined();
});

test("Desktop's systemPrompt and appendSystemPrompt are both taken as sent, in that order", () => {
  expect(
    desktopPromptOf({
      systemPrompt: "Replacement prompt.  ",
      appendSystemPrompt: ["First note.", "  ", "Second."],
    }),
  ).toBe("Replacement prompt.  \n\nFirst note.\n\nSecond.");
  const header = "x-anthropic-billing-header: cc_version=2.1.284.abc; cc_entrypoint=sdk-cli;";
  expect(desktopPromptOf({ systemPrompt: [header, "Keep this."] })).toBe("Keep this.");
  expect(desktopPromptOf({ systemPrompt: `${header}\nKeep this.` })).toBe("Keep this.");
  expect(desktopPromptOf({ systemPrompt: `Example ${header}` })).toBe(`Example ${header}`);
  expect(desktopPromptOf({ appendSystemPrompt: "  " })).toBeUndefined();
  expect(desktopPromptOf({ systemPrompt: { type: "preset", preset: "claude_code" } })).toBeUndefined();
});
