import type { JsonRecord, ToolCard } from "./acp.types.ts";
import { askQuestionToolCardOf } from "./acp-elicitation.policy.ts";
import { arrayField, isJsonRecord, recordField, stringField, wireObject } from "./acp-json.policy.ts";
import { directMcpCardOf, mcpToolCardOf, unmatchedMcpCardOf } from "./acp-mcp-cards.policy.ts";
import { isTaskToolName, subagentKillTargetOf, taskCardOf } from "./acp-task-cards.policy.ts";

/*
 * Translates `tool_call` / `tool_call_update` payloads into native Claude Desktop tool cards and results:
 * - `invoke_subagent` (or rawInput with Prompt + Role) -> `Task` + `local_agent` task tracking;
 * - `call_mcp_tool` (or rawInput with ServerName + ToolName) -> `mcp__<ServerName>__<ToolName>` so Desktop's
 *   facade recognizes `ccd_session__start_session`, `ccd_session__spawn_task`, `ccd_view__show_pane`, etc.;
 * - a tool `agy` declared from an MCP server, called as `mcp_<server>_<tool>`, -> `mcp__<server>__<tool>` too, the
 *   server told apart by the session's own server names, since both names may hold underscores; an `mcp_` name no
 *   server explains keeps `agy`'s name and arguments, untouched by every heuristic below;
 * - `run_workflow` -> agy's own name + `local_workflow` task tracking: its call stays open until the run ends;
 * - `run_command` / `kind: "execute"` -> `Bash` + `local_bash` task tracking (foreground and background);
 * - `manage_task`, `manage_subagents` and `send_message` -> the cards of `acp-task-cards.policy.ts`
 *   (`TaskOutput`, `TaskStop`, `ListAgents`, `SendMessage`), and `schedule` with them keeps `agy`'s name;
 *   file/search/web tools -> Read/Write/Edit/Grep/Glob/WebSearch.
 */

const COMMAND_KEYS = ["command", "cmd", "CommandLine"] as const;
const PATH_KEYS = ["path", "file_path", "filePath", "AbsolutePath", "Path", "SearchDirectory"] as const;
const PATTERN_KEYS = ["pattern", "query", "Query", "Pattern"] as const;
const URL_KEYS = ["url", "Url"] as const;
const DEFAULT_SUBAGENT_TYPE = "general-purpose";
const FALLBACK_TOOL_NAME = "Tool";
const WORKFLOW_TOOL_NAME = "run_workflow";
/** What stands between two edits of one call on its card. */
const BETWEEN_EDITS = "\n…\n";

function rawTextOf(raw: JsonRecord, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = raw[key];
    if (typeof value === "string" && value.length > 0) {
      return value;
    }
    if (Array.isArray(value)) {
      const joined = value.filter((part): part is string => typeof part === "string").join(" ");
      if (joined.length > 0) {
        return joined;
      }
    }
  }
  return undefined;
}

function firstLocationPath(call: JsonRecord): string | undefined {
  for (const entry of arrayField(call, "locations")) {
    if (isJsonRecord(entry)) {
      const path = stringField(entry, "path");
      if (path !== undefined && path.length > 0) {
        return path;
      }
    }
  }
  return undefined;
}

function delegationCardOf(call: JsonRecord, raw: JsonRecord, title: string): ToolCard | undefined {
  const name = stringField(call, "name");
  const prompt = stringField(raw, "Prompt");
  const role = stringField(raw, "Role");
  const isDelegation = name === "invoke_subagent" || (prompt !== undefined && role !== undefined);
  if (!isDelegation) {
    return undefined;
  }
  let description = role;
  if (description === undefined) {
    if (title.length > 0) {
      description = title;
    } else {
      description = "Subagent";
    }
  }
  const subagentType = stringField(raw, "TypeName") ?? DEFAULT_SUBAGENT_TYPE;
  return {
    name: "Task",
    input: wireObject([
      ["description", description],
      ["prompt", prompt ?? ""],
      ["subagent_type", subagentType],
      ["run_in_background", true],
    ]),
    title: description,
    trackedTask: {
      taskType: "local_agent",
      description,
      subagentType,
      isBackgrounded: true,
    },
  };
}

