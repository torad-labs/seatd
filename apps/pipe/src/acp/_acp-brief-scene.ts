import { controlLine, createFakeAgy, createLineStream, type FakeAgy, ROSTER_RESULT } from "./_acp-fake.ts";
import type { AcpAnswer, AcpSessionDeps, JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField, wireObject } from "./acp-json.policy.ts";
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
const START_SCHEMA: JsonRecord = {
  type: "object",
  additionalProperties: false,
  required: ["title", "initiation"],
  properties: {
    title: { type: "string", description: "Under 60 chars." },
    initiation: { type: "string", enum: ["offer", "user_asked", "own_initiative"] },
    model: { type: "string", description: "A model id exactly as listed." },
  },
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
const NATIVE_HELLO: JsonRecord = {
  agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } },
};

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

function appendOf(params: JsonRecord | undefined): string | undefined {
  const meta = recordField(params, "_meta");
  return stringField(recordField(recordField(meta, "antigravity"), "systemPrompt"), "append");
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

/** An `agy` that takes every open, ends every turn at once, and says whether it takes an appended system prompt. */
function plainAgy(hello: JsonRecord = NATIVE_HELLO): FakeAgy {
  return createFakeAgy((method): AcpAnswer => {
    if (method === "initialize") {
      return { kind: "result", result: hello };
    }
    if (method === "session/new" || method === "session/resume") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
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
  APPEND_PROMPT,
  ARGV,
  appendOf,
  callsOf,
  initLine,
  MODEL_IDS,
  missingFrom,
  NATIVE_HELLO,
  plainAgy,
  promptTextOf,
  runLines,
  userLine,
};
