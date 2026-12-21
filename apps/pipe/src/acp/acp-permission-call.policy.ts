import type { JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField } from "./acp-json.policy.ts";
import { DIRECT_MCP_PREFIX } from "./acp-mcp-cards.policy.ts";
import { agyCatalogNameOf } from "./acp-mcp-status.policy.ts";
import { isTaskToolName } from "./acp-task-cards.policy.ts";
import { kindCardOf, namedToolCardOf } from "./acp-tool-cards.policy.ts";

/*
 * What Desktop's permission rules read of a call `agy` asks leave for (#135, `acp-permission-rules.policy.ts`): the
 * tool its card names, and from the call itself every place it names, its command and its URL. Nothing here is trusted
 * beyond what the call says, and a place the call names anywhere counts, so a call is allowed only for every place it
 * touches. The tool `agy` itself names the call as is kept beside the card's: a card named from the call's title or
 * from arguments the model chose may be denied or asked, never allowed.
 */

/** A permission request's call, as far as rules read it. */
interface CallFacts {
  /** The tool the call's card names. */
  readonly tool: string;
  /** The tool `agy`'s own name or kind for the call names; undefined when only a title or a guess names one. */
  readonly ownTool: string | undefined;
  /** The command, or undefined when the call names none or names it as words that do not join back unchanged. */
  readonly command: string | undefined;
  /** The MCP server `agy` named for the call, as its card's name spells it; undefined for any other call. */
  readonly mcpServer: string | undefined;
  /** Every path the call names, as named. */
  readonly paths: readonly string[];
  readonly url: string | undefined;
}

const COMMAND_KEYS = ["command", "cmd", "CommandLine"] as const;
const URL_KEYS = ["url", "Url"] as const;
/** Argument names that name a place on disk; any argument so named is a path the call must be allowed for. */
const PATH_KEY = /path|file|dir|folder|cwd|location|target|uri/iu;
const WHITESPACE = /\s/u;
/** Argument names that carry a file's text, never a place. */
const TEXT_KEYS: ReadonlySet<string> = new Set([
  "Content",
  "Replacement",
  "Target",
  "TargetContent",
  "ReplacementContent",
  "CodeContent",
  "content",
  "newText",
  "oldText",
  "old_string",
  "new_string",
]);

function textsOf(value: unknown): readonly string[] {
  if (typeof value === "string") {
    return [value];
  }
  if (Array.isArray(value)) {
    return value.filter((part): part is string => typeof part === "string");
  }
  return [];
}

/** The command a call runs: its text, or its words when each is one plain word, so joining them changes nothing. */
function commandOf(raw: JsonRecord): string | undefined {
  for (const key of COMMAND_KEYS) {
    const value = raw[key];
    if (typeof value === "string" && value.length > 0) {
      return value;
    }
    if (Array.isArray(value) && value.length > 0) {
      const words = textsOf(value);
      const isPlain =
        words.length === value.length && words.every((word) => word.length > 0 && !WHITESPACE.test(word));
      if (!isPlain) {
        return undefined;
      }
      return words.join(" ");
    }
  }
  return undefined;
}

/**
 * The tool `agy` itself names the call as: its own tool name or kind, or for an MCP card, the card's tool when `agy`
 * named the call as an MCP call. A title, a task tool or arguments alone (a `ServerName` on another tool) name none.
 */
function ownToolOf(call: JsonRecord, tool: string): string | undefined {
  const name = stringField(call, "name") ?? "";
  if (isTaskToolName(name)) {
    return undefined;
  }
  if (name === "call_mcp_tool" || name.startsWith(DIRECT_MCP_PREFIX)) {
    if (tool.startsWith("mcp__")) {
      return tool;
    }
    return undefined;
  }
  const raw = recordField(call, "rawInput") ?? {};
  return (namedToolCardOf(call, raw, "") ?? kindCardOf(call, raw, ""))?.name;
}

/** The server in the card's own spelling, when its name is that server's tool. */
function mcpServerOf(tool: string, mcpServer: string | undefined): string | undefined {
  if (mcpServer === undefined) {
    return undefined;
  }
  const spelled = agyCatalogNameOf(mcpServer);
  if (!tool.startsWith(`mcp__${spelled}__`)) {
    return undefined;
  }
  return spelled;
}

/** Every text under an argument whose name names a place, at any depth, leaving out arguments that carry text. */
function placesIn(value: unknown, isPlace: boolean, into: string[]): void {
  if (typeof value === "string") {
    if (isPlace) {
      into.push(value);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const element of value) {
      placesIn(element, isPlace, into);
    }
    return;
  }
  if (isJsonRecord(value)) {
    for (const [key, inner] of Object.entries(value)) {
      if (!TEXT_KEYS.has(key)) {
        placesIn(inner, isPlace || PATH_KEY.test(key), into);
      }
    }
  }
}

/**
 * The facts of `call`, the ACP tool call of a permission request whose card names `tool`, and `mcpServer` the server
 * the card says `agy` named.
 */
function callFactsOf(tool: string, call: JsonRecord, mcpServer?: string): CallFacts {
  const raw = recordField(call, "rawInput") ?? {};
  const paths: string[] = [];
  for (const entry of arrayField(call, "locations")) {
    if (isJsonRecord(entry)) {
      paths.push(...textsOf(entry.path));
    }
  }
  for (const entry of arrayField(call, "content")) {
    if (isJsonRecord(entry) && stringField(entry, "type") === "diff") {
      paths.push(...textsOf(entry.path));
    }
  }
  placesIn(raw, false, paths);
  const url = URL_KEYS.map((key) => stringField(raw, key)).find((value) => value !== undefined);
  return {
    tool,
    ownTool: ownToolOf(call, tool),
    mcpServer: mcpServerOf(tool, mcpServer),
    command: commandOf(raw),
    paths: paths.filter((path) => path.length > 0),
    url,
  };
}

export type { CallFacts };
export { callFactsOf };