/** One side of the edits of a call that makes several in one file, in order. */
function editsTextOf(raw: JsonRecord, side: "Target" | "Replacement"): string | undefined {
  const edits = arrayField(raw, "Edits").filter(isJsonRecord);
  if (edits.length === 0) {
    return undefined;
  }
  return edits.map((edit) => stringField(edit, side) ?? "").join(BETWEEN_EDITS);
}

function editCardOf(call: JsonRecord, raw: JsonRecord, title: string): ToolCard {
  const contents = arrayField(call, "content").filter(isJsonRecord);
  const diff = contents.find((entry) => stringField(entry, "type") === "diff");
  const where = firstLocationPath(call) ?? rawTextOf(raw, PATH_KEYS) ?? title;
  const filePath = stringField(diff, "path") ?? where;
  const newText =
    stringField(diff, "newText") ??
    stringField(raw, "Content") ??
    stringField(raw, "Replacement") ??
    editsTextOf(raw, "Replacement") ??
    "";
  const oldText = stringField(diff, "oldText") ?? stringField(raw, "Target") ?? editsTextOf(raw, "Target");
  if ((diff !== undefined && oldText === undefined) || stringField(call, "name") === "write_file") {
    return {
      name: "Write",
      input: wireObject([
        ["file_path", filePath],
        ["content", newText],
      ]),
      title,
      trackedTask: undefined,
    };
  }
  return {
    name: "Edit",
    input: wireObject([
      ["file_path", filePath],
      ["old_string", oldText ?? ""],
      ["new_string", newText],
    ]),
    title,
    trackedTask: undefined,
  };
}

function bashCardOf(raw: JsonRecord, title: string): ToolCard {
  const command = rawTextOf(raw, COMMAND_KEYS) ?? title;
  const isBackgrounded = raw.IsDaemon === true;
  let description = stringField(raw, "toolSummary") ?? title;
  if (description.length === 0) {
    description = command;
  }
  return {
    name: "Bash",
    input: wireObject([
      ["command", command],
      ["description", description],
      ["run_in_background", isBackgrounded],
    ]),
    title: description,
    trackedTask: {
      taskType: "local_bash",
      description,
      subagentType: undefined,
      isBackgrounded,
      command,
    },
  };
}

/** A workflow run holds its turn, as a command does, until `agy` says it went to the background. */
function workflowCardOf(raw: JsonRecord, title: string): ToolCard {
  const description = stringField(raw, "Description") ?? stringField(raw, "ScriptPath") ?? title;
  return {
    name: WORKFLOW_TOOL_NAME,
    input: raw,
    title: description,
    trackedTask: { taskType: "local_workflow", description, subagentType: undefined, isBackgrounded: false },
  };
}

function namedToolCardOf(call: JsonRecord, raw: JsonRecord, title: string): ToolCard | undefined {
  const name = stringField(call, "name");
  const path = firstLocationPath(call) ?? rawTextOf(raw, PATH_KEYS);
  if (name === "ask_question") {
    return askQuestionToolCardOf(raw);
  }
  if (name === WORKFLOW_TOOL_NAME) {
    return workflowCardOf(raw, title);
  }
  if (name === "run_command") {
    return bashCardOf(raw, title);
  }
  if (name === "read_file") {
    return { name: "Read", input: wireObject([["file_path", path ?? title]]), title, trackedTask: undefined };
  }
  if (name === "write_file" || name === "edit_file") {
    return editCardOf(call, raw, title);
  }
  if (name === "find_by_name" || name === "list_dir") {
    return {
      name: "Glob",
      input: wireObject([
        ["pattern", rawTextOf(raw, PATTERN_KEYS) ?? "*"],
        ["path", path],
      ]),
      title,
      trackedTask: undefined,
    };
  }
  if (name === "search_web") {
    return {
      name: "WebSearch",
      input: wireObject([["query", rawTextOf(raw, PATTERN_KEYS) ?? title]]),
      title,
      trackedTask: undefined,
    };
  }
  return undefined;
}

