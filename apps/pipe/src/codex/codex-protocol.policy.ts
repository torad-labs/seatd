import type { AgyModelEntry, AgyRoster, JsonRecord, ToolCard } from "../acp/acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField, wireObject } from "../acp/acp-json.policy.ts";

/*
 * Pure protocol translation between Claude Desktop stream-json and `codex app-server` v2:
 * - model naming (`claude-oai--6.2-sol` <-> `gpt-6.2-sol`) and `model/list` roster parsing;
 * - `ThreadItem` -> `TurnDrawer` tool updates (`Bash`, `Edit`, `Write`, `Task`, `WebSearch`, `mcp__*`).
 */

const CODEX_MODEL_PREFIX = "claude-oai--";
const CODEX_DEFAULT_CONTEXT_WINDOW = 272_000;
const MODEL_TIER_SUFFIX = /\[\d+[mk]\]$/iu;
const GPT_PREFIX = /^gpt-/iu;
const LEADING_DIGIT = /^\d/u;

/** Converts an upstream Codex model id (`gpt-6.2-sol`) into Desktop's `claude-oai--6.2-sol` id. */
function desktopCodexModelOf(upstream: string, prefix: string = CODEX_MODEL_PREFIX): string {
  return `${prefix}${upstream.replace(GPT_PREFIX, "")}`;
}

/** Resolves a Desktop Codex model id (`claude-oai--6.2-sol[1m]`) to the upstream Codex model name. */
function upstreamCodexModelOf(
  desktopModel: string | undefined,
  roster: AgyRoster,
  prefix: string = CODEX_MODEL_PREFIX,
): string | undefined {
  if (desktopModel === undefined || desktopModel.length === 0) {
    return roster.current;
  }
  let stripped = desktopModel;
  if (stripped.startsWith(prefix)) {
    stripped = stripped.slice(prefix.length);
  }
  stripped = stripped.replace(MODEL_TIER_SUFFIX, "");
  const exact = roster.models.find((entry) => entry.id === stripped);
  if (exact !== undefined) {
    return exact.id;
  }
  const withGpt = roster.models.find((entry) => entry.id === `gpt-${stripped}`);
  if (withGpt !== undefined) {
    return withGpt.id;
  }
  const neutralized = roster.models.find((entry) => entry.id.replace(GPT_PREFIX, "") === stripped);
  if (neutralized !== undefined) {
    return neutralized.id;
  }
  if (LEADING_DIGIT.test(stripped)) {
    return `gpt-${stripped}`;
  }
  return stripped;
}

function modelEntryOf(entry: JsonRecord): AgyModelEntry | undefined {
  const id = stringField(entry, "model") ?? stringField(entry, "id");
  if (id === undefined || id.length === 0 || entry.hidden === true) {
    return undefined;
  }
  const efforts = arrayField(entry, "supportedReasoningEfforts")
    .filter(isJsonRecord)
    .map((effort) => stringField(effort, "reasoningEffort"))
    .filter((name): name is string => name !== undefined && name.length > 0);
  return {
    id,
    label: stringField(entry, "displayName") ?? id,
    efforts,
    defaultEffort: stringField(entry, "defaultReasoningEffort"),
  };
}

/** Parses `codex app-server`'s `model/list` response into the shared `AgyRoster` shape. */
function codexRosterOf(result: JsonRecord): AgyRoster {
  const models: AgyModelEntry[] = [];
  let current: string | undefined;
  for (const entry of arrayField(result, "data").filter(isJsonRecord)) {
    const model = modelEntryOf(entry);
    if (model !== undefined) {
      models.push(model);
      if (entry.isDefault === true) {
        current = model.id;
      }
    }
  }
  return {
    models,
    contextWindow: CODEX_DEFAULT_CONTEXT_WINDOW,
    current: current ?? models[0]?.id,
  };
}

function fileChangeUpdateOf(id: string, entry: JsonRecord): JsonRecord {
  const [first] = arrayField(entry, "changes").filter(isJsonRecord);
  const filePath = stringField(first, "path") ?? "file";
  const diff = stringField(first, "diff") ?? "";
  const changeKind = stringField(first, "kind") ?? "update";
  let toolName = "edit_file";
  if (changeKind === "add" || changeKind === "create") {
    toolName = "write_file";
  }
  return {
    sessionUpdate: "tool_call",
    toolCallId: id,
    name: toolName,
    title: filePath,
    kind: "edit",
    rawInput: wireObject([
      ["Path", filePath],
      ["Content", diff],
      ["Replacement", diff],
    ]),
  };
}

