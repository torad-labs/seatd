import type { JsonRecord } from "../acp/acp.types.ts";
import { namingEvery, readerOf } from "../acp/acp-every-name.policy.ts";
import { arrayField, isJsonRecord, recordField, stringField, wireObject } from "../acp/acp-json.policy.ts";

/*
 * What Desktop is shown of each step (`ThreadItem`) Codex takes in a turn, by the step's type, and of its end, by its
 * status. The types are codex-cli 0.170.0's `ThreadItem` (`codex app-server generate-ts`, v2/ThreadItem.ts), 19 of
 * them; the statuses are the union of its item statuses (`CommandExecutionStatus`, `PatchApplyStatus`,
 * `McpToolCallStatus`, `DynamicToolCallStatus`, `CollabAgentToolCallStatus`). Both tables name every member
 * (`namingEvery`), and a type or status outside them has its own row: a step of a type this session does not know is
 * drawn as a card named for its type, never left out, and a status it does not know ends the step as failed.
 */

const ITEM_TYPES = [
  "userMessage",
  "hookPrompt",
  "agentMessage",
  "functionCallOutput",
  "plan",
  "reasoning",
  "commandExecution",
  "fileChange",
  "mcpToolCall",
  "dynamicToolCall",
  "collabAgentToolCall",
  "subAgentActivity",
  "webSearch",
  "imageView",
  "sleep",
  "imageGeneration",
  "enteredReviewMode",
  "exitedReviewMode",
  "contextCompaction",
] as const;
type CodexItemType = (typeof ITEM_TYPES)[number];

const ITEM_STATUSES = ["inProgress", "completed", "failed", "declined", "interrupted"] as const;
type CodexItemStatus = (typeof ITEM_STATUSES)[number];

/**
 * How a step is shown: as a card built from it (its completion then ends the card with its result); as text Codex streams in deltas
 * (`agentMessage`, `reasoning`), so the step itself adds nothing; as the compaction it reports; or not at all, with why.
 */
type ItemShown =
  | {
      readonly kind: "card";
      /** A command: it prints output, and can run on after its turn. */
      readonly isCommand: boolean;
      cardOf(id: string, entry: JsonRecord): JsonRecord;
      resultOf(entry: JsonRecord): ItemResult;
    }
  | { readonly kind: "streamed" }
  | { readonly kind: "compaction" }
  | { readonly kind: "not-shown"; readonly why: string };

function toolCall(
  id: string,
  shape: { readonly name: string; readonly title: string; readonly kind: string },
): JsonRecord {
  return { sessionUpdate: "tool_call", toolCallId: id, ...shape };
}

function commandCardOf(id: string, entry: JsonRecord): JsonRecord {
  const command = stringField(entry, "command") ?? "";
  return {
    ...toolCall(id, { name: "run_command", title: command, kind: "execute" }),
    rawInput: wireObject([["CommandLine", command]]),
  };
}

function fileChangeCardOf(id: string, entry: JsonRecord): JsonRecord {
  const [first] = arrayField(entry, "changes").filter(isJsonRecord);
  const filePath = stringField(first, "path") ?? "file";
  const diff = stringField(first, "diff") ?? "";
  const changeKind = stringField(first, "kind") ?? "update";
  let name = "edit_file";
  if (changeKind === "add" || changeKind === "create") {
    name = "write_file";
  }
  return {
    ...toolCall(id, { name, title: filePath, kind: "edit" }),
    rawInput: wireObject([
      ["Path", filePath],
      ["Content", diff],
      ["Replacement", diff],
    ]),
  };
}

function webSearchCardOf(id: string, entry: JsonRecord): JsonRecord {
  const query = stringField(entry, "query") ?? "";
  return {
    ...toolCall(id, { name: "search_web", title: query, kind: "search" }),
    rawInput: wireObject([["Query", query]]),
  };
}

function mcpCardOf(id: string, entry: JsonRecord): JsonRecord {
  const server = stringField(entry, "server") ?? "mcp";
  const tool = stringField(entry, "tool") ?? "call";
  return {
    ...toolCall(id, { name: "call_mcp_tool", title: `${server}/${tool}`, kind: "other" }),
    rawInput: wireObject([
      ["ServerName", server],
      ["ToolName", tool],
      ["Arguments", recordField(entry, "arguments") ?? {}],
    ]),
  };
}

function subagentCardOf(id: string, entry: JsonRecord): JsonRecord {
  const role = stringField(entry, "tool") ?? stringField(entry, "kind") ?? "Subagent";
  return {
    ...toolCall(id, { name: "invoke_subagent", title: role, kind: "other" }),
    rawInput: wireObject([
      ["Role", role],
      ["Prompt", stringField(entry, "prompt") ?? ""],
      ["TypeName", stringField(entry, "model") ?? "codex-agent"],
    ]),
  };
}

/** A step drawn as a card named for its type, with the step as its input: Desktop draws any such card plainly. */
function plainCardOf(type: string): (id: string, entry: JsonRecord) => JsonRecord {
  return (id: string, entry: JsonRecord): JsonRecord => ({
    ...toolCall(id, { name: `codex_${type}`, title: stringField(entry, "tool") ?? type, kind: "other" }),
    rawInput: entry,
  });
}

/**
 * A generated image, by where Codex saved it. The step also carries the image itself, about a megabyte of base64
 * (`result`), which is never put in a card or its result: the saved file is the image.
 */
function imageGenerationCardOf(id: string, entry: JsonRecord): JsonRecord {
  const prompt = stringField(entry, "revisedPrompt");
  return {
    ...toolCall(id, { name: "codex_imageGeneration", title: prompt ?? "imageGeneration", kind: "other" }),
    rawInput: wireObject([
      ["Prompt", prompt],
      ["SavedPath", stringField(entry, "savedPath")],
    ]),
  };
}