function fallbackToolName(call: JsonRecord, title: string): string {
  const name = stringField(call, "name");
  if (name !== undefined && name.length > 0) {
    return name;
  }
  if (title.length > 0) {
    return title;
  }
  return FALLBACK_TOOL_NAME;
}

function kindCardOf(call: JsonRecord, raw: JsonRecord, title: string): ToolCard | undefined {
  const kind = stringField(call, "kind");
  const path = firstLocationPath(call) ?? rawTextOf(raw, PATH_KEYS);
  if (kind === "execute") {
    return bashCardOf(raw, title);
  }
  if (kind === "edit") {
    return editCardOf(call, raw, title);
  }
  if (kind === "read") {
    return { name: "Read", input: wireObject([["file_path", path ?? title]]), title, trackedTask: undefined };
  }
  if (kind === "search") {
    return {
      name: "Grep",
      input: wireObject([
        ["pattern", rawTextOf(raw, PATTERN_KEYS) ?? title],
        ["path", path],
      ]),
      title,
      trackedTask: undefined,
    };
  }
  if (kind === "fetch") {
    return {
      name: "WebFetch",
      input: wireObject([
        ["url", rawTextOf(raw, URL_KEYS) ?? title],
        ["prompt", title],
      ]),
      title,
      trackedTask: undefined,
    };
  }
  return undefined;
}

function genericCardOf(call: JsonRecord, raw: JsonRecord, title: string): ToolCard {
  let input: JsonRecord = raw;
  if (Object.keys(raw).length === 0) {
    input = { description: title };
  }
  return { name: fallbackToolName(call, title), input, title, trackedTask: undefined };
}

/**
 * Converts a `tool_call` (or permission request's `toolCall`) into a Claude Desktop `ToolCard`; `mcpServerNames` are
 * the session's MCP servers, which tell a direct `mcp_<server>_<tool>` call's server from its tool.
 */
function toolCardOf(call: JsonRecord, mcpServerNames: readonly string[] = [], source?: "driver"): ToolCard {
  const title = stringField(call, "title") ?? "";
  const raw = recordField(call, "rawInput") ?? {};
  // The four task tools are decided here alone, by name: their mapped card or agy's own name, never an
  // MCP, delegation, name or kind heuristic that stray argument fields (a `Role`, a `ServerName`, an
  // "execute" kind) might otherwise trip.
  if (isTaskToolName(stringField(call, "name"))) {
    const card = taskCardOf(call, raw, title) ?? genericCardOf(call, raw, title);
    const subagentKillTarget = subagentKillTargetOf(call, raw);
    if (subagentKillTarget !== undefined) {
      return { ...card, subagentKillTarget };
    }
    return card;
  }
  const special =
    directMcpCardOf(call, raw, mcpServerNames) ??
    unmatchedMcpCardOf(call, raw, title) ??
    mcpToolCardOf(raw, title) ??
    delegationCardOf(call, raw, title);
  if (
    source === "driver" &&
    typeof call.toolCallId === "string" &&
    call.name === "invoke_subagent" &&
    special?.trackedTask?.taskType === "local_agent"
  ) {
    return { ...special, trackedTask: { ...special.trackedTask, isNamedSpawn: true } };
  }
  if (special !== undefined) {
    return special;
  }
  return namedToolCardOf(call, raw, title) ?? kindCardOf(call, raw, title) ?? genericCardOf(call, raw, title);
}

export { COMMAND_KEYS, kindCardOf, namedToolCardOf, toolCardOf, URL_KEYS };