function mcpOrCollabUpdateOf(id: string, kind: string, entry: JsonRecord): JsonRecord | undefined {
  if (kind === "mcpToolCall") {
    const server = stringField(entry, "server") ?? "mcp";
    const tool = stringField(entry, "tool") ?? "call";
    return {
      sessionUpdate: "tool_call",
      toolCallId: id,
      name: "call_mcp_tool",
      title: `${server}/${tool}`,
      kind: "other",
      rawInput: wireObject([
        ["ServerName", server],
        ["ToolName", tool],
        ["Arguments", recordField(entry, "arguments") ?? {}],
      ]),
    };
  }
  if (kind === "collabAgentToolCall" || kind === "subAgentActivity") {
    const role = stringField(entry, "tool") ?? stringField(entry, "kind") ?? "Subagent";
    return {
      sessionUpdate: "tool_call",
      toolCallId: id,
      name: "invoke_subagent",
      title: role,
      kind: "other",
      rawInput: wireObject([
        ["Role", role],
        ["Prompt", stringField(entry, "prompt") ?? ""],
        ["TypeName", stringField(entry, "model") ?? "codex-agent"],
      ]),
    };
  }
  return undefined;
}

/** Converts a Codex `ThreadItem` from `item/started` into an ACP-compatible `tool_call` update for `TurnDrawer`. */
function codexToolUpdateOf(entry: JsonRecord): JsonRecord | undefined {
  const id = stringField(entry, "id");
  const kind = stringField(entry, "type");
  if (id === undefined || kind === undefined) {
    return undefined;
  }
  if (kind === "commandExecution") {
    const command = stringField(entry, "command") ?? "";
    return {
      sessionUpdate: "tool_call",
      toolCallId: id,
      name: "run_command",
      title: command,
      kind: "execute",
      rawInput: wireObject([["CommandLine", command]]),
    };
  }
  if (kind === "fileChange") {
    return fileChangeUpdateOf(id, entry);
  }
  if (kind === "webSearch") {
    const query = stringField(entry, "query") ?? "";
    return {
      sessionUpdate: "tool_call",
      toolCallId: id,
      name: "search_web",
      title: query,
      kind: "search",
      rawInput: wireObject([["Query", query]]),
    };
  }
  return mcpOrCollabUpdateOf(id, kind, entry);
}

/** Builds a Desktop `ToolCard` for a Codex approval request (`commandExecution` or `fileChange`). */
function codexApprovalCardOf(method: string, params: JsonRecord): ToolCard {
  if (method === "item/commandExecution/requestApproval") {
    const command = stringField(params, "command") ?? stringField(params, "reason") ?? "command";
    return {
      name: "Bash",
      input: wireObject([["command", command]]),
      title: command,
      trackedTask: undefined,
    };
  }
  const reason = stringField(params, "reason") ?? "Apply file changes";
  return { name: "Edit", input: wireObject([["file_path", reason]]), title: reason, trackedTask: undefined };
}

function stringifyField(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  return JSON.stringify(value);
}

/** Extracts displayable result text and error status from a Codex `item/completed` `ThreadItem`. */
function codexItemResultOf(entry: JsonRecord): { readonly text: string; readonly isError: boolean } {
  const status = stringField(entry, "status");
  const isError = status === "failed" || status === "declined" || entry.error !== undefined;
  const output = stringField(entry, "aggregatedOutput");
  if (output !== undefined) {
    return { text: output, isError };
  }
  if (entry.error !== undefined && entry.error !== null) {
    return { text: stringifyField(entry.error), isError: true };
  }
  if (entry.result !== undefined && entry.result !== null) {
    return { text: stringifyField(entry.result), isError };
  }
  const changes = arrayField(entry, "changes").filter(isJsonRecord);
  if (changes.length > 0) {
    return { text: changes.map((change) => stringField(change, "path") ?? "file").join("\n"), isError };
  }
  return { text: "", isError };
}

export {
  CODEX_DEFAULT_CONTEXT_WINDOW,
  CODEX_MODEL_PREFIX,
  codexApprovalCardOf,
  codexItemResultOf,
  codexRosterOf,
  codexToolUpdateOf,
  desktopCodexModelOf,
  upstreamCodexModelOf,
};
