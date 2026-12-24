import { askOf, questionOf, updateOf } from "./_acp-fake-connection.ts";
import type { JsonRecord } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";
import type { AgyNews } from "./agy-connection.types.ts";

/*
 * Everything `agy`'s driver tells the session (`agy-connection.types.ts`), each with an example. The sweep in
 * `acp-agent-surface.service.test.ts` declares what the session does with each; the session model draws its agent
 * operations from the same examples.
 */

/** Every update the driver draws `agy`'s turn with (`adapters-v2/agy/agy-news.policy.ts`), each with an example. */
const SESSION_UPDATES: ReadonlyMap<string, JsonRecord> = new Map<string, JsonRecord>([
  ["agent_message_chunk", { content: { type: "text", text: "Working on it." } }],
  ["agent_thought_chunk", { content: { type: "text", text: "Thinking it over." } }],
  [
    "tool_call",
    {
      toolCallId: "call-1",
      name: "view_file",
      title: "view_file",
      kind: "read",
      status: "pending",
      rawInput: wireObject([["AbsolutePath", "/workspace/project/README.md"]]),
    },
  ],
  ["tool_call_update", { toolCallId: "call-1", status: "completed", rawOutput: "read" }],
  [
    "usage_update",
    { inputTokens: 1000, outputTokens: 200, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 },
  ],
]);

function updateRecord(kind: string): JsonRecord {
  return { sessionUpdate: kind, ...SESSION_UPDATES.get(kind) };
}

/** `agy` asks for leave to run a command, in the call `id`. */
function commandAsk(id: string): AgyNews {
  return askOf({
    toolCallId: id,
    name: "run_command",
    title: "run_command",
    kind: "execute",
    rawInput: wireObject([["CommandLine", "ls"]]),
  });
}

/** `agy` asks the person one question of two choices, in the call `id`. */
function choiceQuestion(id: string): AgyNews {
  return questionOf(id, [{ question: "Which way?", options: ["Left", "Right"] }]);
}

/** What the session does with one thing `agy` says, as the sweep observes it. */
interface Disposition {
  /** What Desktop is sent beyond what the same turn sends without it, by contract key. */
  readonly frames: readonly string[];
  /** What `agy` is told by the end, when it asked. */
  readonly reply?: "allow" | "refuse" | "reply";
}

interface SurfaceRow {
  readonly name: string;
  readonly news: AgyNews;
  /** What `agy` says first, in the baseline too, when the row is about what follows it. */
  readonly setup?: AgyNews;
}

function updateRow(kind: string): SurfaceRow {
  return { name: kind, news: updateOf(updateRecord(kind)) };
}

export type { Disposition, SurfaceRow };
export { choiceQuestion, commandAsk, SESSION_UPDATES, updateRecord, updateRow };
