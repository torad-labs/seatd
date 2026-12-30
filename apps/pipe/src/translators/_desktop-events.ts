import { wireObject } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import { a, session, uuid } from "./_desktop-samples.ts";
import { capabilities, type envelopes, type nested, systems } from "./desktop-events.policy.ts";
import { desktopKeys } from "./desktop-keys.policy.ts";
import { readDesktopOutput } from "./desktop-wire.policy.ts";

const fields: JsonRecord = {
  model: "example-model",
  cwd: ".",
  capabilities: [],
  permissionMode: "default",
  [desktopKeys.sessionId]: session,
  [desktopKeys.parentToolUseId]: null,
  status: "running",
  message: "offline",
  [desktopKeys.retryDelayMs]: 250,
  error: "offline",
  [desktopKeys.errorStatus]: 429,
  commands: [],
  state: "running",
  title: "review",
  summary: "example",
  [desktopKeys.toolUseId]: "call-7",
  description: "example",
  [desktopKeys.hookId]: "hook-7",
  [desktopKeys.hookEvent]: "PreToolUse",
  stderr: "",
  output: "",
  [desktopKeys.exitCode]: 1,
  outcome: "error",
  [desktopKeys.taskId]: "task-7",
  [desktopKeys.taskType]: "local_bash",
  [desktopKeys.outputFile]: "review.txt",
  usage: { [desktopKeys.inputTokens]: 1 },
  patch: { status: "running" },
  tokens: 8,
  op: "refresh",
  component: "demo",
  [desktopKeys.sdkHostOnly]: true,
};
function fromFields(keys: readonly string[]): JsonRecord {
  return wireObject(keys.filter((key) => key !== "uuid").map((key) => [key, fields[key]] as const));
}
const nestedData: Record<keyof typeof nested, JsonRecord> = {
  [desktopKeys.messageStart]: {
    message: { id: "message-1", role: "assistant", type: "message", content: [] },
  },
  [desktopKeys.messageDelta]: { delta: { [desktopKeys.stopReason]: "stop_sequence" } },
  [desktopKeys.messageStop]: {},
  [desktopKeys.contentBlockStart]: { index: 0, [desktopKeys.contentBlock]: { type: "text", text: "" } },
  [desktopKeys.contentBlockStop]: { index: 0 },
  [desktopKeys.contentBlockDelta]: { index: 0, delta: { type: "text_delta", text: "A" } },
  [desktopKeys.textDelta]: { text: "A" },
  [desktopKeys.thinkingDelta]: { thinking: "example" },
  [desktopKeys.signatureDelta]: { signature: "" },
  [desktopKeys.citationsDelta]: {
    citation: { type: "char_location", [desktopKeys.startCharIndex]: 0, [desktopKeys.endCharIndex]: 1 },
  },
  [desktopKeys.inputJsonDelta]: { [desktopKeys.partialJson]: "{}" },
  text: { text: "A" },
  thinking: { thinking: "example" },
  [desktopKeys.redactedThinking]: { data: "" },
  [desktopKeys.toolUse]: { id: "call-7", name: "Read", input: { path: "review.txt" } },
  [desktopKeys.toolResult]: {
    content: "offline",
    [desktopKeys.toolUseId]: "call-7",
    [desktopKeys.isError]: true,
  },
  [desktopKeys.serverToolUse]: { id: "server-7", name: "sample", input: {} },
  image: { source: { type: "base64", [desktopKeys.mediaType]: "image/png", data: "" } },
  document: { source: { type: "text", [desktopKeys.mediaType]: "text/plain", data: "example" } },
};
const incoming: Partial<Record<keyof typeof envelopes, JsonRecord>> = {
  [desktopKeys.commandLifecycle]: { [desktopKeys.commandUuid]: a, state: "queued" },
  user: { message: { role: "user", content: "A" }, isReplay: true },
  assistant: { message: { role: "assistant", content: [{ type: "text", text: "A" }] } },
  [desktopKeys.streamEvent]: { event: { type: "message_stop" } },
  system: { subtype: "session_state_changed", state: "running" },
  result: {
    [desktopKeys.isError]: true,
    subtype: "error_during_execution",
    [desktopKeys.userMessageUuid]: a,
    result: "offline",
  },
  [desktopKeys.toolProgress]: {
    [desktopKeys.toolUseId]: "call-7",
    [desktopKeys.toolName]: "Read",
    [desktopKeys.taskId]: "task-7",
  },
  [desktopKeys.toolUseSummary]: { summary: "offline", [desktopKeys.precedingToolUseIds]: ["call-7"] },
  [desktopKeys.authStatus]: { isAuthenticating: false, output: [] },
  [desktopKeys.promptSuggestion]: { suggestion: "example" },
  [desktopKeys.rateLimitEvent]: { [desktopKeys.rateLimitInfo]: { status: "rejected" } },
  [desktopKeys.keepAlive]: { mark: "offline" },
  [desktopKeys.transcriptMirror]: { filePath: "review.txt", entries: [] },
  [desktopKeys.activeGoal]: { goal: "example" },
  [desktopKeys.autocompactState]: { state: "running" },
  [desktopKeys.conversationReset]: { [desktopKeys.sessionId]: session },
};
const FIRST_EVENT = 1000;
interface Example {
  group: string;
  name: string;
  frame: JsonRecord;
  variants: readonly string[];
}
function role(type: string): "user" | "assistant" {
  if (["tool_result", "image", "document"].includes(type)) {
    return "user";
  }
  return "assistant";
}
function examples(): Example[] {
  const cases: { group: string; name: string; frame: JsonRecord; variants: readonly string[] }[] = [];
  function add(group: string, name: string, body: JsonRecord): void {
    const frame = { [desktopKeys.sessionId]: session, uuid: uuid(FIRST_EVENT + cases.length), ...body };
    const read = readDesktopOutput(JSON.stringify(frame));
    cases.push({ group, name, frame, variants: read?.variants ?? [] });
  }
  for (const [type, body] of Object.entries(incoming)) {
    add("frames", type, { type, ...body });
  }
  for (const [subtype, keys] of Object.entries(systems)) {
    add("system", `system/${subtype}`, { type: "system", subtype, ...fromFields(keys) });
  }
  for (const name of Object.keys(capabilities)) {
    add("capabilities", name, { type: "system", subtype: "init", capabilities: [name] });
  }
  for (const [type, body] of Object.entries(nestedData)) {
    const part = { type, ...body };
    if (type.startsWith("message_") || type.startsWith("content_block_")) {
      add("nested", type, { type: "stream_event", event: part });
    } else if (type.endsWith("_delta")) {
      add("nested", type, {
        type: "stream_event",
        event: { type: "content_block_delta", index: 0, delta: part },
      });
    } else {
      add("nested", type, {
        type: role(type),
        message: {
          role: role(type),
          content: [part],
        },
      });
    }
  }
  return cases;
}

export { examples };
