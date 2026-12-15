import { ROSTER_SESSION_ID } from "./_acp-fake.ts";
import type { JsonRecord } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";

/*
 * Everything an ACP agent can send the client, as the ACP schema names it (agentclientprotocol.com/protocol/schema,
 * read 2026-12-15), and the names the translator itself handles, each with an example of its params. The sweep in
 * `acp-agent-surface.service.test.ts` declares what the translator does with each; the session model draws its agent
 * operations from the same examples.
 */

const SESSION_ID: string = ROSTER_SESSION_ID;
const METHOD_NOT_FOUND = -32_601;

/** Every `session/update` kind the schema defines, then the kinds no version defines, each with an example. */
const SESSION_UPDATES: ReadonlyMap<string, JsonRecord> = new Map<string, JsonRecord>([
  ["user_message_chunk", { content: { type: "text", text: "a message replayed" } }],
  ["agent_message_chunk", { content: { type: "text", text: "Working on it." } }],
  ["agent_thought_chunk", { content: { type: "text", text: "Thinking it over." } }],
  [
    "tool_call",
    {
      toolCallId: "call-1",
      title: "view_file",
      kind: "read",
      status: "pending",
      rawInput: wireObject([["AbsolutePath", "/workspace/project/README.md"]]),
    },
  ],
  ["tool_call_update", { toolCallId: "call-1", status: "completed" }],
  ["plan", { entries: [{ content: "Read the file", priority: "high", status: "pending" }] }],
  ["plan_update", { entries: [{ content: "Read the file", priority: "high", status: "completed" }] }],
  ["plan_removed", {}],
  [
    "available_commands_update",
    { availableCommands: [{ name: "review", description: "Review the change" }] },
  ],
  ["current_mode_update", { currentModeId: "plan" }],
  ["config_option_update", { configOptions: [{ id: "model", currentValue: "gemini-4-argon" }] }],
  ["session_info_update", { title: "A session title" }],
  ["usage_update", { used: 1200, size: 200_000 }],
  ["notice", { message: "The agent has a notice." }],
  ["compaction_update", { status: "started" }],
  ["compaction_summary_chunk", { content: { type: "text", text: "The summary so far." } }],
  ["subagent_update", { subagentId: "sub-1", status: "running" }],
  [
    "session_message",
    { message: { role: "assistant", content: [{ type: "text", text: "A whole message." }] } },
  ],
  ["session_message_chunk", { content: { type: "text", text: "A message chunk." } }],
  ["future_update_kind", { text: "A kind no version of ACP defines." }],
  ["future_silent_kind", { detail: "A kind no version defines, with nothing to show." }],
]);

function updateParams(kind: string): JsonRecord {
  return { sessionId: SESSION_ID, update: { sessionUpdate: kind, ...SESSION_UPDATES.get(kind) } };
}

const PERMISSION_PARAMS: JsonRecord = {
  sessionId: SESSION_ID,
  toolCall: {
    toolCallId: "ask-1",
    title: "run_command",
    kind: "execute",
    rawInput: wireObject([["CommandLine", "ls"]]),
  },
  options: [
    { optionId: "allow", kind: "allow_once", name: "Allow" },
    { optionId: "reject", kind: "reject_once", name: "Reject" },
  ],
};

/** A form of one choice, which Desktop can show as a question card. */
const ELICITATION_PARAMS: JsonRecord = {
  sessionId: SESSION_ID,
  toolCallId: "ask-2",
  mode: "form",
  message: "Which way?",
  requestedSchema: {
    type: "object",
    properties: {
      pick: {
        type: "string",
        title: "Which way?",
        oneOf: [
          { const: "1", title: "Left" },
          { const: "2", title: "Right" },
        ],
      },
    },
  },
};

/** An elicitation by URL, which the client never offered. */
const URL_ELICITATION_PARAMS: JsonRecord = {
  sessionId: SESSION_ID,
  mode: "url",
  message: "Sign in",
  url: "https://example.test/sign-in",
};

/** What the translator does with one message from the agent, as the sweep observes it. */
type Disposition =
  /** Desktop is sent these frames (by contract key, sorted); the agent gets the reply named, if it asked. */
  | { readonly kind: "forwarded"; readonly frames: readonly string[]; readonly reply?: "result" }
  /** Desktop sees nothing, and the agent is answered with a result. */
  | { readonly kind: "answered" }
  /** Desktop sees nothing, and the agent is refused with this JSON-RPC error code. */
  | { readonly kind: "refused"; readonly code: number }
  /**
   * Nothing changes: Desktop sees nothing more, and the agent is answered no differently. `intended` when the
   * protocol or the translator's code decides it, as `reason` says and `cite` names; `gap` when nothing does, a known
   * drop nobody owns, which `reason` states plainly.
   */
  | {
      readonly kind: "dropped";
      readonly verdict: "intended" | "gap";
      readonly reason: string;
      readonly cite: string;
    };

interface SurfaceRow {
  readonly method: string;
  /** A request carries an id the agent waits on; a notification carries none. */
  readonly isRequest: boolean;
  readonly params: JsonRecord | undefined;
  /** Tells apart rows that send the same method with different params. */
  readonly label: string;
  /** A request the agent sends first, in the baseline too, when the row is about what follows it. */
  readonly setup?: JsonRecord;
}

export type { Disposition, SurfaceRow };
export {
  ELICITATION_PARAMS,
  METHOD_NOT_FOUND,
  PERMISSION_PARAMS,
  SESSION_UPDATES,
  URL_ELICITATION_PARAMS,
  updateParams,
};