function imageGenerationResultOf(entry: JsonRecord): ItemResult {
  const end = itemEndOf(entry);
  const failure = recordField(entry, "failure");
  if (failure !== undefined) {
    return {
      text: `codex could not generate the image (${stringField(failure, "type") ?? "failure"})`,
      isError: true,
    };
  }
  const savedPath = stringField(entry, "savedPath");
  if (end.isError) {
    return { text: end.reason ?? savedPath ?? "", isError: true };
  }
  return { text: savedPath ?? "codex generated the image and did not say where it saved it", isError: false };
}

const card = (
  cardOf: (id: string, entry: JsonRecord) => JsonRecord,
  resultOf: (entry: JsonRecord) => ItemResult = codexItemResultOf,
): Extract<ItemShown, { readonly kind: "card" }> => ({ kind: "card", isCommand: false, cardOf, resultOf });
const notShown = (why: string): ItemShown => ({ kind: "not-shown", why });

const SHOWN = readerOf<CodexItemType, ItemShown>(
  namingEvery<CodexItemType, ItemShown>()([
    ["commandExecution", { ...card(commandCardOf), isCommand: true }],
    ["fileChange", card(fileChangeCardOf)],
    ["webSearch", card(webSearchCardOf)],
    ["mcpToolCall", card(mcpCardOf)],
    ["collabAgentToolCall", card(subagentCardOf)],
    ["subAgentActivity", card(subagentCardOf)],
    ["dynamicToolCall", card(plainCardOf("dynamicToolCall"))],
    ["imageView", card(plainCardOf("imageView"))],
    ["imageGeneration", card(imageGenerationCardOf, imageGenerationResultOf)],
    ["sleep", card(plainCardOf("sleep"))],
    ["agentMessage", { kind: "streamed" }],
    ["reasoning", { kind: "streamed" }],
    ["contextCompaction", { kind: "compaction" }],
    ["userMessage", notShown("the person's own message, which Desktop already shows")],
    ["hookPrompt", notShown("a prompt Codex's own hooks added, not something Codex did")],
    ["functionCallOutput", notShown("the output of a call whose own step already shows its result")],
    ["plan", notShown("Codex's plan for the turn; its steps are shown as Codex takes them")],
    ["enteredReviewMode", notShown("a review mode this session never asks Codex to enter")],
    ["exitedReviewMode", notShown("a review mode this session never asks Codex to enter")],
  ]),
);

const ITEM_TYPE_NAMES: ReadonlySet<string> = new Set(ITEM_TYPES);

function isCodexItemType(type: string): type is CodexItemType {
  return ITEM_TYPE_NAMES.has(type);
}

/** How the step `entry` is shown. A step of a type this session does not know is a card named for its type. */
function itemShownOf(entry: JsonRecord): ItemShown {
  const type = stringField(entry, "type") ?? "unnamed";
  if (isCodexItemType(type)) {
    return SHOWN(type);
  }
  return card(plainCardOf(type));
}

/** What a finished step's card shows as its result, and whether the step failed. */
interface ItemResult {
  readonly text: string;
  readonly isError: boolean;
}

/** Whether a finished step with this status failed; the `reason` is why, when it did. */
type ItemEnd = { readonly isError: false } | { readonly isError: true; readonly reason: string | undefined };

const ENDS = readerOf<CodexItemStatus, ItemEnd>(
  namingEvery<CodexItemStatus, ItemEnd>()([
    ["completed", { isError: false }],
    ["failed", { isError: true, reason: undefined }],
    ["declined", { isError: true, reason: "declined" }],
    ["interrupted", { isError: true, reason: "interrupted" }],
    // A step Codex finishes while calling it still in progress did not finish.
    ["inProgress", { isError: true, reason: "codex finished the step while reporting it still in progress" }],
  ]),
);

const ITEM_STATUS_NAMES: ReadonlySet<string> = new Set(ITEM_STATUSES);

function isCodexItemStatus(status: string): status is CodexItemStatus {
  return ITEM_STATUS_NAMES.has(status);
}

/** How a finished step ended. A step with no status (a search, an image) ended as its error, if any, says. */
function itemEndOf(entry: JsonRecord): ItemEnd {
  const status = stringField(entry, "status");
  if (status !== undefined && !isCodexItemStatus(status)) {
    return {
      isError: true,
      reason: `codex finished the step with a status this session does not know (${status})`,
    };
  }
  let end: ItemEnd = { isError: false };
  if (status !== undefined) {
    end = ENDS(status);
  }
  if (!end.isError && entry.error !== undefined && entry.error !== null) {
    return { isError: true, reason: undefined };
  }
  return end;
}

function stringifyField(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  return JSON.stringify(value);
}

/** What a finished step shows as its result, and whether it failed. */
function codexItemResultOf(entry: JsonRecord): ItemResult {
  const end = itemEndOf(entry);
  const output = stringField(entry, "aggregatedOutput");
  if (output !== undefined) {
    return { text: output, isError: end.isError };
  }
  if (entry.error !== undefined && entry.error !== null) {
    return { text: stringifyField(entry.error), isError: true };
  }
  if (entry.result !== undefined && entry.result !== null) {
    return { text: stringifyField(entry.result), isError: end.isError };
  }
  const changes = arrayField(entry, "changes").filter(isJsonRecord);
  if (changes.length > 0) {
    return {
      text: changes.map((change) => stringField(change, "path") ?? "file").join("\n"),
      isError: end.isError,
    };
  }
  if (end.isError) {
    return { text: end.reason ?? "", isError: true };
  }
  return { text: "", isError: false };
}

export type { ItemShown };
export { itemShownOf };
