import { controlLine, createLineStream } from "./_acp-fake.ts";
import { createFakeAgy, type FakeAgy, ROSTER_RESULT } from "./_acp-fake-connection.ts";
import type { AcpSessionDeps, AgentAnswer, JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, stringField, wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * What the session-brief tests share: what a fake Claude Desktop hands a session at `initialize` (its system prompt,
 * a server with instructions, an always-loaded tool and one that is not), the model ids it accepts, an `agy` that
 * takes every open, and the readers of what `agy` was given.
 */

const ARGV = ["--model=claude-antigravity--gem-4-neon"];
/** How often a filler sentence repeats, so each text is far longer than anything the bridge once clipped to. */
const LONG_REPEATS = 900;
const SYSTEM_PROMPT = `Desktop system law alpha.\n${"A sentence of Desktop's own prompt. ".repeat(LONG_REPEATS)}Desktop system law omega.`;
const APPEND_PROMPT =
  "Desktop appended law kappa-93: a session you start wakes you with a note when it ends a turn.";
const SESSION_INSTRUCTIONS = `Sessions report back.\n${"More on how notes arrive. ".repeat(LONG_REPEATS)}End of ccd_session instructions.`;
const START_DESCRIPTION = `Start a session.\n\n${"On initiation, context and model. ".repeat(LONG_REPEATS)}Pass \`model\` as an id.`;
// The brief orders object keys recursively. The server's required and enum arrays stay in order.
const START_SCHEMA: JsonRecord = {
  additionalProperties: false,
  properties: {
    initiation: { enum: ["offer", "user_asked", "own_initiative"], type: "string" },
    model: { description: "A model id exactly as listed.", type: "string" },
    title: { description: "Under 60 chars.", type: "string" },
  },
  required: ["title", "initiation"],
  type: "object",
};
const MANIFESTS = wireObject([
  [
    "ccd_session",
    {
      initializeResult: { protocolVersion: "2025-11-25", instructions: SESSION_INSTRUCTIONS },
      toolsListResult: {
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
    },
  ],
  ["ccd_view", { toolsListResult: { tools: [{ name: "show_pane", description: "Shows a pane." }] } }],
]);
const MODEL_IDS = ["claude-fable-5-2", "claude-opus-5-5"];
const DESKTOP_SESSION = "claude-sess-1";
/** What a resumed Desktop session's transcript holds: one turn. */
const PRIOR_TRANSCRIPT = [
  JSON.stringify({
    type: "user",
    uuid: "prior-u1",
    parentUuid: null,
    sessionId: DESKTOP_SESSION,
    message: { role: "user", content: "We are shipping seatd." },
  }),
  JSON.stringify({
    type: "assistant",
    uuid: "prior-a1",
    parentUuid: "prior-u1",
    sessionId: DESKTOP_SESSION,
    message: { role: "assistant", content: [{ type: "text", text: "Release notes drafted." }] },
  }),
].join("\n");

function initLine(sdkMcpServers: readonly string[] = ["ccd_session"]): JsonRecord {
  return controlLine("init-1", {
    subtype: "initialize",
    sdkMcpServers: [...sdkMcpServers],
    sdkMcpServerManifests: MANIFESTS,
    systemPrompt: SYSTEM_PROMPT,
    appendSystemPrompt: APPEND_PROMPT,
  });
}

function userLine(uuid: string, content: string): JsonRecord {
  return { type: "user", uuid, message: { role: "user", content } };
}

function callsOf(agy: FakeAgy, method: string): readonly JsonRecord[] {
  return agy.calls.filter((call) => call.method === method).map((call) => call.params);
}

function promptTextOf(params: JsonRecord | undefined): string {
  return arrayField(params, "prompt")
    .filter(isJsonRecord)
    .map((block) => stringField(block, "text") ?? "")
    .join("");
}

/** What a prompt told `agy` beside the person's words. */
function contextOf(params: JsonRecord | undefined): string {
  return arrayField(params, "context").join("\n");
}

/** An `agy` that takes every open and ends every turn at once. */
function plainAgy(): FakeAgy {
  return createFakeAgy((method): AgentAnswer => {
    if (method === "open" || method === "reopen") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "prompt") {
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    return { kind: "result", result: {} };
  });
}

async function runLines(deps: AcpSessionDeps, lines: readonly JsonRecord[]): Promise<void> {
  const stdin = createLineStream();
  const running = runAcpSession(deps, stdin.iterable);
  for (const line of lines) {
    stdin.push(line);
  }
  stdin.end();
  await running;
}

/** A whole Desktop session over `deps` whose one message is `text`. */
async function runTurn(deps: AcpSessionDeps, text: string): Promise<void> {
  await runLines(deps, [
    controlLine("init-1", { subtype: "initialize", sdkMcpServers: ["ccd_turn"] }),
    userLine(`u-${text}`, text),
  ]);
}

/** What a whole brief holds of this scene, by name. */
const WHOLE_PARTS: readonly (readonly [string, string])[] = [
  ["Desktop's system prompt", SYSTEM_PROMPT],
  ["Desktop's appended prompt", APPEND_PROMPT],
  ["the server's instructions", SESSION_INSTRUCTIONS],
  ["the always-loaded tool's description", START_DESCRIPTION],
  ["the always-loaded tool's schema", JSON.stringify(START_SCHEMA)],
  ["Desktop's model ids", "`claude-fable-5-2`, `claude-opus-5-5`"],
];

/** The parts of a whole brief that `text` lacks or holds cut; none when it holds every one whole. */
function missingFrom(text: string | undefined): readonly string[] {
  return WHOLE_PARTS.filter(([, part]) => text?.includes(part) !== true).map(([name]) => name);
}

export {
  ARGV,
  callsOf,
  contextOf,
  DESKTOP_SESSION,
  initLine,
  MODEL_IDS,
  missingFrom,
  PRIOR_TRANSCRIPT,
  plainAgy,
  promptTextOf,
  runLines,
  runTurn,
  userLine,
};
